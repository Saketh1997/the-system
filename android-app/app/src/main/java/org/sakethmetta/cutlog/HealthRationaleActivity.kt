package org.sakethmetta.cutlog

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.sakethmetta.cutlog.ui.Backdrop
import org.sakethmetta.cutlog.ui.Panel
import org.sakethmetta.cutlog.ui.SysButton
import org.sakethmetta.cutlog.ui.Sys
import org.sakethmetta.cutlog.ui.SystemTheme

/** Required by Health Connect: explains what the app reads and why. */
class HealthRationaleActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            SystemTheme {
                Backdrop(seeThrough = false) {
                    Column(Modifier.fillMaxSize().systemBarsPadding().padding(16.dp)) {
                        Panel("Health data") {
                            Text(
                                "The System reads steps, sleep sessions, exercise sessions (with distance for runs) and body weight " +
                                    "from Health Connect. It copies daily totals into your own day log on your own server " +
                                    "(the address in Settings), where they score XP and set your END and DEX tests. " +
                                    "It never writes to Health Connect and never sends health data anywhere else. " +
                                    "Turn it off in Settings at any time.",
                                color = Sys.text, fontSize = 14.sp,
                            )
                            Spacer(Modifier.height(12.dp))
                            SysButton("Close") { finish() }
                        }
                    }
                }
            }
        }
    }
}
