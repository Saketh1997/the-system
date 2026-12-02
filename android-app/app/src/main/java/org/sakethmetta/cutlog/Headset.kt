package org.sakethmetta.cutlog

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper

/**
 * Bluetooth headset mic for Optimus (Sony, Skullcandy, any headset with a mic).
 *
 * A Bluetooth headset only sends its mic over the call link (SCO/HFP). Turning that on is what lets Optimus hear
 * you through the headset, with a cost: while it is on the headset is in "call" mode, so audio is mono and
 * narrower (phone call quality) and music pauses or drops to call quality. So it is only on for a conversation,
 * and replies are played over the same call link (USAGE_VOICE_COMMUNICATION) so they reach the headset too.
 * Listening for the wake word through the headset would keep call mode on all the time; that is a separate opt-in.
 */
class Headset(ctx: Context) {
    private val am = ctx.getSystemService(AudioManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private var on = false
    private var oldMode = AudioManager.MODE_NORMAL

    /** The connected Bluetooth headset that can carry a mic, or null. */
    fun device(): AudioDeviceInfo? =
        if (Build.VERSION.SDK_INT >= 31) am.availableCommunicationDevices.firstOrNull {
            it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || it.type == AudioDeviceInfo.TYPE_BLE_HEADSET
        } else am.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }

    val active get() = on

    /** Switches mic and speech to the headset if one is connected; [ready] runs once the link is up (or at once). */
    fun begin(ready: () -> Unit) {
        val d = device()
        if (d == null) { ready(); return }
        oldMode = am.mode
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

    fun end() {
        AudioRoute.usage = AudioAttributes.USAGE_ASSISTANT
        if (!on) return
        on = false
        runCatching {
            if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice()
            else { @Suppress("DEPRECATION") am.isBluetoothScoOn = false; @Suppress("DEPRECATION") am.stopBluetoothSco() }
            am.mode = oldMode
        }
    }

    fun name(): String? = device()?.productName?.toString()?.takeIf { it.isNotBlank() }
}

/** Where Optimus's voice plays: the assistant stream normally, the call link while a headset mic is in use. */
object AudioRoute {
    @Volatile var usage: Int = AudioAttributes.USAGE_ASSISTANT
    fun attributes(): AudioAttributes = AudioAttributes.Builder().setUsage(usage).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
}
