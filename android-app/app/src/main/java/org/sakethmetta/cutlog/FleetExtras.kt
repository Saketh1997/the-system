package org.sakethmetta.cutlog

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.speech.tts.TextToSpeech
import androidx.core.app.NotificationCompat

/**
 * "Find my phone": rings loudly on the alarm stream (heard on silent; Do Not Disturb lets alarms through), vibrates,
 * and shows a notification with Stop. Stops by itself after 45 s, or with "stop ringing" from any device.
 */
object Ringer {
    private const val NOTE_ID = 44
    private const val CHANNEL = "ring"
    private val main = Handler(Looper.getMainLooper())
    private var player: MediaPlayer? = null
    private var savedAlarm = -1
    private val autoStop = Runnable { stop(appCtx ?: return@Runnable) }
    private var appCtx: Context? = null

    fun start(ctx: Context) = main.post {
        val c = ctx.applicationContext
        appCtx = c
        stopSound(c)
        val am = c.getSystemService(AudioManager::class.java)
        savedAlarm = am.getStreamVolume(AudioManager.STREAM_ALARM)
        runCatching { am.setStreamVolume(AudioManager.STREAM_ALARM, am.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0) }
        val uri = RingtoneManager.getActualDefaultRingtoneUri(c, RingtoneManager.TYPE_ALARM) ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
        player = runCatching {
            MediaPlayer().apply {
                setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                setDataSource(c, uri)
                isLooping = true
                prepare()
                start()
            }
        }.getOrNull()
        runCatching { c.getSystemService(Vibrator::class.java).vibrate(VibrationEffect.createWaveform(longArrayOf(0, 800, 400), 0)) }
        notify(c)
        main.removeCallbacks(autoStop)
        main.postDelayed(autoStop, 45_000)
    }

    fun stop(ctx: Context) = main.post {
        stopSound(ctx.applicationContext)
        ctx.getSystemService(NotificationManager::class.java).cancel(NOTE_ID)
    }

    val ringing get() = player != null

    private fun stopSound(c: Context) {
        main.removeCallbacks(autoStop)
        player?.let { runCatching { it.stop(); it.release() } }
        player = null
        runCatching { c.getSystemService(Vibrator::class.java).cancel() }
        if (savedAlarm >= 0) runCatching { c.getSystemService(AudioManager::class.java).setStreamVolume(AudioManager.STREAM_ALARM, savedAlarm, 0) }
        savedAlarm = -1
    }

    private fun notify(c: Context) {
        val nm = c.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Find my device", NotificationManager.IMPORTANCE_HIGH))
        val stop = PendingIntent.getBroadcast(c, 5, Intent(c, RingStop::class.java), PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(c, CHANNEL)
            .setSmallIcon(R.drawable.ic_star)
            .setContentTitle("Optimus is ringing this device")
            .setContentText("Tap Stop when you've found it")
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .addAction(0, "Stop", stop)
            .setContentIntent(stop)
            .build()
        runCatching { nm.notify(NOTE_ID, n) }
    }
}

class RingStop : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) { Ringer.stop(ctx) }
}

/** Says a short text out loud on this device (announcements from other devices), with the phone's own voice. */
object Announcer {
    private var tts: TextToSpeech? = null
    private var ready = false
    private val waiting = mutableListOf<String>()

    @Synchronized
    fun say(ctx: Context, text: String) {
        if (ready) { speakNow(text); return }
        waiting += text
        if (tts == null) tts = TextToSpeech(ctx.applicationContext) { status ->
            synchronized(this) {
                ready = status == TextToSpeech.SUCCESS
                if (ready) { tts?.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()); waiting.forEach { speakNow(it) } }
                waiting.clear()
            }
        }
    }

    private fun speakNow(text: String) { tts?.speak(text, TextToSpeech.QUEUE_ADD, null, "announce-${System.nanoTime()}") }
}
