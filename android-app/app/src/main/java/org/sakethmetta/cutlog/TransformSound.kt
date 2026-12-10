package org.sakethmetta.cutlog

import android.content.Context
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper

/**
 * "Optimus, transform": when the server's reply carries sound "transform", this plays assets/sounds/transform.mp3
 * in place of speaking the reply (the popup still shows the text). The file is bundled at build time and kept out of
 * git (the repo is public); without it the reply is spoken as usual.
 */
class TransformSound(private val ctx: Context) : Talker {
    private val main = Handler(Looper.getMainLooper())
    private var player: MediaPlayer? = null
    private var done: (() -> Unit)? = null

    override val speaking get() = player?.isPlaying == true

    override fun speak(text: String, done: () -> Unit) {
        stop()
        this.done = done
        val p = runCatching {
            ctx.assets.openFd(ASSET).use { fd ->
                MediaPlayer().apply {
                    setAudioAttributes(AudioRoute.attributes()) // same route as his voice (Bluetooth headset too)
                    setDataSource(fd.fileDescriptor, fd.startOffset, fd.length)
                    setOnCompletionListener { finish() }
                    setOnErrorListener { _, _, _ -> finish(); true }
                    prepare()
                }
            }
        }.getOrNull()
        if (p == null) { finish(); return }
        player = p
        p.start()
    }

    private fun finish() {
        player?.release()
        player = null
        val d = done
        done = null
        if (d != null) main.post(d)
    }

    override fun stop() {
        done = null
        player?.run { runCatching { stop() }; release() }
        player = null
    }

    override fun release() = stop()

    companion object {
        private const val ASSET = "sounds/transform.mp3"
        /** True when the sound was bundled into this build. */
        fun available(ctx: Context) = runCatching { ctx.assets.openFd(ASSET).close(); true }.getOrDefault(false)
    }
}
