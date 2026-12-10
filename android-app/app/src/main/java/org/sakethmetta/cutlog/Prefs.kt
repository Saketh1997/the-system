package org.sakethmetta.cutlog

import android.content.Context

/**
 * Settings. The server address lives where the WebView app kept it (prefs "cutlog" / "server") and the token where the
 * web UI kept it (prefs "web" / "token"), so upgrading from the WebView app keeps both.
 */
class Prefs(ctx: Context) {
    private val app = ctx.getSharedPreferences("cutlog", Context.MODE_PRIVATE)
    private val web = ctx.getSharedPreferences("web", Context.MODE_PRIVATE)

    init {
        // 3.0: the old default was a Tailscale address (http://100.x:30880), which fails off Tailscale or under WARP.
        // Move it once to the public address; Settings can still set it back.
        if (!app.getBoolean("migrated_v3", false)) {
            val cur = app.getString("server", null)
            if (cur != null && Regex("^http://100\\.").containsMatchIn(cur) && BuildConfig.SERVER_URL.isNotBlank()) {
                app.edit().putString("server", BuildConfig.SERVER_URL).apply()
            }
            app.edit().putBoolean("migrated_v3", true).apply()
        }
    }

    var server: String
        get() = (app.getString("server", null) ?: BuildConfig.SERVER_URL).trim().trimEnd('/')
        set(v) = app.edit().putString("server", v.trim().trimEnd('/')).apply()

    var token: String
        get() = web.getString("token", "") ?: ""
        set(v) = web.edit().putString("token", v.trim()).apply()

    var lang: String
        get() = web.getString("lang", "en-US") ?: "en-US"
        set(v) = web.edit().putString("lang", v).apply()

    /** Optimus lowers the music while it listens: the volume to put back (-1 = none) and the level it set. */
    var volSaved: Int
        get() = app.getInt("vol_saved", -1)
        set(v) = app.edit().putInt("vol_saved", v).apply()
    var volLowered: Int
        get() = app.getInt("vol_lowered", -1)
        set(v) = app.edit().putInt("vol_lowered", v).apply()

    var autoSend: Boolean
        get() = app.getBoolean("auto_send", false)
        set(v) = app.edit().putBoolean("auto_send", v).apply()

    /** Show the home-screen wallpaper through the app (the translucent "System window" look). */
    var seeThrough: Boolean
        get() = app.getBoolean("see_through", true)
        set(v) = app.edit().putBoolean("see_through", v).apply()

    /** Open straight into the always-on display (for a spare phone used as a status screen). */
    var displayOnStart: Boolean
        get() = app.getBoolean("display_on_start", false)
        set(v) = app.edit().putBoolean("display_on_start", v).apply()

    var health: Boolean
        get() = app.getBoolean("health", false)
        set(v) = app.edit().putBoolean("health", v).apply()

    /** Last level/attribute total the user has been told about, so a level-up is announced once. */
    var seenLevel: Int
        get() = app.getInt("seen_level", -1)
        set(v) = app.edit().putInt("seen_level", v).apply()

    var lastHealthSync: Long
        get() = app.getLong("last_health_sync", 0)
        set(v) = app.edit().putLong("last_health_sync", v).apply()

    /** Conversation mode plays Optimus's robot voice, made on the server (RVC on machinegun's GPU). Off, or when the
     *  server can't make it, the natural or the phone voice speaks instead. */
    var robotVoice: Boolean
        get() = app.getBoolean("robot_voice", true)
        set(v) = app.edit().putBoolean("robot_voice", v).apply()

    /** Conversation mode speaks with the natural voice (Supertonic 3, downloaded in Settings) instead of the phone's. */
    var naturalVoice: Boolean
        get() = app.getBoolean("natural_voice", true)
        set(v) = app.edit().putBoolean("natural_voice", v).apply()

    /** Supertonic speaker id, 0-9 (VoiceModel.VOICES; 0-4 female, 5-9 male). */
    var voiceId: Int
        get() = app.getInt("voice_id", 0)
        set(v) = app.edit().putInt("voice_id", v).apply()

    var voiceSpeed: Float
        get() = app.getFloat("voice_speed", 1.1f)
        set(v) = app.edit().putFloat("voice_speed", v).apply()

    /** Calm mode: no animation (popups appear and go without zoom or fade, no scanline, toasts don't slide). */
    var calm: Boolean
        get() = app.getBoolean("calm", false)
        set(v) = app.edit().putBoolean("calm", v).apply()

    /** Listen for "Optimus" in the background (OptimusService), also with the screen off. */
    var wakeWord: Boolean
        get() = app.getBoolean("wake_word", false)
        set(v) = app.edit().putBoolean("wake_word", v).apply()

    var wakeLevel: WakeWord.Level
        get() = runCatching { WakeWord.Level.valueOf(app.getString("wake_level", null) ?: "Normal") }.getOrDefault(WakeWord.Level.Normal)
        set(v) = app.edit().putString("wake_level", v.name).apply()

    /** Use a connected Bluetooth headset's mic during a conversation (call mode while it lasts). */
    var headsetMic: Boolean
        get() = app.getBoolean("headset_mic", true)
        set(v) = app.edit().putBoolean("headset_mic", v).apply()

    /** Ending a sentence with "over" sends it at once and ends the conversation after the reply. */
    var overWord: Boolean
        get() = app.getBoolean("over_word", true)
        set(v) = app.edit().putBoolean("over_word", v).apply()

    /** Also listen for the wake word through the headset (keeps the headset in call mode all the time). */
    var headsetWake: Boolean
        get() = app.getBoolean("headset_wake", false)
        set(v) = app.edit().putBoolean("headset_wake", v).apply()

    /** Wake word pauses (battery): at night between these hours, on low battery / Battery Saver, or unless charging. */
    var wakeNight: Boolean
        get() = app.getBoolean("wake_night", false)
        set(v) = app.edit().putBoolean("wake_night", v).apply()
    var wakeNightFrom: Int
        get() = app.getInt("wake_night_from", 23)
        set(v) = app.edit().putInt("wake_night_from", v).apply()
    var wakeNightTo: Int
        get() = app.getInt("wake_night_to", 7)
        set(v) = app.edit().putInt("wake_night_to", v).apply()
    var wakeLowBattery: Boolean
        get() = app.getBoolean("wake_low_battery", true)
        set(v) = app.edit().putBoolean("wake_low_battery", v).apply()
    var wakeOnlyCharging: Boolean
        get() = app.getBoolean("wake_only_charging", false)
        set(v) = app.edit().putBoolean("wake_only_charging", v).apply()

    /** Optimus's calendar when he doesn't name one: google, outlook or notion. */
    var calendar: String
        get() = app.getString("calendar", "google") ?: "google"
        set(v) = app.edit().putString("calendar", v).apply()

    /** Package of the notes app Optimus writes notes into ("" = the first notes app found). */
    var notesApp: String
        get() = app.getString("notes_app", "") ?: ""
        set(v) = app.edit().putString("notes_app", v).apply()

    /** Fleet (FleetService): this device's id (made once), the name Optimus calls it by, and whether it joins. */
    val deviceId: String
        get() = app.getString("device_id", null) ?: java.util.UUID.randomUUID().toString().also { app.edit().putString("device_id", it).apply() }
    var deviceName: String
        get() = app.getString("device_name", "") ?: ""
        set(v) = app.edit().putString("device_name", v.trim()).apply()
    var fleet: Boolean
        get() = app.getBoolean("fleet", true)
        set(v) = app.edit().putBoolean("fleet", v).apply()

    val configured get() = server.isNotBlank() && token.isNotBlank()
}
