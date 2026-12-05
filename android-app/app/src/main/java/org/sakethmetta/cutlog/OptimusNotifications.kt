package org.sakethmetta.cutlog

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat

/**
 * Notification access for Optimus: keeps the last chat messages (SMS, WhatsApp, Telegram, any app that posts
 * messaging notifications) in memory with their reply button, and lets PhoneActions control one app's player
 * (MediaSessionManager needs an enabled listener). Nothing is stored on disk.
 */
class OptimusNotifications : NotificationListenerService() {
    data class Msg(val key: String, val pkg: String, val app: String, val sender: String, val text: String, val time: Long, val reply: Notification.Action?)

    override fun onListenerConnected() { instance = this; activeNotifications?.forEach { take(it) } }
    override fun onListenerDisconnected() { if (instance === this) instance = null }

    override fun onNotificationPosted(sbn: StatusBarNotification) { take(sbn) }

    override fun onNotificationRemoved(sbn: StatusBarNotification) {
        // Keep the text (so "read my messages" still works after he saw it), but its reply button is gone.
        synchronized(store) { store.replaceAll { if (it.key == sbn.key) it.copy(reply = null) else it } }
    }

    private fun take(sbn: StatusBarNotification) {
        val n = sbn.notification ?: return
        if (sbn.packageName == packageName || n.flags and Notification.FLAG_GROUP_SUMMARY != 0) return
        val style = NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(n)
        val isMsg = style != null || n.category == Notification.CATEGORY_MESSAGE
        if (!isMsg) return
        val app = runCatching { packageManager.getApplicationLabel(packageManager.getApplicationInfo(sbn.packageName, 0)).toString() }.getOrDefault(sbn.packageName)
        val reply = n.actions?.firstOrNull { a -> a.remoteInputs?.any { it.allowFreeFormInput } == true }
        val title = n.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""
        val got = style?.messages?.map { m ->
            val who = m.person?.name?.toString() ?: style.conversationTitle?.toString() ?: title
            val group = style.conversationTitle?.toString()?.takeIf { style.isGroupConversation }
            Msg(sbn.key, sbn.packageName, app, if (group != null) "$who in $group" else who, m.text?.toString() ?: "", m.timestamp, reply)
        } ?: listOf(Msg(sbn.key, sbn.packageName, app, title, n.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: "", sbn.postTime, reply))
        synchronized(store) {
            for (m in got) {
                if (m.text.isBlank()) continue
                store.removeAll { it.pkg == m.pkg && it.sender == m.sender && it.text == m.text }
                store.add(m)
            }
            store.replaceAll { if (it.key == sbn.key) it.copy(reply = reply) else it }
            while (store.size > 150) store.removeAt(0)
        }
    }

    companion object {
        /** The running listener (Do Not Disturb requests go through it), or null. */
        @Volatile var instance: OptimusNotifications? = null
        private val store = mutableListOf<Msg>()
        fun messages(): List<Msg> = synchronized(store) { store.toList() }

        fun enabled(ctx: Context): Boolean {
            val flat = Settings.Secure.getString(ctx.contentResolver, "enabled_notification_listeners") ?: return false
            return flat.split(":").any { ComponentName.unflattenFromString(it)?.packageName == ctx.packageName }
        }
    }
}
