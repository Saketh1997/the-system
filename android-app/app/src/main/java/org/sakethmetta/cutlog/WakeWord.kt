package org.sakethmetta.cutlog

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.KeywordSpotter
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig

/**
 * Listens for "Optimus" on the phone, offline, with sherpa-onnx's keyword spotter (zipformer, 3.3M parameters,
 * int8, in assets/kws). One keyword covers "Optimus", "Hey Optimus" and "Optimus, wake up".
 *
 * Battery: an energy gate runs the model only while there is sound (see start()).
 *
 * Sensitivity was tuned 2026-12-02 on 400 synthetic clips (10 voices; "optimist" and "octopus" as near misses):
 * the low keyword boost (0.5) is what stops "optimist" from waking it.
 *
 * Quiet speech (2026-12-03, "I have to shout"): the clips were loud and clean, while a voice across the room reaches
 * the mic 20-30 dB quieter. So there is no noise suppressor (it also turned the voice down), the gate opens earlier,
 * and automatic gain lifts quiet sound up to MAX_GAIN times before the model, the way smart speakers do.
 */
class WakeWord(private val ctx: Context, private val onWake: () -> Unit) {
    enum class Level(val label: String, val threshold: Float, val boost: Float, val trailingBlanks: Int) {
        Strict("Strict", 0.35f, 0.5f, 2),
        Normal("Normal", 0.25f, 0.5f, 2),
        Sensitive("Sensitive", 0.15f, 0.5f, 1),
        VerySensitive("Very sensitive", 0.10f, 0.5f, 1),
    }

    private val main = Handler(Looper.getMainLooper())
    private var spotter: KeywordSpotter? = null
    private var level: Level? = null
    @Volatile private var running = false
    @Volatile private var wanted = false
    private var thread: Thread? = null
    /** Failed starts in a row (mic busy right after a conversation): retried a few times instead of going deaf. */
    @Volatile private var failures = 0

    val listening get() = running

    // After "Optimus" the recording goes on and is handed to the speech recognizer (Android 13+), so a command said
    // right after the wake word is not lost while the recognizer starts. Set by the service before start().
    @Volatile var captureAfterWake = false
    @Volatile private var capturingNow = false
    @Volatile private var sink: java.io.OutputStream? = null
    private val held = ArrayDeque<ByteArray>() // recording thread only: audio from the wake until attach()
    /** True while recording for the recognizer (after a wake, before stop()). */
    val capturing get() = capturingNow
    /** The recognizer's end of the pipe is ready: audio held since the wake is written first, then live audio. */
    fun attach(out: java.io.OutputStream) { sink = out }

    /** 16-bit PCM of one chunk to the recognizer, or held until it attaches (up to 15 s). */
    private fun feed(x: FloatArray) {
        val b = ByteArray(x.size * 2)
        for (i in x.indices) { val s = (x[i] * 32767f).toInt(); b[2 * i] = s.toByte(); b[2 * i + 1] = (s shr 8).toByte() }
        val out = sink
        if (out == null) { held.addLast(b); if (held.size > 150) held.removeFirst(); return }
        try {
            while (held.isNotEmpty()) out.write(held.removeFirst())
            out.write(b); out.flush()
        } catch (_: java.io.IOException) { capturingNow = false; running = false } // the recognizer is done with it
    }

    private fun spotter(l: Level): KeywordSpotter {
        spotter?.let { if (level == l) return it; it.release() }
        val cfg = KeywordSpotterConfig().apply {
            featConfig = FeatureConfig().apply { sampleRate = RATE; featureDim = 80 }
            modelConfig = OnlineModelConfig().apply {
                transducer = OnlineTransducerModelConfig().apply {
                    encoder = "kws/encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
                    decoder = "kws/decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
                    joiner = "kws/joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
                }
                tokens = "kws/tokens.txt"
                numThreads = 1
                provider = "cpu"
            }
            maxActivePaths = 4
            keywordsFile = "kws/keywords.txt"
            keywordsScore = l.boost
            keywordsThreshold = l.threshold
            numTrailingBlanks = l.trailingBlanks
        }
        return KeywordSpotter(ctx.assets, cfg).also { spotter = it; level = l }
    }

    /** Starts listening on a background thread (needs RECORD_AUDIO). Calls onWake on the main thread. */
    @SuppressLint("MissingPermission")
    fun start(l: Level) {
        if (running) return
        wanted = true
        running = true
        capturingNow = false; sink = null
        thread = Thread {
            var rec: AudioRecord? = null
            var restart = false
            try {
                // While music or a video plays, record as a voice call: most phones only run echo cancellation (which
                // removes the phone's own sound) for that source. And listen one level more sensitively.
                val am = ctx.getSystemService(android.media.AudioManager::class.java)
                val music = am.isMusicActive
                // Voice-call recording only when the music comes out of the phone's own speaker (that is the echo to
                // cancel). With Bluetooth headphones a voice-call recording makes the phone switch them to call mode
                // (2026-12-06, XM5): call-quality music, play/pause as call buttons, the narrowband headset mic.
                val echo = music && !headphonesOut(am)
                val level = if (music) Level.entries.getOrElse(l.ordinal + 1) { l } else l
                musicMode = echo
                val kws = synchronized(this) { spotter(level) }
                val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
                rec = AudioRecord(if (echo) MediaRecorder.AudioSource.VOICE_COMMUNICATION else MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, RATE / 5 * 2))
                if (rec.state != AudioRecord.STATE_INITIALIZED) throw IllegalStateException("microphone busy")
                // Energy gate: the keyword model only runs while there is sound. A 100 ms loudness check costs almost
                // nothing; the model costs real CPU. In a quiet room it now runs a few percent of the time.
                // The last 0.5 s is kept, so the start of "Optimus" is fed in when the gate opens.
                val buf = ShortArray(RATE / 10) // 100 ms
                val pre = ArrayDeque<FloatArray>()
                var stream: com.k2fsa.sherpa.onnx.OnlineStream? = null
                var floor = 0f
                var hot = 0
                var total = 0L; var ran = 0L
                // Echo cancellation takes the phone's own sound (music, videos) out of the mic, so "Optimus" is heard
                // over music from the speaker. Not every phone has it; then it is simply skipped.
                val aec = if (android.media.audiofx.AcousticEchoCanceler.isAvailable())
                    runCatching { android.media.audiofx.AcousticEchoCanceler.create(rec.audioSessionId)?.apply { enabled = true } }.getOrNull() else null
                // Automatic gain: env follows the loudest recent sound (instantly up, ~2 s to halve), and each chunk
                // is scaled so that sound reaches TARGET, at most MAX_GAIN times. Loud speech is left as it is.
                var env = 0f
                fun lift(x: FloatArray): FloatArray {
                    val g = (TARGET / maxOf(env, 1e-4f)).coerceIn(1f, MAX_GAIN)
                    if (g == 1f) return x
                    for (i in x.indices) x[i] = (x[i] * g).coerceIn(-1f, 1f)
                    return x
                }
                rec.startRecording()
                failures = 0
                while (running) {
                    val n = rec.read(buf, 0, buf.size)
                    if (n <= 0) continue
                    val f = FloatArray(n) { buf[it] / 32768f }
                    var sum = 0f
                    for (x in f) sum += x * x
                    val rms = kotlin.math.sqrt(sum / n)
                    env = maxOf(rms, env * 0.97f)
                    micLevel = rms
                    if (capturingNow) { feed(lift(f)); continue }
                    // Background level: follows quiet quickly, loud slowly (so speech doesn't raise it).
                    floor = if (floor == 0f) rms else if (rms < floor) floor * 0.8f + rms * 0.2f else floor * 0.998f + rms * 0.002f
                    total++
                    // Steady sound (music, TV, a busy room) keeps the gate open: there the background level rises to the
                    // music's level and a voice is no longer GATE_RATIO times louder, so the gate alone would never open.
                    if (rms > maxOf(floor * GATE_RATIO, MIN_RMS) || floor > SUSTAINED) {
                        if (stream == null) {
                            stream = kws.createStream("")
                            for (p in pre) stream.acceptWaveform(lift(p), RATE)
                            pre.clear()
                        }
                        hot = HANGOVER
                    }
                    val s = stream
                    if (s == null) {
                        pre.addLast(f); if (pre.size > PREROLL) pre.removeFirst()
                    } else {
                        ran++
                        s.acceptWaveform(lift(f), RATE)
                        while (kws.isReady(s)) {
                            kws.decode(s)
                            if (kws.getResult(s).keyword.isNotBlank()) {
                                kws.reset(s)
                                if (running) {
                                    lastWake = System.currentTimeMillis()
                                    if (captureAfterWake) { held.clear(); capturingNow = true } else running = false
                                    main.post(onWake)
                                }
                            }
                        }
                        if (--hot <= 0) { s.release(); stream = null }
                    }
                    gateOpen = stream != null
                    if (total % 600 == 0L) duty = ran.toFloat() / total // every minute
                    // Music started or stopped: reopen the mic with the matching source and level.
                    if (total % 20 == 0L && (am.isMusicActive != music || (am.isMusicActive && !headphonesOut(am)) != echo)) { restart = true; break }
                }
                stream?.release()
                aec?.release()
                micLevel = 0f; gateOpen = false
                duty = if (total > 0) ran.toFloat() / total else 0f
            } catch (t: Throwable) {
                Log.w("WakeWord", "stopped: ${t.message}")
                running = false
                if (wanted && ++failures <= RETRIES) main.postDelayed({ if (wanted && !running) start(l) }, RETRY_MS * failures)
            } finally {
                rec?.let { runCatching { it.stop() }; it.release() }
            }
            // Restart only if nobody stopped listening meanwhile (stop() clears wanted).
            if (restart && running) { running = false; main.post { if (wanted && !running) start(l) } }
        }.apply { name = "wake-word"; start() }
    }

    /** Stops and waits until the microphone is free again (so the speech recognizer can take it). */
    fun stop() {
        wanted = false
        running = false
        // Close the pipe first: a write blocked on a full pipe would otherwise hold the thread.
        runCatching { sink?.close() }; sink = null; capturingNow = false
        thread?.let { if (it !== Thread.currentThread()) runCatching { it.join(1500) } }
        thread = null
    }

    fun release() {
        stop()
        synchronized(this) { spotter?.release(); spotter = null; level = null }
    }

    companion object {
        /** Sound goes to headphones or a Bluetooth/USB/wired output, not the phone's speaker. */
        fun headphonesOut(am: android.media.AudioManager): Boolean = am.getDevices(android.media.AudioManager.GET_DEVICES_OUTPUTS).any {
            it.type in setOf(android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, android.media.AudioDeviceInfo.TYPE_BLE_HEADSET,
                android.media.AudioDeviceInfo.TYPE_BLE_SPEAKER, android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
                android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET, android.media.AudioDeviceInfo.TYPE_USB_HEADSET)
        }
        const val RATE = 16000
        private const val RETRIES = 6
        private const val RETRY_MS = 500L
        /** Gate opens at this many times the background level (or MIN_RMS, about -54 dBFS), stays open 2 s. */
        private const val GATE_RATIO = 1.8f
        private const val MIN_RMS = 0.001f
        /** Automatic gain: quiet sound is lifted toward TARGET (about -22 dBFS, normal speech near the phone). */
        private const val TARGET = 0.08f
        private const val MAX_GAIN = 8f
        /** Background level (about -46 dBFS) above which the model runs all the time. */
        private const val SUSTAINED = 0.005f
        private const val HANGOVER = 20
        private const val PREROLL = 5
        /** True while listening in music mode (voice-call source, more sensitive). */
        @Volatile var musicMode = false
        /** Share of time the keyword model ran (0..1), for Settings. */
        @Volatile var duty = 0f
        /** Live mic loudness (RMS, 0..1), whether the model is running, and when "Optimus" was last heard: Settings' meter. */
        @Volatile var micLevel = 0f
        @Volatile var gateOpen = false
        @Volatile var lastWake = 0L
    }
}
