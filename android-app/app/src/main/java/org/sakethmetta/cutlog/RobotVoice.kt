package org.sakethmetta.cutlog

import android.content.Context
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import java.io.File

/**
 * The robot voice: the server turns each reply into Optimus's RVC voice on machinegun's GPU and sends links.
 *
 * Since 3.15 a reply comes as pieces (reply field "audioParts": [{audio, text}], first piece short). The server makes
 * them one after another without waiting for the phone; here every piece is downloaded as soon as the server has it,
 * so piece 2 arrives while piece 1 is playing, and the next one is chained to the current player
 * (setNextMediaPlayer) so they play back to back. A piece that fails to download or play is spoken by [fallback]
 * (the natural or the phone voice), then the robot voice goes on with the next piece, so he always hears the
 * whole answer. Older servers send one link ("audio"): that is a single piece.
 */
class RobotVoice(
    private val ctx: Context,
    private val api: Api,
    private val parts: List<Pair<String, String>>, // (link, text) per piece, in order
    private val fallback: Talker,
    private val scope: CoroutineScope,
) : Talker {
    constructor(ctx: Context, api: Api, path: String, fallback: Talker, scope: CoroutineScope) :
        this(ctx, api, listOf(path to ""), fallback, scope)

    private val main = Handler(Looper.getMainLooper())
    private var player: MediaPlayer? = null
    private var nextPlayer: MediaPlayer? = null
    private var jobs = mutableListOf<Job>()
    private var files: List<CompletableDeferred<File?>> = emptyList()
    private var index = 0
    private var fullText = ""
    private var done: (() -> Unit)? = null
    private var usingFallback = false
    private var stopped = false

    override val speaking get() = !stopped && done != null

    override fun speak(text: String, done: () -> Unit) {
        stop()
        stopped = false
        this.done = done
        fullText = text
        index = 0
        files = parts.map { CompletableDeferred<File?>() }
        // Downloads, one after another in order: the server answers each link when that piece is made.
        jobs += scope.launch {
            for ((i, part) in parts.withIndex()) {
                if (stopped) return@launch
                val f = File(ctx.cacheDir, "optimus-reply-$i.ogg")
                files[i].complete(runCatching { api.download(part.first, f); f }.getOrNull())
            }
        }
        playPiece(0)
    }

    /** Text to say with the fallback for piece [i]: its own text, or the whole reply for an old single link. */
    private fun textOf(i: Int) = parts[i].second.ifBlank { if (parts.size == 1) fullText else "" }

    private fun playPiece(i: Int) {
        if (stopped) return
        if (i >= parts.size) { finish(); return }
        index = i
        jobs += scope.launch {
            val f = files[i].await()
            if (stopped) return@launch
            val p = f?.let { prepared(it) }
            if (p == null) { fallbackPiece(i); return@launch }
            player = p
            p.start()
            chainNext(i + 1)
        }
    }

    /** While piece [i - 1] plays, get piece [i] ready and hand it to the current player, so it starts with no gap. */
    private fun chainNext(i: Int) {
        if (i >= parts.size) return
        jobs += scope.launch {
            val f = files[i].await()
            if (stopped || index != i - 1) return@launch
            val n = f?.let { prepared(it) } ?: return@launch // failed: onCompletion plays the fallback for it
            val cur = player
            if (cur != null && runCatching { cur.isPlaying }.getOrDefault(false) && runCatching { cur.setNextMediaPlayer(n) }.isSuccess) nextPlayer = n
            else n.release() // piece i-1 already ended: onCompletion will prepare piece i itself
        }
    }

    private fun prepared(f: File): MediaPlayer? = runCatching {
        MediaPlayer().apply {
            setAudioAttributes(AudioRoute.attributes()) // same route as the other voices (Bluetooth headset too)
            setDataSource(f.path)
            setOnCompletionListener { mp -> onPieceDone(mp) }
            setOnErrorListener { mp, _, _ -> onPieceDone(mp); true }
            prepare()
        }
    }.getOrNull()

    private fun onPieceDone(mp: MediaPlayer) {
        if (stopped || mp !== player) return
        val chained = nextPlayer
        mp.release()
        if (chained != null) {
            // Android has already started the chained player.
            nextPlayer = null
            player = chained
            index += 1
            chainNext(index + 1)
        } else {
            player = null
            playPiece(index + 1)
        }
    }

    private fun fallbackPiece(i: Int) {
        val t = textOf(i)
        if (t.isBlank()) { playPiece(i + 1); return }
        usingFallback = true
        fallback.speak(t) { main.post { usingFallback = false; if (!stopped) playPiece(i + 1) } }
    }

    private fun finish() {
        player?.release(); player = null
        nextPlayer?.release(); nextPlayer = null
        val d = done
        done = null
        if (d != null) main.post(d)
    }

    override fun stop() {
        stopped = true
        done = null
        jobs.forEach { it.cancel() }
        jobs.clear()
        player?.run { runCatching { stop() }; release() }
        player = null
        nextPlayer?.release(); nextPlayer = null
        if (usingFallback) fallback.stop()
        usingFallback = false
    }

    /** The fallback is the service's shared talker: only stop it here, never release it. */
    override fun release() = stop()
}
