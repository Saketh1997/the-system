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
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.KeyEvent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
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
    // A press of the headset's assistant gesture mid-conversation ends Bluetooth voice recognition: end the conversation.
    private val headset by lazy { Headset(this) { main.post { if (OptimusLive.inConversation) endConversation() } } }
    private val voice by lazy {
        Voice(this, { prefs.lang }, onText = { OptimusLive.heard = it; popup.update() }, onDone = ::onTurn, onListening = {})
            .also { it.onPipeDone = { stopCapture() } }
    }
    /** The wake word's recording, kept on for the recognizer after "Optimus", is no longer needed. */
    private fun stopCapture() { if (wake.capturing) wake.stop() }
    // Music paused for a headset conversation (its mic puts the headset in call mode: music would play at call
    // quality), and whether he changed the music himself meanwhile (then it is not resumed).
    private var pausedMusic = false
    private var mediaTouched = false
    // "… over": end the conversation after this reply.
    private var endAfterReply = false
    private fun mediaKey(code: Int) {
        val am = getSystemService(AudioManager::class.java)
        val now = SystemClock.uptimeMillis()
        am.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, 0))
        am.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_UP, code, 0))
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
        headset.recover()
        androidx.core.content.ContextCompat.registerReceiver(this, power, android.content.IntentFilter().apply {
            addAction(Intent.ACTION_POWER_CONNECTED); addAction(Intent.ACTION_POWER_DISCONNECTED)
            addAction(Intent.ACTION_BATTERY_LOW); addAction(Intent.ACTION_BATTERY_OKAY)
            addAction(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED); addAction(Intent.ACTION_SCREEN_ON)
        }, androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED) // system broadcasts still arrive
        // Also restores a volume left low by a conversation that never ended (the app was killed).
        getSystemService(AudioManager::class.java).registerAudioDeviceCallback(outputs, main)
    }

    private fun startWake() {
        // Hand the recording to the recognizer after "Optimus" (no gap): Android 13+, and not with a headset mic
        // (its call link takes a second to start anyway, and the recording would be from the phone's mic).
        wake.captureAfterWake = Build.VERSION.SDK_INT >= 33 && !Voice.pipeFailed && !(prefs.headsetMic && headset.device() != null)
        if (wake.listening) { OptimusLive.state = "wake"; notifyState(); return }
        if (prefs.headsetMic && prefs.headsetWake && headset.device() != null) {
            wakeHeadset = true
            headset.begin(vr = false) { wake.start(prefs.wakeLevel) } // always on: call mode, not voice recognition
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
        if (OptimusLive.inConversation) { stopCapture(); return }
        beginConversation(chime = true, piped = wake.capturing)
    }

    // ---- music: turned down to MUSIC_LOW while Optimus listens and thinks, ducked under his voice while he talks,
    // and put back where it was when the conversation ends (it no longer pauses).
    private var focus: android.media.AudioFocusRequest? = null
    // Kept in Prefs, not in memory: when the service was killed mid-conversation, or the output changed (earbuds
    // connected or gone) so the restore had to wait, the volume stayed at MUSIC_LOW for good, and the next
    // conversation then saved that low level as "his" volume.
    private var savedVolume: Int get() = prefs.volSaved; set(v) { prefs.volSaved = v }   // music volume before we lowered it, or -1
    private var loweredTo: Int get() = prefs.volLowered; set(v) { prefs.volLowered = v } // what we set it to, so his own change is left alone

    /** Listening/thinking: music keeps playing, just quietly, so the mic can still hear him. */
    private fun quietAudio() {
        dropFocus()
        val am = getSystemService(AudioManager::class.java)
        // Nothing playing: leave the volume alone. Lowering it anyway (2026-12-06) left the phone at MUSIC_LOW with no
        // music on whenever a restore was missed, and his own voice shares that volume. A pending restore stays pending.
        if (!am.isMusicActive) return
        val now = am.getStreamVolume(AudioManager.STREAM_MUSIC)
        // A restore still pending from last time counts only while the volume is still ours; if he set it since, that is his volume now.
        if (savedVolume < 0 || !volumeOurs(now, loweredTo, savedVolume)) savedVolume = now
        val low = minOf(savedVolume, MUSIC_LOW)
        if (now > low) runCatching { am.setStreamVolume(AudioManager.STREAM_MUSIC, low, 0) }
        // What we asked for, not a read-back: right after a change (Bluetooth above all) the system can still report
        // the old step, and a wrong value here made restoreVolume() skip, so replies were spoken at the music level.
        loweredTo = minOf(now, low)
    }

    /** Speaking: his voice has its own (accessibility) volume, so the music stays turned down and is ducked under
     *  it; the music volume goes back when the conversation ends (releaseAudio). */
    private fun duckAudio() {
        if (focus == null) {
            val am = getSystemService(AudioManager::class.java)
            val req = android.media.AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(android.media.AudioAttributes.Builder().setUsage(AudioRoute.VOICE)
                    .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setOnAudioFocusChangeListener { }
                .build()
            if (am.requestAudioFocus(req) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) focus = req
        }
    }

    private fun restoreVolume() {
        if (savedVolume < 0) return
        val am = getSystemService(AudioManager::class.java)
        val now = am.getStreamVolume(AudioManager.STREAM_MUSIC)
        // Put it back unless he clearly moved it himself meanwhile. One step of slack: a Bluetooth headset can
        // report the lowered volume back one step off, and an exact match then left his voice at the music level.
        if (volumeOurs(now, loweredTo, savedVolume)) {
            runCatching { am.setStreamVolume(AudioManager.STREAM_MUSIC, savedVolume, 0) }
            savedVolume = -1; loweredTo = -1
        }
        // Otherwise it stays pending: another output is active (each has its own volume) or he moved it. It is tried
        // again when outputs change (outputs below) and when the service starts.
    }

    // Earbuds connect or disconnect: the lowered volume may belong to the output that is active again.
    private val outputs = object : android.media.AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out android.media.AudioDeviceInfo>?) = retryRestore()
        override fun onAudioDevicesRemoved(removed: Array<out android.media.AudioDeviceInfo>?) = retryRestore()
    }
    private fun retryRestore() {
        if (savedVolume < 0) return
        // Bluetooth reports its volume a moment after it connects.
        main.postDelayed({ if (!OptimusLive.inConversation) restoreVolume() }, 1500L)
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

    private fun beginConversation(chime: Boolean, piped: Boolean = false) {
        mediaTouched = false; pausedMusic = false; endAfterReply = false
        // A headset conversation: pause the music instead of playing it at call quality; it resumes at the end.
        if (prefs.headsetMic && headset.device() != null && getSystemService(AudioManager::class.java).isMusicActive) {
            mediaKey(KeyEvent.KEYCODE_MEDIA_PAUSE); pausedMusic = true
        }
        quietAudio()
        if (!piped) stopWake()
        OptimusLive.error = null
        OptimusLive.heard = ""
        OptimusLive.state = "listening"
        notifyState()
        (talker() as? NaturalSpeaker)?.warm()
        if (piped) {
            // The wake word's recording goes on into the recognizer: no wait for the chime or the recognizer's mic.
            if (chime) chime()
            val p = runCatching { ParcelFileDescriptor.createPipe() }.getOrNull()
            if (p != null) {
                wake.attach(ParcelFileDescriptor.AutoCloseOutputStream(p[1]))
                listen(p[0])
                return
            }
            stopWake()
        }
        val go: () -> Unit = {
            if (chime) chime()
            // Let the chime finish so the recognizer doesn't hear it.
            main.postDelayed({ if (OptimusLive.state == "listening") listen() }, if (chime) 350L else 0L)
            Unit
        }
        if (prefs.headsetMic) headset.begin(ready = go) else go()
    }

    // Speech language for the next turns while a language lesson is on ("ja-JP"), from the server's reply.
    // Kept for as long as the server keeps the session (15 idle minutes), so a new wake continues the lesson.
    private var lessonLang: String? = null
    private var lessonLangAt = 0L

    private fun listen(audio: ParcelFileDescriptor? = null) {
        if (!voice.available()) { runCatching { audio?.close() }; endConversation("No speech recognizer on this phone"); return }
        quietAudio()
        OptimusLive.state = "listening"
        OptimusLive.heard = ""
        notifyState()
        // A language lesson: listen in that language (the server says which), or Japanese is written as English words.
        voice.turnLang = lessonLang?.takeIf { System.currentTimeMillis() - lessonLangAt < LESSON_LANG_MS }
        voice.overWord = prefs.overWord
        voice.start("", turn = true, audio = audio)
    }

    private fun onTurn(text: String, reason: String) {
        stopCapture()
        when (reason) {
            "turn", "over" -> {
                endAfterReply = reason == "over"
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
            var sound: String? = null
            var audio: String? = null
            var audioParts: List<Pair<String, String>>? = null
            val reply = try {
                val phone = JSONObject().put("tools", JSONArray(PhoneActions.TOOLS)).put("calendar", prefs.calendar).put("device", prefs.deviceId)
                val body = JSONObject().put("text", text).put("date", LocalDate.now().toString()).put("voice", true).put("audio", prefs.robotVoice).put("audioParts", true).put("phone", phone)
                var r = repo.api.call("POST", "/api/optimus", body) as? JSONObject
                // Phone actions: the server hands them over one at a time and continues with each result.
                while (r?.optJSONObject("pending") != null && OptimusLive.state == "thinking") {
                    val p = r.getJSONObject("pending")
                    // Playing something: let go of the paused audio first so the music app starts right away.
                    val tool = p.optString("tool")
                    if (tool in MEDIA_TOOLS) mediaTouched = true
                    if (tool == "set_volume" || tool == "play_media" || tool == "play_youtube" || (tool == "media_control" && p.optJSONObject("args")?.optString("action") == "play")) {
                        releaseAudio()
                        // Out of call mode before the player starts: players don't start during a "call", so with a
                        // headset Symfonium only opened. Optimus then answers over normal Bluetooth audio.
                        if (headset.active) { headset.end(); delay(700) }
                    }
                    val done = withContext(Dispatchers.IO) { actions.run(p.optString("tool"), p.optJSONObject("args") ?: JSONObject()) }
                    if (done.leaves) leaves = true
                    r = repo.api.call("POST", "/api/optimus/phone", JSONObject().put("id", p.getString("id")).put("ok", done.ok).put("text", done.text)) as? JSONObject
                }
                if (r != null) { lessonLang = r.optString("listen").takeIf { it.isNotBlank() }; lessonLangAt = System.currentTimeMillis() }
                OptimusLive.lastDing = r?.optJSONObject("ding")
                sound = r?.optString("sound")?.takeIf { it.isNotBlank() }
                audio = r?.optString("audio")?.takeIf { it.isNotBlank() }
                // 3.15: the reply in pieces; piece 1 plays while the server is still making the rest.
                audioParts = r?.optJSONArray("audioParts")?.let { a -> (0 until a.length()).mapNotNull { i -> a.optJSONObject(i)?.let { o -> o.optString("audio").takeIf { it.isNotBlank() }?.let { it to o.optString("text") } } } }?.takeIf { it.isNotEmpty() }
                r?.optString("reply")?.takeIf { it.isNotBlank() }
            } catch (e: IOException) {
                "I'm offline. Optimus needs the server."
            } catch (e: ApiException) {
                "Something went wrong. ${e.message}"
            }
            OptimusLive.turns++
            if (OptimusLive.state != "thinking") return@launch // ended while waiting
            if (reply == null) { if (endAfterReply) endConversation() else listen(); return@launch }
            if (!leaves) duckAudio() else releaseAudio()
            OptimusLive.state = "speaking"
            OptimusLive.reply = reply
            notifyState()
            // After opening an app or starting music/video, stop listening: the mic would hear the song or video.
            val lang = lessonLang
            // "Optimus, transform": the transform sound plays in place of the spoken reply (the popup shows the text).
            val t = if (sound == "transform" && TransformSound.available(this@OptimusService)) TransformSound(this@OptimusService)
                else if (lang != null) { lessonVoiceLang = lang; LessonTalker(talker(), lessonSpeaker, lang) }
                // The robot voice from the server; the usual voice speaks if the clip can't be fetched or played.
                else if (audioParts != null && prefs.robotVoice) RobotVoice(this@OptimusService, repo.api, audioParts!!, talker(), scope)
                else if (audio != null && prefs.robotVoice) RobotVoice(this@OptimusService, repo.api, audio!!, talker(), scope)
                else talker()
            current = t.also { it.speak(reply) { if (OptimusLive.state == "speaking") { if (leaves || endAfterReply) endConversation() else listen() } } }
        }
    }

    private fun endConversation(error: String? = null) {
        releaseAudio()
        voice.cancel()
        stopCapture()
        current?.stop()
        natural?.unload()
        headset.end()
        // Music paused for a headset conversation comes back, unless he paused, played or changed something himself.
        if (pausedMusic && !mediaTouched) main.postDelayed({ mediaKey(KeyEvent.KEYCODE_MEDIA_PLAY) }, 800L)
        pausedMusic = false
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
        if (OptimusLive.inConversation) releaseAudio() // stopped mid-conversation: put the music volume back
        runCatching { getSystemService(AudioManager::class.java).unregisterAudioDeviceCallback(outputs) }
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
        private val MEDIA_TOOLS = setOf("media_control", "play_media", "play_youtube", "set_volume", "play_handoff")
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
