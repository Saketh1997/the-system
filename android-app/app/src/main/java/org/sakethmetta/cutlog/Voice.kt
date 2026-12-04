package org.sakethmetta.cutlog

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer

/**
 * Hands-free dictation for the Optimus tab that keeps going through pauses.
 *
 * The old mic opened Google's RecognizerIntent dialog, which ends the moment you pause for breath. This runs
 * SpeechRecognizer inside the app instead: each time the recognizer finishes a stretch of speech (or times out on
 * silence) the text is kept and listening starts again at once, until you tap the mic to stop. Live (partial) text
 * is shown while you talk.
 *
 * It stops on its own after [maxQuietRestarts] stretches in a row that heard nothing (roughly 20 to 30 seconds of
 * silence), so a forgotten mic does not listen forever.
 *
 * Conversation mode (start(..., turn = true)) ends your turn instead of waiting for a tap: [turnPauseMs] after you
 * stop talking, or at once when the last word is "send". onDone then gets reason "turn".
 */
class Voice(
    private val ctx: Context,
    private val lang: () -> String,
    /** Called on the main thread with the whole text so far (kept + what is being heard now). */
    private val onText: (String) -> Unit,
    /** Called once when listening ends, with the final text and why ("stopped", "quiet" or an error message). */
    private val onDone: (text: String, reason: String) -> Unit,
    private val onListening: (Boolean) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private var rec: SpeechRecognizer? = null
    private var active = false
    private var kept = StringBuilder()
    private var prefix = ""
    private var partial = ""
    private var quiet = 0
    private val maxQuietRestarts = 3
    private var turn = false
    var turnPauseMs = 1500L
    /** Language for this turn instead of the one from Settings (a language lesson: "ja-JP"), or null. */
    var turnLang: String? = null
    private fun language() = turnLang ?: lang()
    private val endTurn = Runnable { if (active && kept.isNotBlank()) finish("turn") }
    private val sendWord = Regex("""[\s,.]*\b(send|send it)[.!]?\s*$""", RegexOption.IGNORE_CASE)

    val listening get() = active

    fun available() = SpeechRecognizer.isRecognitionAvailable(ctx)

    /** Starts listening; [existing] (what is already typed) is kept in front of the dictated text. */
    fun start(existing: String, turn: Boolean = false) {
        if (active) return
        this.turn = turn
        prefix = existing.trim().let { if (it.isEmpty()) "" else "$it " }
        kept = StringBuilder(); partial = ""; quiet = 0
        active = true
        onListening(true)
        listen()
    }

    /** Stops on the user's tap; whatever was heard so far is kept. */
    fun stop() = finish("stopped")

    /** Stops without calling onDone (conversation mode ending). */
    fun cancel() {
        if (!active) return
        main.removeCallbacks(endTurn)
        active = false; partial = ""
        rec?.cancel()
        onListening(false)
    }

    fun release() {
        active = false
        rec?.destroy(); rec = null
    }

    private fun text() = (prefix + kept.toString() + (if (partial.isBlank()) "" else " $partial")).replace(Regex("\\s+"), " ").trim()

    private fun finish(reason: String) {
        if (!active) return
        main.removeCallbacks(endTurn)
        if (partial.isNotBlank()) { kept.append(' ').append(partial); partial = "" }
        active = false
        rec?.cancel()
        onListening(false)
        onDone(text(), reason)
    }

    private fun listen() {
        if (!active) return
        val r = rec ?: SpeechRecognizer.createSpeechRecognizer(ctx).also { it.setRecognitionListener(listener); rec = it }
        val i = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, language())
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            // Ask for longer pauses before a stretch ends. Many recognizers ignore these; the restart loop covers that.
            // In a conversation the turn should end soon after he stops; dictation keeps the long pauses.
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, if (turn) 1500L else 4000L)
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, if (turn) 1200L else 3000L)
            .apply { if (!turn) putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 15000L) }
        // In a lesson he mixes the lesson language with his own ("what does that mean", "stop the lesson").
        // Android 14+ recognizers that can switch language mid-speech are told both; others ignore this.
        val other = lang()
        if (turnLang != null && turnLang != other && android.os.Build.VERSION.SDK_INT >= 34) {
            i.putExtra(RecognizerIntent.EXTRA_ENABLE_LANGUAGE_SWITCH, RecognizerIntent.LANGUAGE_SWITCH_BALANCED)
                .putStringArrayListExtra(RecognizerIntent.EXTRA_LANGUAGE_SWITCH_ALLOWED_LANGUAGES, arrayListOf(turnLang!!, other))
        }
        try { r.startListening(i) } catch (e: Exception) { finish("Voice failed: ${e.message}") }
    }

    private fun keep(results: Bundle?) {
        val t = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
        partial = ""
        if (t.isNotEmpty()) { kept.append(' ').append(t); quiet = 0 } else quiet++
        onText(text())
        if (turn && t.isNotEmpty()) {
            val all = kept.toString()
            if (sendWord.containsMatchIn(all)) { kept = StringBuilder(all.replace(sendWord, "")); finish("turn"); return }
            // Wait a moment for more speech before ending the turn; any new speech cancels this.
            main.removeCallbacks(endTurn); main.postDelayed(endTurn, turnPauseMs)
        }
    }

    private fun again() {
        if (!active) return
        if (turn && quiet >= maxQuietRestarts && kept.isNotBlank()) { finish("turn"); return }
        if (quiet >= maxQuietRestarts) { finish("quiet"); return }
        // A short gap lets the recognizer free the microphone before the next stretch.
        main.postDelayed({ listen() }, 120)
    }

    private val listener = object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) {}
        // Not a reason to keep the turn open: with music or room noise this fires on any sound, and the turn then
        // waited for several more silent stretches (10 to 20 s). Only real words (onPartialResults) hold it open.
        override fun onBeginningOfSpeech() { if (!turn) quiet = 0 }
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}

        override fun onPartialResults(partialResults: Bundle?) {
            val t = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
            if (t.isNotEmpty() && active) { partial = t; main.removeCallbacks(endTurn); onText(text()) }
        }

        override fun onResults(results: Bundle?) {
            if (!active) return
            keep(results)
            again()
        }

        override fun onError(error: Int) {
            if (!active) return
            when (error) {
                // Silence or nothing understood: keep any live text and listen again.
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                    if (partial.isNotBlank()) { kept.append(' ').append(partial); partial = ""; quiet = 0; onText(text()) } else quiet++
                    // A stretch with nothing new after he already said something: his turn is over.
                    if (turn && kept.isNotBlank()) { main.removeCallbacks(endTurn); if (quiet > 0) finish("turn") else main.postDelayed(endTurn, turnPauseMs) }
                    if (active) again()
                }
                // The previous session had not let go yet; start over with a fresh recognizer.
                SpeechRecognizer.ERROR_RECOGNIZER_BUSY, SpeechRecognizer.ERROR_CLIENT -> {
                    rec?.destroy(); rec = null
                    main.postDelayed({ listen() }, 300)
                }
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> finish("Microphone permission is off")
                SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT, SpeechRecognizer.ERROR_SERVER ->
                    finish("Voice needs the network (or the offline speech pack for ${language()})")
                SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE ->
                    finish("Speech for ${language()} isn't available on this phone")
                else -> finish("Voice stopped (error $error)")
            }
        }
    }
}
