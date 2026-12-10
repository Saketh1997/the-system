package org.sakethmetta.cutlog

import android.app.Activity
import android.os.Bundle

/**
 * The headset's assistant gesture (Bluetooth "voice recognition", e.g. Sony's "Voice assist function of mobile
 * device") and the phone's voice-command button start Android's VOICE_COMMAND: this takes it, starts (or ends) an
 * Optimus conversation and closes. It draws nothing; while it is open the app counts as in use, so the mic may start.
 */
class VoiceCommandActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // When the gesture last arrived here (device_state reports it, to tell routing problems from start problems).
        getSharedPreferences("headset", MODE_PRIVATE).edit().putLong("voice_command_at", System.currentTimeMillis()).apply()
        OptimusLive.error = null
        if (OptimusLive.inConversation) OptimusService.send(this, OptimusService.ACTION_END)
        else OptimusService.send(this, OptimusService.ACTION_TALK)
        finish()
    }
}
