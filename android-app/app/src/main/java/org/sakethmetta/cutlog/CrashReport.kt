package org.sakethmetta.cutlog

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File

/**
 * Crash reports without adb. Kotlin crashes are written to a file as they happen; native crashes (the natural voice
 * engine) and ANRs are read back from Android's exit history on the next start. Both are sent to the server
 * (POST /api/crash), which prints them in its log (k8s/deploy.sh logs) and keeps them in /data/crashes.log.
 */
object CrashReport {
    private fun file(ctx: Context) = File(ctx.filesDir, "crash.txt")

    fun install(ctx: Context) {
        val app = ctx.applicationContext
        val prev = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            runCatching { file(app).writeText("Kotlin crash on thread ${t.name}:\n${e.stackTraceToString().take(12000)}") }
            prev?.uncaughtException(t, e)
        }
    }

    suspend fun send(ctx: Context, api: Api) = withContext(Dispatchers.IO) {
        val prefs = ctx.getSharedPreferences("cutlog", Context.MODE_PRIVATE)
        val reports = mutableListOf<String>()
        file(ctx).takeIf { it.exists() }?.let { reports += it.readText(); it.delete() }
        if (Build.VERSION.SDK_INT >= 30) runCatching {
            val since = prefs.getLong("exit_seen", 0)
            val am = ctx.getSystemService(ActivityManager::class.java)
            val exits = am.getHistoricalProcessExitReasons(ctx.packageName, 0, 5)
                .filter { it.timestamp > since && it.reason in setOf(ApplicationExitInfo.REASON_CRASH_NATIVE, ApplicationExitInfo.REASON_ANR, ApplicationExitInfo.REASON_LOW_MEMORY) }
            for (x in exits) {
                val kind = when (x.reason) { ApplicationExitInfo.REASON_CRASH_NATIVE -> "Native crash"; ApplicationExitInfo.REASON_ANR -> "ANR"; else -> "Killed for low memory" }
                // Native crashes come with a tombstone (protobuf); its readable strings hold the signal and backtrace.
                val trace = runCatching { x.traceInputStream?.use { printable(it.readBytes()) } }.getOrNull().orEmpty()
                reports += "$kind at ${java.util.Date(x.timestamp)} (pss ${x.pss / 1024} MB): ${x.description ?: ""}\n${trace.take(12000)}"
            }
            am.getHistoricalProcessExitReasons(ctx.packageName, 0, 1).firstOrNull()?.let { prefs.edit().putLong("exit_seen", it.timestamp).apply() }
        }
        for (r in reports) runCatching {
            api.call("POST", "/api/crash", JSONObject().put("text", r).put("app", BuildConfig.VERSION_NAME)
                .put("device", "${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.RELEASE}"))
        }
    }

    private fun printable(b: ByteArray): String {
        val out = StringBuilder(); val cur = StringBuilder()
        for (x in b) {
            val c = x.toInt() and 0xff
            if (c in 32..126) cur.append(c.toChar()) else { if (cur.length >= 6) out.append(cur).append('\n'); cur.setLength(0) }
            if (out.length > 20000) break
        }
        return out.toString()
    }
}
