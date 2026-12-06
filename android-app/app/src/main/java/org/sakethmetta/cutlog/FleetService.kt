package org.sakethmetta.cutlog

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.app.NotificationCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** What the fleet link is doing, for Settings. */
object FleetLive {
    var state by mutableStateOf("off") // off, connecting, online, offline
    var detail by mutableStateOf<String?>(null)
}

/**
 * The fleet link (server src/fleet.js, docs/fleet.md): one WebSocket to /api/fleet, kept open as a quiet foreground
 * service, so Optimus can run this device's actions when Saketh talks to another device ("play X on the tablet").
 * The actions are the same as in a conversation (PhoneActions); calls and replies keep their spoken-yes rule.
 */
class FleetService : Service() {
    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        // Under Cloudflare's 100 s idle timeout; the only regular traffic (one tiny frame), and it notices a dead link.
        .pingInterval(80, TimeUnit.SECONDS)
        .build()
    private val main = Handler(Looper.getMainLooper())
    private val work = Executors.newSingleThreadExecutor()
    private val prefs get() = Repo.get(this).prefs
    private var ws: WebSocket? = null
    private var backoff = MIN_BACKOFF
    private var stopping = false
    private val retry = Runnable { if (!stopping && ws == null) connect() }
    private var netCallback: ConnectivityManager.NetworkCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!prefs.fleet || !prefs.configured) { stopSelf(); return START_NOT_STICKY }
        if (!foreground()) { stopSelf(); return START_NOT_STICKY }
        if (intent?.action == ACTION_RECONNECT) { ws?.close(1000, "reconnect"); ws = null; backoff = MIN_BACKOFF }
        if (ws == null) { main.removeCallbacks(retry); connect() }
        watchNetwork()
        return START_STICKY
    }

    private fun connect() {
        FleetLive.state = "connecting"; FleetLive.detail = null
        val req = Request.Builder().url(prefs.server + "/api/fleet").header("Authorization", "Bearer ${prefs.token}").build()
        ws = http.newWebSocket(req, Listener())
    }

    private inner class Listener : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            webSocket.send(hello(this@FleetService).toString())
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val m = runCatching { JSONObject(text) }.getOrNull() ?: return
            when (m.optString("type")) {
                "welcome" -> {
                    main.post { backoff = MIN_BACKOFF; FleetLive.state = "online"; FleetLive.detail = m.optString("name") }
                    if (m.optLong("latest") > BuildConfig.VERSION_CODE) Updater.check(this@FleetService, force = true)
                }
                "run" -> work.execute {
                    val r = runCatching { PhoneActions(this@FleetService).run(m.optString("tool"), m.optJSONObject("args") ?: JSONObject()) }
                        .getOrElse { PhoneActions.Result(false, "Failed: ${it.message}") }
                    webSocket.send(JSONObject().put("type", "result").put("id", m.optString("id")).put("ok", r.ok).put("text", r.text).toString())
                }
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = lost(webSocket, reason.ifBlank { "closed" }, code == 4002)
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
            lost(webSocket, if (response?.code == 401) "wrong token" else t.message ?: "no connection", false)
    }

    /** The connection dropped: try again later (5 s doubling to 5 min; at once when the network comes back). */
    private fun lost(socket: WebSocket, why: String, replaced: Boolean) {
        main.post {
            if (ws !== socket) return@post
            ws = null
            FleetLive.state = if (stopping) "off" else "offline"; FleetLive.detail = why
            if (stopping || replaced) return@post
            main.removeCallbacks(retry)
            main.postDelayed(retry, backoff)
            backoff = (backoff * 2).coerceAtMost(MAX_BACKOFF)
        }
    }

    private fun watchNetwork() {
        if (netCallback != null) return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { main.post { if (ws == null && !stopping) { backoff = MIN_BACKOFF; main.removeCallbacks(retry); main.postDelayed(retry, 1500) } } }
        }
        runCatching { getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(cb); netCallback = cb }
    }

    override fun onDestroy() {
        stopping = true
        main.removeCallbacks(retry)
        ws?.close(1000, "bye"); ws = null
        netCallback?.let { runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) } }
        work.shutdown()
        FleetLive.state = "off"; FleetLive.detail = null
        super.onDestroy()
    }

    private fun foreground(): Boolean = try {
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTE_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(NOTE_ID, notification())
        true
    } catch (e: Exception) {
        FleetLive.state = "off"; FleetLive.detail = "Open the app to join the fleet"
        false
    }

    private fun notification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Fleet link", NotificationManager.IMPORTANCE_MIN).apply {
            description = "Required by Android to stay connected so Optimus can use this device from your other devices."
            setShowBadge(false)
        })
        val open = PendingIntent.getActivity(this, 3, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_star)
            .setContentTitle("Optimus fleet")
            .setContentText("${deviceName(this)} is reachable from your other devices")
            .setContentIntent(open)
            .setOngoing(true).setSilent(true).setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()
    }

    companion object {
        private const val CHANNEL = "fleet"
        private const val NOTE_ID = 43
        private const val MIN_BACKOFF = 5_000L
        private const val MAX_BACKOFF = 300_000L
        const val ACTION_RECONNECT = "org.sakethmetta.cutlog.FLEET_RECONNECT"

        fun kind(ctx: Context) = if (ctx.resources.configuration.smallestScreenWidthDp >= 600) "tablet" else "phone"

        /** The name Optimus calls this device by: set in Settings, else "Phone" / "Tablet". */
        fun deviceName(ctx: Context) = Repo.get(ctx).prefs.deviceName.ifBlank { kind(ctx).replaceFirstChar { it.uppercase() } }

        fun hello(ctx: Context): JSONObject {
            val telephony = ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)
            val tools = PhoneActions.TOOLS.filter { telephony || it != "call_contact" }
            return JSONObject().put("type", "hello").put("id", Repo.get(ctx).prefs.deviceId).put("name", deviceName(ctx))
                .put("kind", kind(ctx)).put("tools", JSONArray(tools)).put("aliases", JSONArray(listOf(Build.MODEL)))
                .put("app", BuildConfig.VERSION_NAME)
        }

        /** Starts (or reconnects) the link when the fleet is on, stops it when off. */
        fun sync(ctx: Context, reconnect: Boolean = false) {
            val i = Intent(ctx, FleetService::class.java)
            if (!Repo.get(ctx).prefs.fleet) { ctx.stopService(i); return }
            if (reconnect) i.action = ACTION_RECONNECT
            runCatching { ctx.startForegroundService(i) }.onFailure { FleetLive.detail = "Could not start: ${it.message}" }
        }
    }
}

/** Joins the fleet again after a reboot or an app update. */
class FleetBoot : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) FleetService.sync(ctx)
    }
}
