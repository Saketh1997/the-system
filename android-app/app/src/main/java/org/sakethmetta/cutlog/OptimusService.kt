package org.sakethmetta.cutlog

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.time.LocalDate

/** What Optimus is doing, for the app's screens. Set on the main thread by OptimusService. */
object OptimusLive {
    /** "off", "wake" (waiting for "Optimus"), "listening", "thinking" or "speaking". */
    var state by mutableStateOf("off")
    /** What the recognizer hears right now. */
    var heard by mutableStateOf("")
    /** The last full sentence heard, and Optimus's last reply (for the popup). */
    var lastHeard = ""
    var reply = ""
    /** Counts finished turns, so the app reloads messages and shows the XP popup. */
    var turns by mutableIntStateOf(0)
    var lastDing: JSONObject? = null
    var error by mutableStateOf<String?>(null)
    /** Why the wake word is paused (battery rules), or null while it listens. */
    var paused by mutableStateOf<String?>(null)
    val inConversation get() = state == "listening" || state == "thinking" || state == "speaking"
}

/**
 * Optimus, hands free, as a foreground service (type microphone), so it keeps working with the screen off or the
 * app closed:
 *   wake word on: the keyword spotter listens for "Optimus" -> a short chime -> conversation
 *   conversation: listen (Voice, turn mode) -> /api/optimus (voice reply) -> speak -> listen again,
 *                 until a long pause or "stop" / "that's all" / "goodbye" -> back to the wake word (or stop).
 * The app's talk button starts a conversation the same way (ACTION_TALK).
 */
class OptimusService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val repo by lazy { Repo.get(this) }
    private val prefs get() = repo.prefs
    private val wake by lazy { WakeWord(this) { onWake() } }
    private val headset by lazy { Headset(this) }
    private val voice by lazy {
        Voice(this, { prefs.lang }, onText = { OptimusLive.heard = it; popup.update() }, onDone = ::onTurn, onListening = {})
    }
    private val popup by lazy {
        OptimusPopup(this, onInterrupt = { if (OptimusLive.state == "speaking") { current?.stop(); listen() } }, onEnd = { endConversation() })
    }
    private val actions by lazy { PhoneActions(this) }
    private val speaker by lazy { Speaker(this) { prefs.lang } }
    // The phone's voice for the lesson language (ja-JP, ko-KR, fr-FR, es-ES), used for those parts of a lesson reply.
    private var lessonVoiceLang = "en-US"
    private val lessonSpeaker by lazy { Speaker(this) { lessonVoiceLang } }
    private var natural: NaturalSpeaker? = null
    private var current: Talker? = null
    private var lock: PowerManager.WakeLock? = null
    private var wakeHeadset = false

    private fun talker(): Talker =
        if (prefs.naturalVoice && VoiceModel.installed(this))
            natural ?: NaturalSpeaker(this, { prefs.voiceId }, { prefs.voiceSpeed }).also { natural = it }
        else speaker

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            OptimusLive.error = "Allow the microphone to talk to Optimus"; stopSelf(); return START_NOT_STICKY
        }
        if (!foreground()) { stopSelf(); return START_NOT_STICKY }
        when (intent?.action) {
            ACTION_TALK -> if (!OptimusLive.inConversation) beginConversation(chime = false)
            ACTION_END -> endConversation()
            ACTION_INTERRUPT -> if (OptimusLive.state == "speaking") { current?.stop(); listen() }
            ACTION_WAKE_OFF -> { prefs.wakeWord = false; if (!OptimusLive.inConversation) shutdown() }
            ACTION_WAKE_RESTART -> if (!OptimusLive.inConversation) { stopWake(); idle() }
            else -> if (!OptimusLive.inConversation) idle() // ACTION_WAKE_ON, or a restart by the system
        }
        return START_STICKY
    }

    /** Between conversations: listen for the wake word, pause it (battery rules), or stop when it is off. */
    private fun idle() {
        if (!prefs.wakeWord) { shutdown(); return }
        val why = pauseReason()
        if (why != null) { pauseWake(why); return }
        OptimusLive.paused = null
        startWake()
    }

    // ---- battery: pause the wake word at night, on low battery or Battery Saver, or when not charging ---------
    private fun pauseReason(): String? {
        val p = prefs
        if (p.wakeNight) {
            val h = java.time.LocalTime.now().hour
            val (a, b) = p.wakeNightFrom to p.wakeNightTo
            if (if (a <= b) h in a until b else h >= a || h < b) return "night hours until ${"%d:00".format(b)}"
        }
        val bm = getSystemService(android.os.BatteryManager::class.java)
        val charging = bm.isCharging
        if (p.wakeOnlyCharging && !charging) return "not charging"
        if (p.wakeLowBattery && !charging) {
            if (getSystemService(PowerManager::class.java).isPowerSaveMode) return "Battery Saver is on"
            if (bm.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY) in 0..19) return "battery under 20%"
        }
        return null
    }

    private fun pauseWake(why: String) {
        stopWake()
        lock?.let { if (it.isHeld) it.release() }; lock = null
        OptimusLive.state = "wake"
        OptimusLive.paused = why
        notifyState()
        // Re-check at the next full hour (night hours end); power changes re-check at once (receiver below).
        val next = java.time.ZonedDateTime.now().plusHours(1).withMinute(0).withSecond(5).toInstant().toEpochMilli()
        runCatching {
            getSystemService(android.app.AlarmManager::class.java).set(android.app.AlarmManager.RTC_WAKEUP, next, "optimus-recheck", recheck, main)
        }
    }

    private val recheck = android.app.AlarmManager.OnAlarmListener { if (!OptimusLive.inConversation) idle() }

    private val power = object : android.content.BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) { if (!OptimusLive.inConversation && prefs.wakeWord) idle() }
    }

    override fun onCreate() {
        super.onCreate()
        androidx.core.content.ContextCompat.registerReceiver(this, power, android.content.IntentFilter().apply {
            addAction(Intent.ACTION_POWER_CONNECTED); addAction(Intent.ACTION_POWER_DISCONNECTED)
            addAction(Intent.ACTION_BATTERY_LOW); addAction(Intent.ACTION_BATTERY_OKAY)
            addAction(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED); addAction(Intent.ACTION_SCREEN_ON)
        }, androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED) // system broadcasts still arrive
    }

    private fun startWake() {
        if (wake.listening) { OptimusLive.state = "wake"; notifyState(); return }
        if (prefs.headsetMic && prefs.headsetWake && headset.device() != null) {
            wakeHeadset = true
            headset.begin { wake.start(prefs.wakeLevel) }
        } else wake.start(prefs.wakeLevel)
        OptimusLive.state = "wake"
        if (lock == null) lock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "system:optimus-wake").apply { setReferenceCounted(false); acquire() }
        notifyState()
    }

    private fun stopWake() {
        wake.stop()
        if (wakeHeadset) { wakeHeadset = false; headset.end() }
    }

    private fun onWake() {
        if (OptimusLive.inConversation) return
        beginConversation(chime = true)
    }

    // ---- music: turned down to MUSIC_LOW while Optimus listens and thinks, ducked under his voice while he talks,
    // and put back where it was when the conversation ends (it no longer pauses).
    private var focus: android.media.AudioFocusRequest? = null
    private var savedVolume = -1   // the music volume before we turned it down, or -1
    private var loweredTo = -1     // what we set it to, so a change he makes himself is left alone

    /** Listening/thinking: music keeps playing, just quietly, so the mic can still hear him. */
    private fun quietAudio() {
        dropFocus()
        val am = getSystemService(AudioManager::class.java)
        val now = am.getStreamVolume(AudioManager.STREAM_MUSIC)
        if (savedVolume < 0) savedVolume = now
        val low = minOf(savedVolume, MUSIC_LOW)
        if (now > low) runCatching { am.setStreamVolume(AudioManager.STREAM_MUSIC, low, 0) }
        // What we asked for, not a read-back: right after a change (Bluetooth above all) the system can still report
        // the old step, and a wrong value here made restoreVolume() skip, so replies were spoken at the music level.
        loweredTo = minOf(now, low)
    }

    /** Speaking: his voice shares the media volume, so the volume goes back up and the music is ducked under it. */
    private fun duckAudio() {
        if (focus == null) {
            val am = getSystemService(AudioManager::class.java)
            val req = android.media.AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(android.media.AudioAttributes.Builder().setUsage(android.media.AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setOnAudioFocusChangeListener { }
                .build()
            if (am.requestAudioFocus(req) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) focus = req
        }
        restoreVolume()
    }

    private fun restoreVolume() {
        if (savedVolume < 0) return
        val am = getSystemService(AudioManager::class.java)
        val now = am.getStreamVolume(AudioManager.STREAM_MUSIC)
        // Put it back unless he clearly moved it himself meanwhile. One step of slack: a Bluetooth headset can
        // report the lowered volume back one step off, and an exact match then left his voice at the music level.
        if (volumeOurs(now, loweredTo, savedVolume)) runCatching { am.setStreamVolume(AudioManager.STREAM_MUSIC, savedVolume, 0) }
        savedVolume = -1; loweredTo = -1
    }

    private fun dropFocus() {
        focus?.let { getSystemService(AudioManager::class.java).abandonAudioFocusRequest(it) }
        focus = null
    }

    private fun releaseAudio() {
        dropFocus()
        restoreVolume()
    }

    private fun chime() {
        runCatching {
            ToneGenerator(AudioManager.STREAM_NOTIFICATION, 70).apply { startTone(ToneGenerator.TONE_PROP_ACK, 150); main.postDelayed({ release() }, 400) }
        }
    }

    private fun beginConversation(chime: Boolean) {
        quietAudio()
        stopWake()
        OptimusLive.error = null
        OptimusLive.heard = ""
        OptimusLive.state = "listening"
        notifyState()
        (talker() as? NaturalSpeaker)?.warm()
        val go: () -> Unit = {
            if (chime) chime()
            // Let the chime finish so the recognizer doesn't hear it.
            main.postDelayed({ if (OptimusLive.state == "listening") listen() }, if (chime) 350L else 0L)
            Unit
        }
        if (prefs.headsetMic) headset.begin(go) else go()
    }

    // Speech language for the next turns while a language lesson is on ("ja-JP"), from the server's reply.
    // Kept for as long as the server keeps the session (15 idle minutes), so a new wake continues the lesson.
    private var lessonLang: String? = null
    private var lessonLangAt = 0L

    private fun listen() {
        if (!voice.available()) { endConversation("No speech recognizer on this phone"); return }
        quietAudio()
        OptimusLive.state = "listening"
        OptimusLive.heard = ""
        notifyState()
        // A language lesson: listen in that language (the server says which), or Japanese is written as English words.
        voice.turnLang = lessonLang?.takeIf { System.currentTimeMillis() - lessonLangAt < LESSON_LANG_MS }
        voice.start("", turn = true)
    }

    private fun onTurn(text: String, reason: String) {
        when (reason) {
            "turn" -> {
                val said = text.trim()
                if (said.isBlank()) { listen(); return }
                if (ENDINGS.matches(said)) { endConversation(); return }
                // Just "Optimus": he thought it had stopped listening. Say "I'm here" with the chime and listen on,
                // instead of sending the name to the server as a question.
                if (WAKE_ONLY.matches(said)) { chime(); main.postDelayed({ if (OptimusLive.state == "listening") listen() }, 350L); return }
                OptimusLive.lastHeard = said
                think(said)
            }
            "quiet", "stopped" -> endConversation()
            else -> endConversation(reason)
        }
    }

    private fun think(text: String) {
        OptimusLive.state = "thinking"
        notifyState()
        scope.launch {
            var leaves = false
            val reply = try {
                val phone = JSONObject().put("tools", JSONArray(PhoneActions.TOOLS)).put("calendar", prefs.calendar).put("device", prefs.deviceId)
                val body = JSONObject().put("text", text).put("date", LocalDate.now().toString()).put("voice", true).put("phone", phone)
                var r = repo.api.call("POST", "/api/optimus", body) as? JSONObject
                // Phone actions: the server hands them over one at a time and continues with each result.
                while (r?.optJSONObject("pending") != null && OptimusLive.state == "thinking") {
                    val p = r.getJSONObject("pending")
                    // Playing something: let go of the paused audio first so the music app starts right away.
                    val tool = p.optString("tool")
                    if (tool == "set_volume" || tool == "play_media" || tool == "play_youtube" || (tool == "media_control" && p.optJSONObject("args")?.optString("action") == "play")) releaseAudio()
                    val done = withContext(Dispatchers.IO) { actions.run(p.optString("tool"), p.optJSONObject("args") ?: JSONObject()) }
                    if (done.leaves) leaves = true
                    r = repo.api.call("POST", "/api/optimus/phone", JSONObject().put("id", p.getString("id")).put("ok", done.ok).put("text", done.text)) as? JSONObject
                }
                if (r != null) { lessonLang = r.optString("listen").takeIf { it.isNotBlank() }; lessonLangAt = System.currentTimeMillis() }
                OptimusLive.lastDing = r?.optJSONObject("ding")
                r?.optString("reply")?.takeIf { it.isNotBlank() }
            } catch (e: IOException) {
                "I'm offline. Optimus needs the server."
            } catch (e: ApiException) {
                "Something went wrong. ${e.message}"
            }
            OptimusLive.turns++
            if (OptimusLive.state != "thinking") return@launch // ended while waiting
            if (reply == null) { listen(); return@launch }
            if (!leaves) duckAudio() else releaseAudio()
            OptimusLive.state = "speaking"
            OptimusLive.reply = reply
            notifyState()
            // After opening an app or starting music/video, stop listening: the mic would hear the song or video.
            val lang = lessonLang
            val t = if (lang != null) { lessonVoiceLang = lang; LessonTalker(talker(), lessonSpeaker, lang) } else talker()
            current = t.also { it.speak(reply) { if (OptimusLive.state == "speaking") { if (leaves) endConversation() else listen() } } }
        }
    }

    private fun endConversation(error: String? = null) {
        releaseAudio()
        voice.cancel()
        current?.stop()
        natural?.unload()
        headset.end()
        OptimusLive.heard = ""
        if (error != null) OptimusLive.error = error
        OptimusLive.state = "off"
        popup.hide()
        main.postDelayed({ if (!OptimusLive.inConversation) idle() }, 400L)
    }

    private fun shutdown() {
        stopWake()
        lock?.let { if (it.isHeld) it.release() }; lock = null
        OptimusLive.state = "off"
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        runCatching { unregisterReceiver(power) }
        runCatching { getSystemService(android.app.AlarmManager::class.java).cancel(recheck) }
        OptimusLive.paused = null
        popup.hide()
        wake.release()
        voice.release()
        speaker.release()
        if (lessonVoiceLang != "en-US") lessonSpeaker.release()
        natural?.release()
        headset.end()
        lock?.let { if (it.isHeld) it.release() }
        scope.cancel()
        if (OptimusLive.state != "off") OptimusLive.state = "off"
        super.onDestroy()
    }

    // ---- notification --------------------------------------------------------------------------------------------
    private fun foreground(): Boolean = try {
        val n = notification()
        if (Build.VERSION.SDK_INT >= 30) startForeground(NOTE_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        else startForeground(NOTE_ID, n)
        true
    } catch (e: Exception) {
        // Android refuses a microphone service started from the background (for example after a reboot).
        OptimusLive.error = "Open the app to turn Optimus back on"
        false
    }

    private fun notifyState() {
        popup.update()
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        getSystemService(NotificationManager::class.java).notify(NOTE_ID, notification())
    }

    private fun notification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        // Minimal: no status-bar icon, no banner, folded at the bottom of the shade. Android requires a notification
        // for a service that uses the microphone in the background, so this is as quiet as it can be. (3.3's channel
        // "optimus" was LOW; a channel's importance can't be lowered in code, so it is replaced.)
        nm.deleteNotificationChannel("optimus")
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Optimus", NotificationManager.IMPORTANCE_MIN).apply {
            description = "Required by Android while Optimus listens for its name. Kept minimal: the popup shows conversations."
            setShowBadge(false)
        })
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
        val text = when (OptimusLive.state) {
            "listening" -> "Listening…"
            "thinking" -> "Thinking…"
            "speaking" -> "Speaking"
            else -> OptimusLive.paused?.let { "Paused: $it" } ?: ("Say \"Optimus\" to talk" + if (wakeHeadset) " (headset mic)" else "")
        }
        val b = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_star)
            .setColor(android.graphics.Color.rgb(0, 180, 255))
            .setContentTitle("Optimus")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .setSilent(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        if (OptimusLive.inConversation) b.addAction(0, "End", pending(ACTION_END, 1))
        if (prefs.wakeWord) b.addAction(0, "Stop listening", pending(ACTION_WAKE_OFF, 2))
        return b.build()
    }

    private fun pending(action: String, code: Int) =
        PendingIntent.getService(this, code, Intent(this, OptimusService::class.java).setAction(action), PendingIntent.FLAG_IMMUTABLE)

    companion object {
        const val ACTION_TALK = "optimus.TALK"
        const val ACTION_END = "optimus.END"
        const val ACTION_INTERRUPT = "optimus.INTERRUPT"
        const val ACTION_WAKE_ON = "optimus.WAKE_ON"
        const val ACTION_WAKE_OFF = "optimus.WAKE_OFF"
        const val ACTION_WAKE_RESTART = "optimus.WAKE_RESTART"
        private const val CHANNEL = "optimus_min"
        private const val NOTE_ID = 7
        private const val MUSIC_LOW = 4 // music volume (media steps) while Optimus listens
        private const val LESSON_LANG_MS = 15 * 60_000L

        /** True when the media volume [now] is still where Optimus left it ([lowered], one step of slack) or
         *  already back at [saved]; false when he changed it himself, and his choice stays. */
        fun volumeOurs(now: Int, lowered: Int, saved: Int) = kotlin.math.abs(now - lowered) <= 1 || now == saved

        /** Ends a conversation: "stop", "that's all", "goodbye", "thanks Optimus", "never mind". */
        val WAKE_ONLY = Regex("""^\s*((hey|hi|ok(ay)?)\s+)?(optimus|optimist|optimum)[\s,.!?。]*$""", RegexOption.IGNORE_CASE)
        val ENDINGS = Regex("""^\s*(ok(ay)?\s+)?(stop|that'?s (all|it)|good ?bye|bye|thanks?( you)?|never ?mind|cancel|go to sleep|ストップ|キャンセル)([\s,]+optimus)?[\s.!。]*$""", RegexOption.IGNORE_CASE)

        /** Starts the service from the app (the app must be in the foreground: Android's rule for microphone services). */
        fun send(ctx: Context, action: String) {
            val i = Intent(ctx, OptimusService::class.java).setAction(action)
            runCatching { ctx.startForegroundService(i) }.onFailure { OptimusLive.error = "Optimus could not start: ${it.message}" }
        }
    }
}
