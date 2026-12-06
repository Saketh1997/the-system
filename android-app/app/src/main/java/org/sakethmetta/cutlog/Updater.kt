package org.sakethmetta.cutlog

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Updates the app from the server: GET /api/app/latest says the newest version; if it is newer than this one, the APK
 * (/api/app/apk) is downloaded, checked against its sha256 and installed with PackageInstaller.
 *
 * Android asks once ("Install update?") while the app was installed by another app (Files, Chrome). After the app has
 * installed itself once it is its own installer, and on Android 12+ later updates go in without a prompt.
 * Checked every 6 hours (from SyncWorker) and right away when the fleet hub says a newer version is out.
 */
object Updater {
    private const val TAG = "Updater"
    private const val CHANNEL = "updates"
    private const val NOTE_ID = 7301
    private const val EVERY_MS = 6 * 3600_000L
    private val one = Executors.newSingleThreadExecutor()
    @Volatile private var busy = false

    /** Checks now when forced or when the last check is over 6 hours old. Never throws; runs off the main thread. */
    fun check(ctx: Context, force: Boolean = false) {
        val app = ctx.applicationContext
        val sp = app.getSharedPreferences("updater", Context.MODE_PRIVATE)
        if (!force && System.currentTimeMillis() - sp.getLong("checked", 0) < EVERY_MS) return
        if (busy) return
        busy = true
        one.execute {
            try {
                sp.edit().putLong("checked", System.currentTimeMillis()).apply()
                run(app)
            } catch (e: Exception) {
                Log.w(TAG, "update check failed: ${e.message}")
            } finally { busy = false }
        }
    }

    /** The app came to the front: if an update waited for "Allow from this source" and it is now allowed, go on. */
    fun resumed(ctx: Context) {
        val sp = ctx.getSharedPreferences("updater", Context.MODE_PRIVATE)
        if (sp.getBoolean("waiting", false) && ctx.packageManager.canRequestPackageInstalls()) {
            sp.edit().putBoolean("waiting", false).apply()
            check(ctx, force = true)
        }
    }

    private fun run(ctx: Context) {
        val prefs = Repo.get(ctx).prefs
        if (prefs.server.isBlank()) return
        val http = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(120, TimeUnit.SECONDS).build()
        fun get(path: String) = Request.Builder().url(prefs.server + path).header("Authorization", "Bearer ${prefs.token}").build()

        val latest = http.newCall(get("/api/app/latest")).execute().use { r ->
            if (!r.isSuccessful) return
            JSONObject(r.body.string())
        }
        val code = latest.optLong("versionCode")
        if (code <= BuildConfig.VERSION_CODE) return
        val name = latest.optString("versionName", code.toString())

        if (!ctx.packageManager.canRequestPackageInstalls()) {
            // Remembered, so coming back to the app after allowing it continues the update (resumed()).
            ctx.getSharedPreferences("updater", Context.MODE_PRIVATE).edit().putBoolean("waiting", true).apply()
            note(ctx, "Allow The System to install its updates", "Version $name is ready. Tap, then turn on \"Allow from this source\".",
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${ctx.packageName}")))
            return
        }

        val apk = File(ctx.cacheDir, "update.apk")
        http.newCall(get("/api/app/apk")).execute().use { r ->
            if (!r.isSuccessful) return
            apk.outputStream().use { out -> r.body.byteStream().copyTo(out) }
        }
        val want = latest.optString("sha256").lowercase()
        if (want.isNotBlank() && sha256(apk) != want) { Log.w(TAG, "update $name: sha256 does not match, not installing"); apk.delete(); return }
        install(ctx, apk, name)
    }

    private fun install(ctx: Context, apk: File, name: String) {
        val pi = ctx.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(ctx.packageName)
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            if (Build.VERSION.SDK_INT >= 34) setRequestUpdateOwnership(true)
        }
        val id = pi.createSession(params)
        pi.openSession(id).use { s ->
            s.openWrite("base.apk", 0, apk.length()).use { out -> apk.inputStream().use { it.copyTo(out) }; s.fsync(out) }
            val done = Intent(ctx, UpdateDone::class.java).putExtra("name", name)
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
            s.commit(PendingIntent.getBroadcast(ctx, id, done, flags).intentSender)
        }
        Log.i(TAG, "installing $name")
    }

    private fun sha256(f: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        f.inputStream().use { i -> val b = ByteArray(1 shl 16); while (true) { val n = i.read(b); if (n < 0) break; md.update(b, 0, n) } }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    fun note(ctx: Context, title: String, text: String, tap: Intent?) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "App updates", NotificationManager.IMPORTANCE_DEFAULT))
        val b = NotificationCompat.Builder(ctx, CHANNEL).setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(title).setContentText(text).setStyle(NotificationCompat.BigTextStyle().bigText(text)).setAutoCancel(true)
        if (tap != null) b.setContentIntent(PendingIntent.getActivity(ctx, NOTE_ID, tap.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
        runCatching { nm.notify(NOTE_ID, b.build()) }
    }
}

/** PackageInstaller's answer. Android wants a yes (first self-update): show its prompt, or a notification to tap. */
class UpdateDone : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        val name = intent.getStringExtra("name") ?: "the new version"
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                @Suppress("DEPRECATION")
                val confirm = (if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                    else intent.getParcelableExtra(Intent.EXTRA_INTENT)) ?: return
                // From the background Android may not open the prompt; the notification always works.
                Updater.note(ctx, "The System $name is ready", "Tap to install the update. After this one, updates install by themselves.", confirm)
                runCatching { ctx.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            }
            PackageInstaller.STATUS_SUCCESS -> Log.i("Updater", "updated to $name")
            else -> {
                val msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "unknown error"
                Log.w("Updater", "update to $name failed: $msg")
                Updater.note(ctx, "Update to $name failed", msg, null)
            }
        }
    }
}
