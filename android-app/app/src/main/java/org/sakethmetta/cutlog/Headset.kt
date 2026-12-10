package org.sakethmetta.cutlog

import android.Manifest
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothHeadset
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper

/**
 * Bluetooth headset mic for Optimus (Sony, Skullcandy, any headset with a mic).
 *
 * A Bluetooth headset only sends its mic over the call link (SCO/HFP). There are two ways to open it:
 *
 * - Voice recognition (preferred, 2026-12-08): Bluetooth's own assistant link (HFP "BVRA", what Google Assistant
 *   uses). The headset knows an assistant is listening, not a call, so its assistant gesture keeps working: a press
 *   during a conversation ends it ([onHeadsetEnded]), and the next press starts a new one. Needs the "Nearby
 *   devices" permission (BLUETOOTH_CONNECT) on Android 12+.
 * - Call mode (fallback, and for the always-on headset wake word): MODE_IN_COMMUNICATION. The headset then thinks a
 *   call is on: its button acts as a call button and Android refuses the headset's assistant gesture until it ends.
 *   That is the "assistant on the headset stops working" bug this file used to have.
 *
 * Either way audio is mono and narrower (phone call quality) and music pauses, so it is only on for a conversation,
 * and replies are played over the same link (USAGE_VOICE_COMMUNICATION) so they reach the headset too.
 */
class Headset(private val ctx: Context, private val onHeadsetEnded: () -> Unit = {}) {
    private val am = ctx.getSystemService(AudioManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    // Whether call mode / voice recognition is ours is kept on disk: when the app was killed mid-conversation, nothing
    // switched it off, and the headset stayed in call mode (call-quality music, play/pause acting as a call button).
    private val store = ctx.getSharedPreferences("headset", Context.MODE_PRIVATE)
    private var on: Boolean
        get() = store.getBoolean("sco_ours", false)
        set(v) { store.edit().putBoolean("sco_ours", v).apply() }
    private var vrOurs: Boolean
        get() = store.getBoolean("vr_ours", false)
        set(v) { store.edit().putBoolean("vr_ours", v).apply() }

    // The headset profile proxy arrives asynchronously; until then (or without permission) call mode is used.
    @Volatile private var hfp: BluetoothHeadset? = null
    private var vrDevice: BluetoothDevice? = null
    private var vrConnected = false
    private var pendingReady: (() -> Unit)? = null

    init {
        runCatching {
            ctx.getSystemService(BluetoothManager::class.java)?.adapter?.getProfileProxy(ctx, object : BluetoothProfile.ServiceListener {
                override fun onServiceConnected(profile: Int, proxy: BluetoothProfile) {
                    hfp = proxy as? BluetoothHeadset
                    // A killed conversation left voice recognition on: switch it off now that we can.
                    if (vrOurs && vrDevice == null) stopAllVr()
                }
                override fun onServiceDisconnected(profile: Int) { hfp = null }
            }, BluetoothProfile.HEADSET)
        }
    }

    /** Whether the "Nearby devices" permission voice recognition needs is granted (always true before Android 12). */
    fun canUseVoiceRecognition() = Build.VERSION.SDK_INT < 31 ||
        ctx.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED

    /** The connected Bluetooth headset that can carry a mic, or null. */
    fun device(): AudioDeviceInfo? =
        if (Build.VERSION.SDK_INT >= 31) am.availableCommunicationDevices.firstOrNull {
            it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || it.type == AudioDeviceInfo.TYPE_BLE_HEADSET
        } else am.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }

    val active get() = on || vrOurs

    /**
     * Switches mic and speech to the headset if one is connected; [ready] runs once the link is up (or at once).
     * [vr] = false forces call mode (the always-on headset wake word).
     */
    fun begin(vr: Boolean = true, ready: () -> Unit) {
        val d = device()
        if (d == null) { ready(); return }
        // Already on (a second wake or the talk button mid-conversation): keep it. Starting again here used to save
        // "call mode" as the mode to go back to, so every later conversation ended in call mode for good.
        if (vrOurs && vrDevice != null) { ready(); return }
        if (on && am.mode == AudioManager.MODE_IN_COMMUNICATION) { ready(); return }
        // Someone else's call (WhatsApp, Meet ...) is using call mode: don't take it over; use the phone's mic.
        if (am.mode == AudioManager.MODE_IN_COMMUNICATION || am.mode == AudioManager.MODE_IN_CALL) { ready(); return }
        if (vr && startVr(d, ready)) return
        try {
            am.mode = AudioManager.MODE_IN_COMMUNICATION
            if (Build.VERSION.SDK_INT >= 31) am.setCommunicationDevice(d)
            else { @Suppress("DEPRECATION") am.startBluetoothSco(); @Suppress("DEPRECATION") am.isBluetoothScoOn = true }
            on = true
            AudioRoute.usage = AudioAttributes.USAGE_VOICE_COMMUNICATION
        } catch (_: Exception) { end() }
        // The call link takes about a second to come up; listening before that would hear the phone's mic.
        main.postDelayed(ready, if (on) 1200L else 0L)
    }

    /** Bluetooth voice recognition on the headset behind [d]; false (nothing changed) when it can't be used. */
    private fun startVr(d: AudioDeviceInfo, ready: () -> Unit): Boolean {
        val h = hfp ?: return false
        if (!canUseVoiceRecognition()) return false
        val bt = runCatching {
            h.connectedDevices.firstOrNull { it.address.equals(d.address, ignoreCase = true) } ?: h.connectedDevices.firstOrNull()
        }.getOrNull() ?: return false
        vrConnected = false
        watch(true)
        val ok = runCatching { h.startVoiceRecognition(bt) }.getOrDefault(false)
        if (!ok) { watch(false); return false }
        vrDevice = bt; vrOurs = true
        AudioRoute.usage = AudioAttributes.USAGE_VOICE_COMMUNICATION
        // Ready when the audio link is up (the receiver below), or after 2.5 s anyway (then the phone's mic is used).
        pendingReady = ready
        main.postDelayed(readyTimeout, 2500L)
        return true
    }

    private val readyTimeout = Runnable { pendingReady?.let { pendingReady = null; it() } }

    // The headset's audio link: up = listen now; down after it was up and we didn't end it = the headset ended
    // voice recognition (its assistant gesture during a conversation), so the conversation ends.
    private val audio = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            if (!vrOurs) return
            when (i.getIntExtra(BluetoothProfile.EXTRA_STATE, -1)) {
                BluetoothHeadset.STATE_AUDIO_CONNECTED -> {
                    vrConnected = true
                    main.removeCallbacks(readyTimeout)
                    // A short settle so the first word isn't clipped.
                    main.postDelayed(readyTimeout, 300L)
                }
                BluetoothHeadset.STATE_AUDIO_DISCONNECTED -> if (vrConnected) {
                    vrConnected = false
                    end()
                    onHeadsetEnded()
                }
            }
        }
    }
    private var watching = false
    private fun watch(w: Boolean) {
        if (w == watching) return
        watching = w
        if (w) androidx.core.content.ContextCompat.registerReceiver(ctx, audio,
            IntentFilter(BluetoothHeadset.ACTION_AUDIO_STATE_CHANGED), androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED)
        else runCatching { ctx.unregisterReceiver(audio) }
    }

    private fun stopAllVr() {
        val h = hfp ?: return
        runCatching { h.connectedDevices.forEach { h.stopVoiceRecognition(it) } }
        vrOurs = false
    }

    fun end() {
        AudioRoute.usage = AudioRoute.VOICE
        main.removeCallbacks(readyTimeout); pendingReady = null
        if (vrOurs) {
            vrOurs = false
            watch(false)
            val dev = vrDevice; vrDevice = null; vrConnected = false
            runCatching { if (dev != null) hfp?.stopVoiceRecognition(dev) else stopAllVr() }
        }
        if (!on) return
        on = false
        runCatching {
            if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice()
            else { @Suppress("DEPRECATION") am.isBluetoothScoOn = false; @Suppress("DEPRECATION") am.stopBluetoothSco() }
            // Always back to normal: we only ever switch call mode on from normal (begin skips any other mode).
            if (am.mode == AudioManager.MODE_IN_COMMUNICATION) am.mode = AudioManager.MODE_NORMAL
        }
    }

    /** At service start: call mode or voice recognition left on by a killed conversation is switched off. */
    fun recover() { if (on) end(); if (vrOurs) stopAllVr() }

    fun name(): String? = device()?.productName?.toString()?.takeIf { it.isNotBlank() }
}

/** Where Optimus's voice plays: the assistant stream normally, the call link while a headset mic is in use. */
object AudioRoute {
    /** Optimus's voice plays on the accessibility volume (2026-12-06): its own level, apart from music, and it follows
     *  earbuds like media. Android shows that volume only while an accessibility service of the app is on
     *  (OptimusAccessibility); with it off, Android plays it on the media volume. */
    const val VOICE = AudioAttributes.USAGE_ASSISTANCE_ACCESSIBILITY
    @Volatile var usage: Int = VOICE
    fun attributes(): AudioAttributes = AudioAttributes.Builder().setUsage(usage).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
}
