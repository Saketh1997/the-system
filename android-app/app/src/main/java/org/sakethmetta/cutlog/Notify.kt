package org.sakethmetta.cutlog

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject

object Notify {
    const val CHANNEL = "system"
    const val ID_LEVEL = 1
    const val ID_ERROR = 2

    fun channel(ctx: Context) {
        val ch = NotificationChannel(CHANNEL, "System messages", NotificationManager.IMPORTANCE_DEFAULT)
        ch.description = "Level ups, attribute gains, and writes that could not be saved"
        ch.lightColor = Color.rgb(0, 180, 255)
        ctx.getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
    }

    fun post(ctx: Context, id: Int, title: String, text: String) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        channel(ctx)
        val open = PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_star)
            .setColor(Color.rgb(0, 180, 255))
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        try { NotificationManagerCompat.from(ctx).notify(id, n) } catch (_: SecurityException) {}
    }

    /** Announce a level reached outside the app once ever. The first run only records the current level. */
    fun levelCheck(ctx: Context, prefs: Prefs, status: JSONObject) {
        val level = status.optInt("level", 0)
        val seen = prefs.seenLevel
        if (seen >= 0 && level > seen) {
            val gains = status.optJSONArray("todayGains").objects()
                .joinToString("  ") { "${it.optString("short")} ${org.sakethmetta.cutlog.ui.gain10(it.optDouble("points"))}" }
                .let { if (it.isBlank()) "" else "Today: $it" }
            post(ctx, ID_LEVEL, "[Ding!] Level $level reached", listOf("Rank: ${status.optString("rank")}", gains)
                .filter { it.isNotBlank() }.joinToString("\n"))
        }
        // Never lower it: XP re-scoring can dip the level under a threshold and back, which is not a new level.
        if (level > seen) prefs.seenLevel = level
    }
}
