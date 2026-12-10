package org.sakethmetta.cutlog

import android.Manifest
import android.accessibilityservice.AccessibilityService
import android.app.RemoteInput
import android.app.SearchManager
import android.content.ComponentName
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.SystemClock
import android.provider.AlarmClock
import android.provider.CalendarContract
import android.provider.ContactsContract
import android.provider.MediaStore
import android.provider.Settings
import android.provider.Telephony
import android.view.KeyEvent
import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * Carries out Optimus's phone actions (the server's phone tools, src/phone.js). Each returns ok + a short text
 * for the model. [leaves] marks actions that put another app in front (music, YouTube, camera...): the
 * conversation ends after the reply so Optimus doesn't listen to the video or the song.
 *
 * Calls and message replies need a spoken yes: the first request only "arms" them and returns a question for
 * the model; confirmed=true is accepted only in a LATER turn (so the model can't confirm on its own).
 */
class PhoneActions(private val ctx: Context) {
    data class Result(val ok: Boolean, val text: String, val leaves: Boolean = false)

    private val prefs get() = Repo.get(ctx).prefs
    private fun ok(t: String, leaves: Boolean = false) = Result(true, t, leaves)
    private fun fail(t: String) = Result(false, t)
    private fun has(p: String) = ctx.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED
    private fun needs(what: String) = fail("$what is off. Saketh can turn it on in The System: Settings > Optimus phone access.")

    fun run(tool: String, a: JSONObject): Result = try {
        when (tool) {
            "set_alarm" -> alarm(a)
            "set_timer" -> timer(a)
            "media_control" -> media(a.optString("action"), a.optString("app"))
            "play_media" -> playMedia(a.optString("query"), a.optString("app"))
            "open_url" -> openUrl(a.optString("url"), a.optString("app"))
            "open_app" -> openApp(a.optString("name"))
            "open_settings" -> openSettings(a.optString("page"))
            "screen_action" -> screen(a.optString("action"))
            "set_volume" -> volume(a.optString("level"))
            "device_state" -> deviceState()
            "ring" -> if (a.optBoolean("stop")) { Ringer.stop(ctx); ok("Stopped ringing.") } else { Ringer.start(ctx); ok("Ringing.") }
            "speak" -> a.optString("text").takeIf { it.isNotBlank() }?.let { Announcer.say(ctx, it); ok("Said it.") } ?: fail("Nothing to say.")
            "play_handoff" -> handoff(a.optString("app"), a.optString("query"), a.optLong("position_ms"))
            "do_not_disturb" -> dnd(a.optBoolean("on"))
            "read_messages" -> readMessages(a.optString("from"), a.optString("app"), a.optInt("limit", 8))
            "reply_message" -> reply(a.optString("to"), a.optString("text"), a.optBoolean("confirmed"))
            "call_contact" -> call(a.optString("who"), a.optBoolean("confirmed"))
            "take_note" -> note(a.optString("text"), a.optString("title"))
            "find_file" -> findFile(a.optString("query"), a.optString("kind", "any"))
            "open_file" -> openFile(a.optString("id"))
            "calendar_events" -> calendarEvents(a.optString("from"), a.optString("to"), a.optString("calendar"))
            "calendar_add" -> calendarAdd(a)
            else -> fail("This app version can't do $tool yet.")
        }
    } catch (e: SecurityException) {
        fail("Android refused: ${e.message}")
    } catch (e: Exception) {
        fail("${e.javaClass.simpleName}: ${e.message}")
    }

    // ---- starting activities from the background needs "Display over other apps" (the popup's permission)
    private fun start(i: Intent, leaves: Boolean = true, said: String): Result {
        if (!Settings.canDrawOverlays(ctx)) return needs("\"Popup over other apps\" (needed to open apps)")
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.startActivity(i)
        return ok(said, leaves)
    }

    private fun installed(pkg: String) = runCatching { ctx.packageManager.getPackageInfo(pkg, 0); true }.getOrDefault(false)
    private fun resolves(i: Intent) = ctx.packageManager.queryIntentActivities(i, 0).isNotEmpty()

    // ---- alarms, timers
    private fun alarm(a: JSONObject): Result {
        val (h, m) = a.optString("time").split(":").map { it.trim().toInt() }
        val i = Intent(AlarmClock.ACTION_SET_ALARM).putExtra(AlarmClock.EXTRA_HOUR, h).putExtra(AlarmClock.EXTRA_MINUTES, m)
            .putExtra(AlarmClock.EXTRA_SKIP_UI, true)
        a.optString("label").takeIf { it.isNotBlank() }?.let { i.putExtra(AlarmClock.EXTRA_MESSAGE, it) }
        return start(i, leaves = false, said = "Alarm set for %02d:%02d.".format(h, m))
    }

    private fun timer(a: JSONObject): Result {
        val s = a.optInt("seconds")
        val i = Intent(AlarmClock.ACTION_SET_TIMER).putExtra(AlarmClock.EXTRA_LENGTH, s).putExtra(AlarmClock.EXTRA_SKIP_UI, true)
        a.optString("label").takeIf { it.isNotBlank() }?.let { i.putExtra(AlarmClock.EXTRA_MESSAGE, it) }
        val txt = if (s >= 60) "${s / 60} min${if (s % 60 > 0) " ${s % 60} s" else ""}" else "$s s"
        return start(i, leaves = false, said = "Timer set for $txt.")
    }

    // ---- media
    private fun pkgFor(app: String): String? {
        val a = app.lowercase().trim()
        if (a.isBlank()) return null
        APPS.entries.firstOrNull { (k, _) -> a.contains(k) }?.let { return it.value }
        return launchable().firstOrNull { it.second.lowercase().contains(a) }?.first
    }

    private fun controllers(): List<MediaController> = runCatching {
        ctx.getSystemService(MediaSessionManager::class.java).getActiveSessions(ComponentName(ctx, OptimusNotifications::class.java))
    }.getOrDefault(emptyList())

    private fun media(action: String, app: String): Result {
        val pkg = pkgFor(app)
        val c = controllers().let { list -> if (pkg != null) list.firstOrNull { it.packageName == pkg } else list.firstOrNull() }
        val name = c?.packageName?.let { appLabel(it) } ?: "the player"
        if (c != null) {
            val t = c.transportControls
            when (action) { "play" -> t.play(); "pause" -> t.pause(); "next" -> t.skipToNext(); "previous" -> t.skipToPrevious(); "stop" -> t.stop() }
            if (action == "play") {
                // A stale session takes play() and does nothing: check, and ask the app itself to play if so.
                Thread.sleep(1500)
                if (c.playbackState?.state != android.media.session.PlaybackState.STATE_PLAYING) return playSomething(c.packageName, name)
            }
            return ok("Playing on $name.".takeIf { action == "play" } ?: "Sent $action to $name.", leaves = action == "play")
        }
        if (pkg != null && action == "play") return playSomething(pkg, appLabel(pkg) ?: app)
        // Plain "play" and no player around: his music app (Symfonium), not a play key nobody receives.
        if (c == null && pkg == null && action == "play") pkgFor("symfonium")?.takeIf { installed(it) }?.let { return playSomething(it, appLabel(it) ?: "Symfonium") }
        if (pkg != null && !OptimusNotifications.enabled(ctx)) return needs("Notification access (to control one app)")
        // No session list: send the media key to whatever plays now.
        val code = when (action) {
            "play" -> KeyEvent.KEYCODE_MEDIA_PLAY; "pause" -> KeyEvent.KEYCODE_MEDIA_PAUSE; "next" -> KeyEvent.KEYCODE_MEDIA_NEXT
            "previous" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS; else -> KeyEvent.KEYCODE_MEDIA_STOP
        }
        val am = ctx.getSystemService(AudioManager::class.java)
        val now = SystemClock.uptimeMillis()
        am.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, 0))
        am.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_UP, code, 0))
        return ok("Sent $action to the current player.", leaves = action == "play")
    }

    /** "Play something" in one app: a voice search with an empty query (Android: play anything, usually resume). */
    private fun playSomething(pkg: String, name: String): Result {
        val cold = controllers().none { it.packageName == pkg }
        val i = Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).setPackage(pkg).putExtra(SearchManager.QUERY, "")
        if (resolves(i)) return start(i, said = "Asked $name to play.").also { if (it.ok && cold) nudge(pkg, null) }
        val launch = ctx.packageManager.getLaunchIntentForPackage(pkg) ?: return fail("Can't open $name.")
        return start(launch, said = "Opened $name.").also { if (it.ok && cold) nudge(pkg, null) }
    }

    /**
     * A player opened from cold (Symfonium) often ignores the request it was opened with: it only opens. In the
     * background, wait for its player to appear (up to 12 s), give it a moment to start by itself, and if it still
     * isn't playing press play, or for a search send the search again (so it plays what was asked, not the old queue).
     * Without notification access the sessions are invisible: then press the play key once after a few seconds.
     */
    private fun nudge(pkg: String, again: Intent?) = Thread {
        runCatching {
            val playing = { c: MediaController? -> c?.playbackState?.state.let { it == android.media.session.PlaybackState.STATE_PLAYING || it == android.media.session.PlaybackState.STATE_BUFFERING } }
            if (!OptimusNotifications.enabled(ctx)) {
                Thread.sleep(4000)
                if (again != null) { again.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); ctx.startActivity(again); return@runCatching }
                val am = ctx.getSystemService(AudioManager::class.java)
                val now = SystemClock.uptimeMillis()
                am.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PLAY, 0))
                am.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_MEDIA_PLAY, 0))
                return@runCatching
            }
            val end = SystemClock.uptimeMillis() + 12_000
            var c: MediaController? = null
            while (c == null && SystemClock.uptimeMillis() < end) {
                c = controllers().firstOrNull { it.packageName == pkg }
                if (c == null) Thread.sleep(400)
            }
            if (c == null) return@runCatching
            Thread.sleep(2000)
            if (playing(c)) return@runCatching
            if (again != null) { again.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); ctx.startActivity(again) } else c.transportControls.play()
        }
    }.start()

    private fun playMedia(query: String, app: String): Result {
        val pkg = pkgFor(app.ifBlank { "symfonium" }) ?: return fail("No app called $app on the phone.")
        if (!installed(pkg)) return fail("${app.ifBlank { "Symfonium" }} is not installed.")
        val i = Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).setPackage(pkg)
            .putExtra(SearchManager.QUERY, query).putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
        val name = appLabel(pkg) ?: app
        if (resolves(i)) {
            val cold = controllers().none { it.packageName == pkg }
            return start(i, said = "Asked $name to play \"$query\".").also { if (it.ok && cold) nudge(pkg, Intent(i)) }
        }
        // The app takes no voice search (Audiobookshelf may not): open it, and resume what it had if asked plainly.
        val launch = ctx.packageManager.getLaunchIntentForPackage(pkg) ?: return fail("Can't open $name.")
        return start(launch, said = "$name doesn't accept a search from other apps, so it is open: pick \"$query\" there.")
    }

    // ---- fleet: state, handoff, do not disturb
    /** Battery, charging, network, volume, Do Not Disturb and what plays, as JSON for the server (device_status). */
    private fun deviceState(): Result {
        val o = JSONObject()
        val bm = ctx.getSystemService(android.os.BatteryManager::class.java)
        o.put("battery", bm.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY)).put("charging", bm.isCharging)
        // The headset's assistant gesture: which app Android sends VOICE_COMMAND to ("android" = it asks each time),
        // all apps that take it, whether Optimus is the digital assistant, and when the gesture last reached Optimus.
        runCatching {
            val vc = Intent(Intent.ACTION_VOICE_COMMAND)
            val pm = ctx.packageManager
            val a = JSONObject()
                .put("voice_command_default", pm.resolveActivity(vc, PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName ?: "none")
                .put("voice_command_apps", org.json.JSONArray(pm.queryIntentActivities(vc, PackageManager.MATCH_DEFAULT_ONLY).map { it.activityInfo.packageName }.distinct()))
                .put("assistant_role", ctx.getSystemService(android.app.role.RoleManager::class.java)?.isRoleHeld(android.app.role.RoleManager.ROLE_ASSISTANT) == true)
                .put("voice_command_at", ctx.getSharedPreferences("headset", Context.MODE_PRIVATE).getLong("voice_command_at", 0L))
            o.put("assistant", a)
        }
        runCatching {
            val am = ctx.getSystemService(AudioManager::class.java)
            val mode = when (am.mode) { AudioManager.MODE_NORMAL -> "normal"; AudioManager.MODE_IN_COMMUNICATION -> "communication"; AudioManager.MODE_IN_CALL -> "call"; AudioManager.MODE_RINGTONE -> "ringtone"; else -> am.mode.toString() }
            val comm = if (android.os.Build.VERSION.SDK_INT >= 31) am.communicationDevice?.let { "${it.type}:${it.productName}" } else null
            o.put("audio", JSONObject().put("mode", mode).put("comm_device", comm ?: "none")
                .put("sco_ours", ctx.getSharedPreferences("headset", Context.MODE_PRIVATE).getBoolean("sco_ours", false))
                .put("wake_call_source", WakeWord.musicMode).put("music_active", am.isMusicActive))
        }
        val cm = ctx.getSystemService(android.net.ConnectivityManager::class.java)
        val caps = runCatching { cm.getNetworkCapabilities(cm.activeNetwork) }.getOrNull()
        o.put("network", when {
            caps == null -> "offline"
            caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
            caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR) -> "mobile data"
            caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET) -> "Ethernet"
            else -> "online"
        })
        val am = ctx.getSystemService(AudioManager::class.java)
        val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        o.put("volume", am.getStreamVolume(AudioManager.STREAM_MUSIC) * 100 / max).put("muted", am.isStreamMute(AudioManager.STREAM_MUSIC))
        val nm = ctx.getSystemService(android.app.NotificationManager::class.java)
        o.put("dnd", nm.currentInterruptionFilter > android.app.NotificationManager.INTERRUPTION_FILTER_ALL)
        o.put("ringing", Ringer.ringing)
        val list = controllers()
        val c = list.firstOrNull { it.playbackState?.state == android.media.session.PlaybackState.STATE_PLAYING } ?: list.firstOrNull { it.metadata != null }
        val md = c?.metadata
        if (c != null && md != null) {
            val ps = c.playbackState
            val playing = ps?.state == android.media.session.PlaybackState.STATE_PLAYING
            var pos = ps?.position ?: 0L
            if (playing && ps != null && ps.lastPositionUpdateTime > 0) pos += ((SystemClock.elapsedRealtime() - ps.lastPositionUpdateTime) * ps.playbackSpeed).toLong()
            o.put("playing", JSONObject().put("app", appLabel(c.packageName) ?: c.packageName).put("pkg", c.packageName)
                .put("title", md.getString(android.media.MediaMetadata.METADATA_KEY_TITLE) ?: "")
                .put("artist", md.getString(android.media.MediaMetadata.METADATA_KEY_ARTIST) ?: md.getString(android.media.MediaMetadata.METADATA_KEY_ALBUM_ARTIST) ?: "")
                .put("state", if (playing) "playing" else "paused").put("position", pos.coerceAtLeast(0)))
        } else o.put("playing", if (OptimusNotifications.enabled(ctx)) JSONObject.NULL else JSONObject().put("unknown", "notification access is off"))
        return ok(o.toString())
    }

    /** Continues something moved from another device: search it in the same app (or the default music app) and seek. */
    private fun handoff(app: String, query: String, positionMs: Long): Result {
        if (query.isBlank()) return fail("Nothing to continue.")
        val pkg = (if (app.contains('.') && installed(app)) app else pkgFor(app))?.takeIf { installed(it) } ?: pkgFor("symfonium")
            ?: return fail("No music app here to continue in.")
        val i = Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).setPackage(pkg)
            .putExtra(SearchManager.QUERY, query).putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
        if (!resolves(i)) return fail("${appLabel(pkg) ?: pkg} can't be asked to play something.")
        val r = start(Intent(i), said = "Continuing \"$query\" in ${appLabel(pkg) ?: pkg}.")
        if (r.ok) Thread {
            runCatching {
                // Wait until it plays (re-sending the search once if a cold start ignored it), then jump to the point.
                val end = SystemClock.uptimeMillis() + 20_000
                var resent = false
                while (SystemClock.uptimeMillis() < end) {
                    val c = controllers().firstOrNull { it.packageName == pkg }
                    if (c?.playbackState?.state == android.media.session.PlaybackState.STATE_PLAYING) {
                        if (positionMs > 3000) c.transportControls.seekTo(positionMs)
                        return@runCatching
                    }
                    if (!resent && c != null && SystemClock.uptimeMillis() > end - 14_000) { resent = true; ctx.startActivity(Intent(i).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                    Thread.sleep(500)
                }
            }
        }.start()
        return r
    }

    /** Do Not Disturb on (priority only) or off, through the notification listener or Do Not Disturb access. */
    private fun dnd(on: Boolean): Result {
        val filter = if (on) android.app.NotificationManager.INTERRUPTION_FILTER_PRIORITY else android.app.NotificationManager.INTERRUPTION_FILTER_ALL
        val nm = ctx.getSystemService(android.app.NotificationManager::class.java)
        when {
            nm.isNotificationPolicyAccessGranted -> nm.setInterruptionFilter(filter)
            OptimusNotifications.instance != null -> OptimusNotifications.instance!!.requestInterruptionFilter(filter)
            else -> return needs("Do Not Disturb access")
        }
        return ok(if (on) "Do Not Disturb is on." else "Do Not Disturb is off.")
    }

    // ---- volume (media stream: music, video and Optimus's voice)
    private fun volume(level: String): Result {
        val am = ctx.getSystemService(AudioManager::class.java)
        val s = AudioManager.STREAM_MUSIC
        val max = am.getStreamMaxVolume(s)
        val step = (max / 8).coerceAtLeast(1) // about 12% a step
        val cur = am.getStreamVolume(s)
        val l = level.trim().lowercase().removeSuffix("%").removeSuffix(" percent").trim()
        when {
            l == "up" || l == "louder" -> am.setStreamVolume(s, (cur + step).coerceAtMost(max), 0)
            l == "down" || l == "quieter" -> am.setStreamVolume(s, (cur - step).coerceAtLeast(0), 0)
            l == "mute" -> am.adjustStreamVolume(s, AudioManager.ADJUST_MUTE, 0)
            l == "unmute" -> am.adjustStreamVolume(s, AudioManager.ADJUST_UNMUTE, 0)
            l == "max" || l == "full" -> am.setStreamVolume(s, max, 0)
            l.toIntOrNull() != null -> am.setStreamVolume(s, Math.round(l.toInt().coerceIn(0, 100) * max / 100f), 0)
            else -> return fail("Volume level \"$level\" not understood: up, down, mute, unmute, max or 0-100.")
        }
        if (am.isStreamMute(s)) return ok("Muted.")
        return ok("Volume ${am.getStreamVolume(s) * 100 / max}%.")
    }

    // ---- browser, apps, settings, screen
    private fun openUrl(url: String, app: String): Result {
        val u = if (Regex("^[a-z]+://").containsMatchIn(url)) url else "https://$url"
        val i = Intent(Intent.ACTION_VIEW, Uri.parse(u))
        if (app.equals("youtube", true) && installed(YOUTUBE)) i.setPackage(YOUTUBE)
        return start(i, said = "Opened $u.")
    }

    private fun launchable(): List<Pair<String, String>> {
        val pm = ctx.packageManager
        return pm.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
            .map { it.activityInfo.packageName to it.loadLabel(pm).toString() }.distinctBy { it.first }
    }

    private fun appLabel(pkg: String) = runCatching {
        ctx.packageManager.getApplicationLabel(ctx.packageManager.getApplicationInfo(pkg, 0)).toString()
    }.getOrNull()

    /** Best launcher app for a spoken name: exact, then starts with, then contains, then shared words. */
    fun matchApp(name: String): Pair<String, String>? {
        val q = name.lowercase().replace(Regex("\\b(the|app|application|my)\\b"), "").trim()
        val apps = launchable()
        val l = { p: Pair<String, String> -> p.second.lowercase() }
        return apps.firstOrNull { l(it) == q } ?: apps.firstOrNull { l(it).startsWith(q) } ?: apps.firstOrNull { l(it).contains(q) }
            ?: apps.maxByOrNull { p -> q.split(" ").count { it.length > 2 && l(p).contains(it) } }?.takeIf { p -> q.split(" ").any { it.length > 2 && l(p).contains(it) } }
    }

    private fun openApp(name: String): Result {
        val n = name.lowercase()
        when {
            n.contains("selfie") || n.contains("front camera") -> return start(Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA)
                .putExtra("android.intent.extras.CAMERA_FACING", 1).putExtra("android.intent.extras.LENS_FACING_FRONT", 1)
                .putExtra("android.intent.extra.USE_FRONT_CAMERA", true), said = "Camera open, front lens.")
            n.contains("video") && n.contains("camera") || n == "video" -> return start(Intent(MediaStore.INTENT_ACTION_VIDEO_CAMERA), said = "Video camera open.")
            n.contains("camera") -> return start(Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA), said = "Camera open.")
            n.contains("recorder") || n.contains("record") -> {
                matchApp("recorder")?.let { return start(ctx.packageManager.getLaunchIntentForPackage(it.first)!!, said = "${it.second} open.") }
                val i = Intent(MediaStore.Audio.Media.RECORD_SOUND_ACTION)
                if (resolves(i)) return start(i, said = "Recorder open.")
                return fail("No voice recorder app on the phone.")
            }
        }
        val app = matchApp(name) ?: return fail("No app called \"$name\" on the phone.")
        val i = ctx.packageManager.getLaunchIntentForPackage(app.first) ?: return fail("${app.second} can't be opened.")
        return start(i, said = "${app.second} open.")
    }

    private fun openSettings(page: String): Result {
        val p = page.lowercase().trim()
        if (p.startsWith("app:") || p.startsWith("app ")) {
            val app = matchApp(p.substringAfter(':').substringAfter("app ").trim()) ?: return fail("No app called ${p.substring(4)}.")
            return start(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${app.first}")), false, "Settings for ${app.second} open.")
        }
        val action = SETTINGS.entries.firstOrNull { (k, _) -> p.contains(k) }?.value ?: Settings.ACTION_SETTINGS
        val i = Intent(action)
        if (!resolves(i)) return start(Intent(Settings.ACTION_SETTINGS), false, "That page isn't on this phone; Settings open.")
        return start(i, false, "Settings open${if (action == Settings.ACTION_SETTINGS) "" else ": $p"}.")
    }

    private fun screen(action: String): Result {
        if (action == "wake" || action == "on") {
            // Lights the screen (the lock screen shows; it does not unlock). The screen then times out as usual.
            val pm = ctx.getSystemService(android.os.PowerManager::class.java)
            @Suppress("DEPRECATION")
            pm.newWakeLock(android.os.PowerManager.SCREEN_BRIGHT_WAKE_LOCK or android.os.PowerManager.ACQUIRE_CAUSES_WAKEUP, "optimus:wake").acquire(3000)
            return ok("Screen on.")
        }
        val svc = OptimusAccessibility.instance
            ?: return needs("Screen control: turn on The System in Settings > Accessibility on this device")
        val g = when (action) {
            "home" -> AccessibilityService.GLOBAL_ACTION_HOME
            "back" -> AccessibilityService.GLOBAL_ACTION_BACK
            "recents" -> AccessibilityService.GLOBAL_ACTION_RECENTS
            "notifications" -> AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS
            "lock", "off" -> if (Build.VERSION.SDK_INT >= 28) AccessibilityService.GLOBAL_ACTION_LOCK_SCREEN else return fail("Locking needs Android 9.")
            else -> return fail("Unknown screen action $action.")
        }
        return if (svc.performGlobalAction(g)) ok(if (action == "home") "Went home; the app is closed off screen." else "Done: $action.")
        else fail("Android didn't do $action.")
    }

    // ---- messages
    private fun readMessages(from: String, app: String, limit: Int): Result {
        val rows = mutableListOf<Triple<Long, String, String>>() // time, who (app), text
        val listen = OptimusNotifications.enabled(ctx)
        for (m in OptimusNotifications.messages()) {
            if (from.isNotBlank() && !m.sender.contains(from, true)) continue
            if (app.isNotBlank() && !m.app.contains(app, true)) continue
            rows += Triple(m.time, "${m.sender} (${m.app})", m.text)
        }
        if (has(Manifest.permission.READ_SMS) && (app.isBlank() || app.contains("sms", true) || app.contains("text", true) || app.contains("message", true))) {
            ctx.contentResolver.query(Telephony.Sms.Inbox.CONTENT_URI, arrayOf(Telephony.Sms.ADDRESS, Telephony.Sms.BODY, Telephony.Sms.DATE),
                null, null, "${Telephony.Sms.DATE} DESC LIMIT 30")?.use { c ->
                while (c.moveToNext()) {
                    val who = contactName(c.getString(0)) ?: c.getString(0)
                    if (from.isNotBlank() && !who.contains(from, true)) continue
                    if (rows.none { it.third == c.getString(1) }) rows += Triple(c.getLong(2), "$who (SMS)", c.getString(1))
                }
            }
        }
        if (!listen && !has(Manifest.permission.READ_SMS)) return needs("Notification access")
        if (rows.isEmpty()) return ok("No messages${if (from.isNotBlank()) " from $from" else ""}${if (!listen) " (notification access is off, so only SMS)" else ""}.")
        val now = System.currentTimeMillis()
        val text = rows.sortedByDescending { it.first }.take(limit.coerceIn(1, 20)).joinToString("\n") { (t, who, body) ->
            val ago = (now - t) / 60000
            val when_ = if (ago < 60) "${ago} min ago" else if (ago < 1440) "${ago / 60} h ago" else "${ago / 1440} d ago"
            "$who, $when_: ${body.take(300)}"
        }
        return ok(text)
    }

    private fun reply(to: String, text: String, confirmed: Boolean): Result {
        if (!OptimusNotifications.enabled(ctx)) return needs("Notification access")
        val m = OptimusNotifications.messages().filter { it.sender.contains(to, true) && it.reply != null }.maxByOrNull { it.time }
            ?: return fail("No message from $to that can be answered from here (only chats still in the notifications can).")
        val key = "reply:${m.sender.lowercase()}"
        if (!confirmed || !Confirm.ok(key)) {
            Confirm.arm(key)
            return ok("NOT SENT YET. Ask Saketh: reply to ${m.sender} on ${m.app}: \"$text\"? Call again with confirmed true only after he says yes.")
        }
        val action = m.reply!!
        val ri = action.remoteInputs?.firstOrNull { it.allowFreeFormInput } ?: return fail("That chat doesn't take replies from notifications.")
        val intent = Intent()
        RemoteInput.addResultsToIntent(arrayOf(ri), intent, Bundle().apply { putCharSequence(ri.resultKey, text) })
        action.actionIntent.send(ctx, 0, intent)
        Confirm.clear(key)
        return ok("Replied to ${m.sender} on ${m.app}.")
    }

    // ---- calls
    private fun contactName(number: String): String? {
        if (!has(Manifest.permission.READ_CONTACTS)) return null
        val uri = Uri.withAppendedPath(ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode(number))
        return runCatching { ctx.contentResolver.query(uri, arrayOf(ContactsContract.PhoneLookup.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null } }.getOrNull()
    }

    private fun call(who: String, confirmed: Boolean): Result {
        val digits = who.filter { it.isDigit() || it == '+' }
        var name = who
        val number: String
        var kind = ""
        if (digits.count { it.isDigit() } >= 3 && who.none { it.isLetter() }) number = digits
        else {
            if (!has(Manifest.permission.READ_CONTACTS)) return needs("Contacts permission")
            val uri = Uri.withAppendedPath(ContactsContract.CommonDataKinds.Phone.CONTENT_FILTER_URI, Uri.encode(who))
            val hits = mutableListOf<Triple<String, String, Int>>()
            ctx.contentResolver.query(uri, arrayOf(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, ContactsContract.CommonDataKinds.Phone.NUMBER,
                ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.IS_SUPER_PRIMARY), null, null, null)?.use { c ->
                while (c.moveToNext()) hits += Triple(c.getString(0), c.getString(1), c.getInt(2) + if (c.getInt(3) == 1) 100 else 0)
            }
            if (hits.isEmpty()) return fail("No contact called $who.")
            val names = hits.map { it.first }.distinct()
            if (names.size > 1 && names.none { it.equals(who, true) }) return ok("More than one contact matches $who: ${names.take(4).joinToString(", ")}. Ask which one.")
            val best = hits.filter { names.size == 1 || it.first.equals(who, true) }
                .maxBy { if (it.third >= 100) 1000 else if (it.third == ContactsContract.CommonDataKinds.Phone.TYPE_MOBILE) 10 else 0 }
            name = best.first; number = best.second
            kind = ContactsContract.CommonDataKinds.Phone.getTypeLabel(ctx.resources, best.third % 100, "").toString().lowercase()
        }
        val key = "call:${number.filter { it.isDigit() }}"
        if (!confirmed || !Confirm.ok(key)) {
            Confirm.arm(key)
            return ok("NOT CALLING YET. Ask Saketh: call $name${if (kind.isNotBlank()) ", $kind" else ""} ($number)? Call again with confirmed true only after he says yes.")
        }
        if (!has(Manifest.permission.CALL_PHONE)) return needs("Phone call permission")
        Confirm.clear(key)
        return start(Intent(Intent.ACTION_CALL, Uri.parse("tel:${Uri.encode(number)}")), said = "Calling $name.")
    }

    // ---- notes
    private fun note(text: String, title: String): Result {
        val pkg = notesApp(ctx, prefs.notesApp) ?: return fail("No notes app found. Pick one in The System: Settings > Optimus phone access.")
        val name = appLabel(pkg) ?: "Notes"
        // Google's "create note" action (Keep and others): extras are actions.extra.NAME (title) and .TEXT (body).
        val create = Intent("com.google.android.gms.actions.CREATE_NOTE").setPackage(pkg)
            .putExtra("com.google.android.gms.actions.extra.TEXT", text).putExtra(Intent.EXTRA_TEXT, text)
            .apply { if (title.isNotBlank()) putExtra("com.google.android.gms.actions.extra.NAME", title) }
        if (resolves(create)) return start(create, said = "Note made in $name.")
        val send = Intent(Intent.ACTION_SEND).setType("text/plain").setPackage(pkg).putExtra(Intent.EXTRA_TEXT, text)
            .apply { if (title.isNotBlank()) { putExtra(Intent.EXTRA_SUBJECT, title); putExtra(Intent.EXTRA_TITLE, title) } }
        if (resolves(send)) return start(send, said = "Note opened in $name; it may need a tap on save.")
        return fail("$name doesn't accept notes from other apps.")
    }

    // ---- files
    private fun findFile(query: String, kind: String): Result {
        val all = Build.VERSION.SDK_INT >= 30 && Environment.isExternalStorageManager()
        val media = if (Build.VERSION.SDK_INT >= 33) has(Manifest.permission.READ_MEDIA_IMAGES) else has(Manifest.permission.READ_EXTERNAL_STORAGE)
        if (!all && !media) return needs("All files access")
        val uri = MediaStore.Files.getContentUri("external")
        val words = query.trim().split(Regex("\\s+")).filter { it.isNotBlank() }
        val sel = StringBuilder(words.joinToString(" AND ") { "${MediaStore.Files.FileColumns.DISPLAY_NAME} LIKE ?" })
        val args = words.map { "%$it%" }.toMutableList()
        val type = mapOf("image" to MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE, "audio" to MediaStore.Files.FileColumns.MEDIA_TYPE_AUDIO,
            "video" to MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO)[kind]
        if (type != null) { sel.append(" AND ${MediaStore.Files.FileColumns.MEDIA_TYPE}=?"); args += type.toString() }
        if (kind == "document") sel.append(" AND ${MediaStore.Files.FileColumns.MEDIA_TYPE}=${MediaStore.Files.FileColumns.MEDIA_TYPE_NONE}")
        val out = JSONArray()
        ctx.contentResolver.query(uri, arrayOf(MediaStore.Files.FileColumns._ID, MediaStore.Files.FileColumns.DISPLAY_NAME,
            MediaStore.Files.FileColumns.RELATIVE_PATH, MediaStore.Files.FileColumns.SIZE, MediaStore.Files.FileColumns.DATE_MODIFIED),
            sel.toString(), args.toTypedArray(), "${MediaStore.Files.FileColumns.DATE_MODIFIED} DESC")?.use { c ->
            while (c.moveToNext() && out.length() < 6) {
                out.put(JSONObject().put("id", c.getLong(0).toString()).put("name", c.getString(1)).put("folder", c.getString(2) ?: "")
                    .put("kb", c.getLong(3) / 1024).put("modified", LocalDate.ofEpochDay(c.getLong(4) / 86400).toString()))
            }
        }
        if (out.length() == 0) return ok("No file on the phone matches \"$query\"${if (!all) " (only photos, music and videos are visible: all files access is off)" else ""}.")
        return ok(out.toString())
    }

    private fun openFile(id: String): Result {
        val uri = ContentUris.withAppendedId(MediaStore.Files.getContentUri("external"), id.toLong())
        val mime = ctx.contentResolver.getType(uri) ?: "*/*"
        val i = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        return start(Intent.createChooser(i, "Open with").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), said = "File open.")
    }

    // ---- calendar (Google and Outlook through the phone's calendar; Notion is on the server)
    private fun calendars(which: String): List<Pair<Long, String>> {
        val out = mutableListOf<Pair<Long, String>>()
        ctx.contentResolver.query(CalendarContract.Calendars.CONTENT_URI, arrayOf(CalendarContract.Calendars._ID, CalendarContract.Calendars.ACCOUNT_TYPE,
            CalendarContract.Calendars.ACCOUNT_NAME, CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, CalendarContract.Calendars.VISIBLE), null, null, null)?.use { c ->
            while (c.moveToNext()) {
                if (c.getInt(4) == 0) continue
                if (providerOf(c.getString(1) ?: "", c.getString(2) ?: "") == which) out += c.getLong(0) to (c.getString(3) ?: "")
            }
        }
        return out
    }

    private fun calendarEvents(from: String, to: String, which: String): Result {
        if (!has(Manifest.permission.READ_CALENDAR)) return needs("Calendar permission")
        val cals = calendars(which)
        if (cals.isEmpty()) return fail("No ${which.replaceFirstChar { it.uppercase() }} calendar on the phone. ${if (which == "outlook") "In the Outlook app, turn on Settings > your account > Sync calendars." else "Add the account in Android Settings > Accounts."}")
        val zone = ZoneId.systemDefault()
        val start = LocalDate.parse(from).atStartOfDay(zone).toInstant().toEpochMilli()
        val end = LocalDate.parse(to.ifBlank { from }).plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
        val uri = CalendarContract.Instances.CONTENT_URI.buildUpon().also { ContentUris.appendId(it, start); ContentUris.appendId(it, end) }.build()
        val ids = cals.map { it.first }.toSet()
        val fmt = DateTimeFormatter.ofPattern("EEE MMM d HH:mm")
        val rows = mutableListOf<String>()
        ctx.contentResolver.query(uri, arrayOf(CalendarContract.Instances.TITLE, CalendarContract.Instances.BEGIN, CalendarContract.Instances.END,
            CalendarContract.Instances.ALL_DAY, CalendarContract.Instances.CALENDAR_ID), null, null, "${CalendarContract.Instances.BEGIN} ASC")?.use { c ->
            while (c.moveToNext() && rows.size < 25) {
                if (c.getLong(4) !in ids) continue
                val b = java.time.Instant.ofEpochMilli(c.getLong(1)).atZone(if (c.getInt(3) == 1) ZoneOffset.UTC else zone)
                val e = java.time.Instant.ofEpochMilli(c.getLong(2)).atZone(zone)
                rows += if (c.getInt(3) == 1) "${b.toLocalDate()} all day: ${c.getString(0)}" else "${b.format(fmt)} to ${e.toLocalTime()}: ${c.getString(0)}"
            }
        }
        return ok(if (rows.isEmpty()) "Nothing on the $which calendar from $from to ${to.ifBlank { from }}." else rows.joinToString("\n"))
    }

    private fun calendarAdd(a: JSONObject): Result {
        val which = a.optString("calendar", "google")
        if (!has(Manifest.permission.WRITE_CALENDAR)) return needs("Calendar permission")
        val cal = primaryCalendar(which) ?: return fail("No $which calendar on the phone that can take new events.")
        val zone = ZoneId.systemDefault()
        val s = a.optString("start"); val e = a.optString("end")
        val v = ContentValues().apply {
            put(CalendarContract.Events.CALENDAR_ID, cal.first)
            put(CalendarContract.Events.TITLE, a.optString("title"))
            if (s.length <= 10) {
                val d = LocalDate.parse(s)
                put(CalendarContract.Events.ALL_DAY, 1)
                put(CalendarContract.Events.EVENT_TIMEZONE, "UTC")
                put(CalendarContract.Events.DTSTART, d.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli())
                put(CalendarContract.Events.DTEND, (if (e.length == 10) LocalDate.parse(e) else d).plusDays(1).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli())
            } else {
                val b = LocalDateTime.parse(s.take(16)).atZone(zone)
                val f = if (e.length > 10) LocalDateTime.parse(e.take(16)).atZone(zone) else b.plusHours(1)
                put(CalendarContract.Events.EVENT_TIMEZONE, zone.id)
                put(CalendarContract.Events.DTSTART, b.toInstant().toEpochMilli())
                put(CalendarContract.Events.DTEND, f.toInstant().toEpochMilli())
            }
        }
        ctx.contentResolver.insert(CalendarContract.Events.CONTENT_URI, v) ?: return fail("The calendar refused the event.")
        return ok("Added \"${a.optString("title")}\" to ${cal.second} ($which).")
    }

    private fun primaryCalendar(which: String): Pair<Long, String>? {
        var best: Triple<Long, String, Int>? = null
        ctx.contentResolver.query(CalendarContract.Calendars.CONTENT_URI, arrayOf(CalendarContract.Calendars._ID, CalendarContract.Calendars.ACCOUNT_TYPE,
            CalendarContract.Calendars.ACCOUNT_NAME, CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL,
            CalendarContract.Calendars.OWNER_ACCOUNT, CalendarContract.Calendars.IS_PRIMARY), null, null, null)?.use { c ->
            while (c.moveToNext()) {
                if (providerOf(c.getString(1) ?: "", c.getString(2) ?: "") != which) continue
                if (c.getInt(4) < CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR) continue
                val score = (if (c.getInt(6) == 1) 10 else 0) + (if (c.getString(2) == c.getString(5)) 5 else 0)
                if (best == null || score > best!!.third) best = Triple(c.getLong(0), c.getString(3) ?: c.getString(2), score)
            }
        }
        return best?.let { it.first to it.second }
    }

    companion object {
        const val YOUTUBE = "com.google.android.youtube"

        /** Spoken app names -> packages, for media and play requests. */
        val APPS = linkedMapOf(
            "symfonium" to "app.symfonik.music.player",
            "audiobookshelf" to "com.audiobookshelf.app",
            "audiobook" to "com.audiobookshelf.app",
            "youtube music" to "com.google.android.apps.youtube.music",
            "yt music" to "com.google.android.apps.youtube.music",
            "youtube" to YOUTUBE,
            "spotify" to "com.spotify.music",
        )

        val SETTINGS = linkedMapOf(
            "hotspot" to "android.settings.TETHER_SETTINGS",
            "wifi" to Settings.ACTION_WIFI_SETTINGS, "wi-fi" to Settings.ACTION_WIFI_SETTINGS, "internet" to Settings.ACTION_WIRELESS_SETTINGS,
            "bluetooth" to Settings.ACTION_BLUETOOTH_SETTINGS,
            "battery" to Intent.ACTION_POWER_USAGE_SUMMARY,
            "display" to Settings.ACTION_DISPLAY_SETTINGS, "brightness" to Settings.ACTION_DISPLAY_SETTINGS,
            "volume" to Settings.ACTION_SOUND_SETTINGS, "sound" to Settings.ACTION_SOUND_SETTINGS,
            "notification" to "android.settings.NOTIFICATION_SETTINGS",
            "location" to Settings.ACTION_LOCATION_SOURCE_SETTINGS,
            "storage" to Settings.ACTION_INTERNAL_STORAGE_SETTINGS,
            "data" to Settings.ACTION_DATA_USAGE_SETTINGS, "mobile" to Settings.ACTION_DATA_ROAMING_SETTINGS,
            "airplane" to Settings.ACTION_AIRPLANE_MODE_SETTINGS,
            "nfc" to Settings.ACTION_NFC_SETTINGS,
            "accessibility" to Settings.ACTION_ACCESSIBILITY_SETTINGS,
            "date" to Settings.ACTION_DATE_SETTINGS, "time" to Settings.ACTION_DATE_SETTINGS,
            "developer" to Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS,
            "security" to Settings.ACTION_SECURITY_SETTINGS, "privacy" to Settings.ACTION_PRIVACY_SETTINGS,
            "apps" to Settings.ACTION_APPLICATION_SETTINGS,
            "language" to Settings.ACTION_LOCALE_SETTINGS, "keyboard" to Settings.ACTION_INPUT_METHOD_SETTINGS,
            "account" to Settings.ACTION_SYNC_SETTINGS,
        )

        /** google / outlook / other, from a calendar's account. Outlook's app syncs as a Microsoft account. */
        fun providerOf(type: String, name: String): String {
            val t = type.lowercase(); val n = name.lowercase()
            return when {
                t == "com.google" -> "google"
                listOf("outlook", "microsoft", "exchange", "office").any { t.contains(it) } ||
                    listOf("@outlook.", "@hotmail.", "@live.", "@msn.").any { n.contains(it) } -> "outlook"
                else -> "other"
            }
        }

        /** Notes apps on the phone (package, label), known ones first. */
        fun notesApps(ctx: Context): List<Pair<String, String>> {
            val pm = ctx.packageManager
            val all = pm.queryIntentActivities(Intent(Intent.ACTION_SEND).setType("text/plain"), 0)
                .map { it.activityInfo.packageName to it.loadLabel(pm).toString() }.distinctBy { it.first }
            val known = listOf("com.google.android.keep", "com.samsung.android.app.notes", "com.microsoft.office.onenote", "md.obsidian", "com.evernote", "com.oneplus.note", "com.miui.notes", "notion.id")
            return all.filter { (p, l) -> p in known || Regex("note|keep|memo", RegexOption.IGNORE_CASE).containsMatchIn(l) }
                .sortedBy { (p, _) -> known.indexOf(p).let { if (it < 0) 99 else it } }
        }

        fun notesApp(ctx: Context, chosen: String): String? =
            chosen.takeIf { it.isNotBlank() && runCatching { ctx.packageManager.getPackageInfo(it, 0) }.isSuccess } ?: notesApps(ctx).firstOrNull()?.first

        /** Tool names this app version can do, sent with each turn so the server only offers these. */
        val TOOLS = listOf("set_alarm", "set_timer", "media_control", "play_media", "play_youtube", "open_url", "open_app", "open_settings",
            "screen_action", "set_volume", "device_state", "ring", "speak", "play_handoff", "do_not_disturb", "read_messages", "reply_message", "call_contact", "take_note", "find_file", "open_file", "calendar_events", "calendar_add")
    }
}

/** Spoken-yes gate for calls and replies: armed in one turn, accepted only in a later one, within 3 minutes. */
object Confirm {
    private val armed = mutableMapOf<String, Pair<Int, Long>>()
    fun arm(key: String) { armed[key] = OptimusLive.turns to System.currentTimeMillis() }
    fun ok(key: String): Boolean {
        val (turn, at) = armed[key] ?: return false
        return OptimusLive.turns > turn && System.currentTimeMillis() - at < 180_000
    }
    fun clear(key: String) { armed.remove(key) }
}
