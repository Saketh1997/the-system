package org.sakethmetta.cutlog

import android.accessibilityservice.AccessibilityService
import android.view.accessibility.AccessibilityEvent

/**
 * "Screen control" for Optimus: Home (which closes the app on screen), Back, Recents, the notification shade
 * and lock. It only performs those global actions; it reads nothing on the screen.
 */
class OptimusAccessibility : AccessibilityService() {
    override fun onServiceConnected() { instance = this }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() {}
    override fun onDestroy() { if (instance === this) instance = null; super.onDestroy() }

    companion object { @Volatile var instance: OptimusAccessibility? = null }
}
