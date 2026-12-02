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
 * Sensitivity was tuned 2026-12-02 on 400 synthetic clips (10 voices; "optimist" and "octopus" as near misses):
 * the low keyword boost (0.5) is what stops "optimist" from waking it.
 */
class WakeWord(private val ctx: Context, private val onWake: () -> Unit) {
    enum class Level(val label: String, val threshold: Float, val boost: Float, val trailingBlanks: Int) {
        Strict("Strict", 0.35f, 0.5f, 2),
        Normal("Normal", 0.25f, 0.5f, 2),
        Sensitive("Sensitive", 0.15f, 0.5f, 1),
    }

    private val main = Handler(Looper.getMainLooper())
    private var spotter: KeywordSpotter? = null
    private var level: Level? = null
    @Volatile private var running = false
    private var thread: Thread? = null

    val listening get() = running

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
        running = true
        thread = Thread {
            var rec: AudioRecord? = null
            try {
                val kws = synchronized(this) { spotter(l) }
                val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
                rec = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, maxOf(min, RATE / 5 * 2))
                if (rec.state != AudioRecord.STATE_INITIALIZED) throw IllegalStateException("microphone busy")
                val stream = kws.createStream("")
                val buf = ShortArray(RATE / 10) // 100 ms
                val f = FloatArray(buf.size)
                rec.startRecording()
                while (running) {
                    val n = rec.read(buf, 0, buf.size)
                    if (n <= 0) continue
                    for (i in 0 until n) f[i] = buf[i] / 32768f
                    stream.acceptWaveform(if (n == f.size) f else f.copyOf(n), RATE)
                    while (kws.isReady(stream)) {
                        kws.decode(stream)
                        if (kws.getResult(stream).keyword.isNotBlank()) {
                            kws.reset(stream)
                            if (running) { running = false; main.post(onWake) }
                        }
                    }
                }
                stream.release()
            } catch (t: Throwable) {
                Log.w("WakeWord", "stopped: ${t.message}")
                running = false
            } finally {
                rec?.let { runCatching { it.stop() }; it.release() }
            }
        }.apply { name = "wake-word"; start() }
    }

    /** Stops and waits until the microphone is free again (so the speech recognizer can take it). */
    fun stop() {
        running = false
        thread?.let { if (it !== Thread.currentThread()) runCatching { it.join(1500) } }
        thread = null
    }

    fun release() {
        stop()
        synchronized(this) { spotter?.release(); spotter = null; level = null }
    }

    companion object { const val RATE = 16000 }
}
