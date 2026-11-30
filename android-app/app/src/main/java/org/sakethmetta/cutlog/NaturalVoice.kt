package org.sakethmetta.cutlog

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.GenerationConfig
import com.k2fsa.sherpa.onnx.OfflineTtsSupertonicModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** What conversation mode speaks with: the phone's own voice (Speaker) or the natural voice (NaturalSpeaker). */
interface Talker {
    val speaking: Boolean
    fun speak(text: String, done: () -> Unit)
    fun stop()
    fun release()
}

/**
 * The natural voice: Supertonic 3 (int8) running on the phone through sherpa-onnx 1.13.8, offline.
 * Chosen 2026-11-28 over Kokoro after listening tests: as good as full-precision Kokoro, a third the size, and about
 * 4x faster (laptop RTF 0.18 vs Kokoro int8 0.71), so the phone shouldn't run short of audio mid-sentence (the likely
 * cause of the buzzing heard with Kokoro int8). 44.1 kHz output, 10 voices (0-4 female, 5-9 male, by pitch).
 *
 * The model is not in the APK. Settings downloads the official sherpa-onnx package once (129 MB) from GitHub and
 * unpacks it to app storage (~145 MB).
 */
object VoiceModel {
    const val URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2"
    private const val ROOT = "sherpa-onnx-supertonic-3-tts-int8-2026-05-11/"
    private val KEEP = setOf("duration_predictor.int8.onnx", "text_encoder.int8.onnx", "vector_estimator.int8.onnx",
        "vocoder.int8.onnx", "tts.json", "unicode_indexer.bin", "voice.bin")

    /** Voices offered in Settings: speaker id -> name (same numbers as the voice-samples files). */
    val VOICES = (0..9).map { it to "Voice $it (${if (it < 5) "F" else "M"})" }

    /** Download progress for the Settings screen: null when idle, else a short status line. */
    var progress by mutableStateOf<String?>(null)
    private val busy = AtomicBoolean(false)

    fun dir(ctx: Context) = File(ctx.filesDir, "supertonic")
    fun installed(ctx: Context) = File(dir(ctx), ".ok").exists()

    fun delete(ctx: Context) { dir(ctx).deleteRecursively() }

    fun download(ctx: Context, scope: CoroutineScope, done: (String) -> Unit) {
        if (!busy.compareAndSet(false, true)) return
        val app = ctx.applicationContext
        scope.launch(Dispatchers.IO) {
            val tmp = File(app.filesDir, "voice.part").apply { deleteRecursively(); mkdirs() }
            val msg = try {
                progress = "Connecting…"
                var c = URL(URL).openConnection() as HttpURLConnection
                c.connectTimeout = 20000; c.readTimeout = 60000; c.instanceFollowRedirects = true
                // GitHub answers with a redirect to its download host; follow it by hand in case it changes protocol.
                repeat(5) {
                    if (c.responseCode in 300..399) {
                        val next = c.getHeaderField("Location"); c.disconnect()
                        c = URL(next).openConnection() as HttpURLConnection
                        c.connectTimeout = 20000; c.readTimeout = 60000
                    }
                }
                if (c.responseCode != 200) throw Exception("HTTP ${c.responseCode}")
                val total = c.contentLengthLong.takeIf { it > 0 } ?: 129_000_000L
                var read = 0L
                val counting = object : java.io.FilterInputStream(BufferedInputStream(c.inputStream, 1 shl 16)) {
                    override fun read(b: ByteArray, off: Int, len: Int): Int {
                        val n = super.read(b, off, len)
                        if (n > 0) { read += n; progress = "Downloading ${read * 100 / total}% of ${total / 1_000_000} MB" }
                        return n
                    }
                }
                TarArchiveInputStream(BZip2CompressorInputStream(counting)).use { tar ->
                    while (true) {
                        val e = tar.nextEntry ?: break
                        if (e.isDirectory || !e.name.startsWith(ROOT)) continue
                        val rel = e.name.removePrefix(ROOT)
                        if (rel !in KEEP) continue
                        val out = File(tmp, rel)
                        if (!out.canonicalPath.startsWith(tmp.canonicalPath + File.separator)) continue // no path tricks
                        out.parentFile?.mkdirs()
                        out.outputStream().use { tar.copyTo(it) }
                    }
                }
                c.disconnect()
                if (KEEP.any { !File(tmp, it).exists() }) throw Exception("the package was incomplete")
                File(tmp, ".ok").writeText(URL)
                dir(app).deleteRecursively()
                if (!tmp.renameTo(dir(app))) throw Exception("could not move the files into place")
                File(app.filesDir, "kokoro").deleteRecursively() // the earlier Kokoro download (~170 MB) is no longer used
                "Natural voice installed"
            } catch (e: Exception) {
                tmp.deleteRecursively()
                "Voice download failed: ${e.message}"
            } finally {
                progress = null
                busy.set(false)
            }
            Handler(Looper.getMainLooper()).post { done(msg) }
        }
    }
}

/** Speaks with the natural voice. Each sentence is generated separately and played while the next one is made. */
class NaturalSpeaker(private val ctx: Context, private val voice: () -> Int, private val speed: () -> Float) : Talker {
    private val main = Handler(Looper.getMainLooper())
    // OfflineTts is used from this one thread only. It gets a 16 MB stack: onnxruntime and espeak-ng can need far more
    // than the ~1 MB an ordinary Android background thread has (Python's main thread, where it was tested, has 8 MB).
    private val gen = Executors.newSingleThreadExecutor { r -> Thread(null, r, "voice-gen", 16L shl 20) }
    private var tts: OfflineTts? = null
    private var track: AudioTrack? = null
    @Volatile private var job = 0
    private var onFinished: (() -> Unit)? = null

    override val speaking get() = onFinished != null

    /** Loads the model ahead of the first reply (a second or two), so speech starts sooner. */
    fun warm() { runCatching { gen.execute { runCatching { engine() } } } }

    private fun engine(): OfflineTts {
        tts?.let { return it }
        val d = VoiceModel.dir(ctx).absolutePath
        val cfg = OfflineTtsConfig(
            model = OfflineTtsModelConfig(
                supertonic = OfflineTtsSupertonicModelConfig(
                    durationPredictor = "$d/duration_predictor.int8.onnx", textEncoder = "$d/text_encoder.int8.onnx",
                    vectorEstimator = "$d/vector_estimator.int8.onnx", vocoder = "$d/vocoder.int8.onnx",
                    ttsJson = "$d/tts.json", unicodeIndexer = "$d/unicode_indexer.bin", voiceStyle = "$d/voice.bin",
                ),
                // 2 threads: less onnxruntime working memory (phones near their RAM limit kill the app otherwise).
                numThreads = 2,
            ),
        )
        return OfflineTts(config = cfg).also { tts = it }
    }

    override fun speak(text: String, done: () -> Unit) {
        val me = ++job
        onFinished = done
        val clean = Speaker.forSpeech(text)
        if (clean.isBlank()) { finish(me); return }
        val queue = LinkedBlockingQueue<FloatArray>()
        val end = FloatArray(0)
        if (gen.isShutdown) { onFinished = null; fallback(clean, done); return }
        gen.execute {
            try {
                val e = engine()
                val rate = e.sampleRate()
                main.post {
                    if (me != job) return@post
                    try { startPlayer(me, rate, queue, end) } catch (t: Throwable) { job++; onFinished = null; fallback(clean, done) }
                }
                // One sentence at a time: playback starts after the first, and no Kotlin callback is handed to native code.
                val g = GenerationConfig(sid = voice(), speed = speed(), numSteps = 8, extra = mapOf("lang" to "en"))
                for (sentence in Speaker.sentences(clean)) {
                    if (me != job) break
                    val audio = e.generateWithConfig(sentence, g)
                    if (me != job) break
                    if (audio.samples.isNotEmpty()) queue.put(audio.samples)
                }
            } catch (t: Throwable) {
                main.post { if (me == job) { onFinished = null; fallback(clean, done) } }
            } finally {
                queue.put(end)
            }
        }
    }

    // If the natural voice fails to load (bad download, old phone), say it with the phone's voice instead.
    private var system: Speaker? = null
    private fun fallback(text: String, done: () -> Unit) {
        val s = system ?: Speaker(ctx) { "en-US" }.also { system = it }
        onFinished = done
        s.speak(text) { finish(job) }
    }

    private fun startPlayer(me: Int, rate: Int, queue: LinkedBlockingQueue<FloatArray>, end: FloatArray) {
        val min = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_FLOAT)
        val t = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setAudioFormat(AudioFormat.Builder().setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_FLOAT).build())
            .setBufferSizeInBytes(maxOf(min, rate * 4 / 2)) // about half a second
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()
        track?.release(); track = t
        t.play()
        Thread {
            var frames = 0L
            try {
                while (me == job) {
                    val chunk = queue.poll(200, TimeUnit.MILLISECONDS) ?: continue
                    if (chunk === end) break
                    t.write(chunk, 0, chunk.size, AudioTrack.WRITE_BLOCKING)
                    frames += chunk.size
                }
                // Let the tail of the audio finish before saying we are done.
                while (me == job && t.playbackHeadPosition < frames) Thread.sleep(30)
            } catch (_: Exception) {}
            main.post { finish(me) }
        }.apply { name = "voice-play" }.start()
    }

    private fun finish(me: Int) {
        if (me != job) return
        track?.let { runCatching { it.stop() }; it.release() }; track = null
        val f = onFinished ?: return
        onFinished = null
        f()
    }

    /** Frees the model (~250 MB) when a conversation ends; the next one loads it again in a second or two. */
    fun unload() {
        stop()
        if (!gen.isShutdown) runCatching { gen.execute { runCatching { tts?.release() }; tts = null } }
    }

    override fun stop() {
        job++
        onFinished = null
        track?.let { runCatching { it.pause(); it.flush() }; it.release() }; track = null
        system?.stop()
    }

    override fun release() {
        stop()
        system?.release()
        if (gen.isShutdown) return
        gen.execute { runCatching { tts?.release() }; tts = null }
        gen.shutdown()
    }
}
