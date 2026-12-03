package org.sakethmetta.cutlog

import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.TileService

/**
 * Quick Settings tile "Optimus": one tap from the pulldown starts a conversation (or ends the one running).
 * Works over music or video, when the wake word can't hear.
 */
class OptimusTile : TileService() {
    override fun onClick() {
        super.onClick()
        OptimusLive.error = null
        if (OptimusLive.inConversation) { OptimusService.send(this, OptimusService.ACTION_END); return }
        OptimusService.send(this, OptimusService.ACTION_TALK)
        if (OptimusLive.error != null) {
            // Android refused to open the mic from here: open the app, which starts listening.
            OptimusLive.error = null
            val i = Intent(this, MainActivity::class.java).putExtra(MainActivity.EXTRA_TALK, true).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (Build.VERSION.SDK_INT >= 34) startActivityAndCollapse(PendingIntent.getActivity(this, 9, i, PendingIntent.FLAG_IMMUTABLE))
            else @Suppress("DEPRECATION") startActivityAndCollapse(i)
        } else if (Build.VERSION.SDK_INT >= 34) {
            // Close the pulldown so the popup shows.
            sendBroadcast(Intent("android.intent.action.CLOSE_SYSTEM_DIALOGS").setPackage("com.android.systemui"))
        }
    }
}
