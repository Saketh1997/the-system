package org.sakethmetta.cutlog

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.speech.RecognitionService
import android.speech.SpeechRecognizer

/**
 * Optimus as the phone's digital assistant (Settings > Apps > Default apps > Digital assistant app), like Fo Assist:
 * the assist gesture (hold the power or home button, or swipe up from a bottom corner) starts a conversation.
 * The session draws nothing itself: it starts OptimusService, whose popup is the UI, then closes.
 */
class OptimusAssistService : VoiceInteractionService()

class OptimusSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle?): VoiceInteractionSession = OptimusSession(this)
}

class OptimusSession(ctx: Context) : VoiceInteractionSession(ctx) {
    private val main = Handler(Looper.getMainLooper())

    override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        OptimusLive.error = null
        if (OptimusLive.inConversation) OptimusService.send(context, OptimusService.ACTION_END)
        else OptimusService.send(context, OptimusService.ACTION_TALK)
        // If Android refused to start the microphone service from here, open the app, which may.
        if (OptimusLive.error != null) {
            OptimusLive.error = null
            startAssistantActivity(Intent(context, MainActivity::class.java).putExtra(MainActivity.EXTRA_TALK, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
        // Keep the (empty) session window up briefly: while it shows, the app counts as in use, so the mic opens.
        main.postDelayed({ hide() }, 800)
    }
}

/** Android only lists an assistant that names a recognition service. Optimus uses the phone's own recognizer. */
class OptimusStubRecognizer : RecognitionService() {
    override fun onStartListening(intent: Intent?, callback: Callback) { runCatching { callback.error(SpeechRecognizer.ERROR_CLIENT) } }
    override fun onCancel(callback: Callback?) {}
    override fun onStopListening(callback: Callback?) {}
}
