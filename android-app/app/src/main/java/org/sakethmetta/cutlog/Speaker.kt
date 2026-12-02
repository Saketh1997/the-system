package org.sakethmetta.cutlog

import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.Locale

/**
 * Reads Optimus replies aloud for conversation mode, with the phone's own text to speech (free, works offline).
 * The reply is split into sentences and queued, so speech starts at once and stop() can cut it short.
 */
class Speaker(ctx: Context, private val lang: () -> String) : Talker {
    private val main = Handler(Looper.getMainLooper())
    private var ready = false
    private var pending: Pair<String, () -> Unit>? = null
    private var onFinished: (() -> Unit)? = null
    private var lastId = ""
    private val tts: TextToSpeech = TextToSpeech(ctx.applicationContext) { status ->
        main.post {
            ready = status == TextToSpeech.SUCCESS
            pending?.let { (t, done) -> pending = null; if (ready) speak(t, done) else done() }
        }
    }

    init {
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}
            override fun onDone(utteranceId: String?) { if (utteranceId == lastId) main.post { finished() } }
            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) { main.post { finished() } }
            override fun onError(utteranceId: String?, errorCode: Int) { main.post { finished() } }
            override fun onStop(utteranceId: String?, interrupted: Boolean) {}
        })
    }

    override val speaking get() = onFinished != null

    /** Speaks [text]; [done] runs once on the main thread when it ends (not when stop() cuts it). */
    override fun speak(text: String, done: () -> Unit) {
        if (!ready) { pending = text to done; return }
        tts.language = Locale.forLanguageTag(lang())
        tts.setAudioAttributes(AudioRoute.attributes()) // reaches a Bluetooth headset in call mode too
        val parts = sentences(forSpeech(text))
        if (parts.isEmpty()) { done(); return }
        onFinished = done
        parts.forEachIndexed { i, s ->
            val id = "u${System.nanoTime()}-$i"
            if (i == parts.lastIndex) lastId = id
            tts.speak(s, if (i == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD, Bundle(), id)
        }
    }

    override fun stop() {
        onFinished = null; pending = null
        tts.stop()
    }

    override fun release() { stop(); tts.shutdown() }

    private fun finished() {
        val f = onFinished ?: return
        onFinished = null
        f()
    }

    companion object {
        /** Markdown and symbols out, so the voice doesn't read "asterisk asterisk". */
        fun forSpeech(md: String): String = md.lines()
            .filterNot { it.trim().matches(Regex("""^\*\*[^*]+\*\*$""")) } // the bold profession line
            .joinToString("\n")
            .replace(Regex("""\[([^\]]+)]\([^)]*\)"""), "$1")
            .replace(Regex("""[*_`#>|]+"""), "")
            .replace(Regex("""^\s*[-•▸]\s+""", RegexOption.MULTILINE), "")
            .replace("→", " to ").replace("≈", "about ").replace("&", " and ")
            .replace(Regex("""\s+"""), " ").trim()

        fun sentences(t: String): List<String> =
            t.split(Regex("""(?<=[.!?])\s+""")).map { it.trim() }.filter { it.isNotEmpty() }
    }
}
