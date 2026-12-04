package org.sakethmetta.cutlog.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONArray
import org.sakethmetta.cutlog.AppVM
import org.sakethmetta.cutlog.FleetLive
import org.sakethmetta.cutlog.FleetService
import org.sakethmetta.cutlog.Repo
import org.sakethmetta.cutlog.objects

/** Settings > Fleet: join the fleet, this device's name, and all devices with whether they are online. */
@Composable
fun FleetSettings(vm: AppVM) {
    val ctx = LocalContext.current
    val p = vm.prefs
    var on by remember { mutableStateOf(p.fleet) }
    var name by remember { mutableStateOf(FleetService.deviceName(ctx)) }
    var tick by remember { mutableIntStateOf(0) }
    var others by remember { mutableStateOf<List<String>?>(null) }
    LaunchedEffect(tick, FleetLive.state) {
        others = runCatching {
            (Repo.get(ctx).api.call("GET", "/api/fleet") as? JSONArray).objects()
                .map { "${it.optString("name")} (${it.optString("kind")}) · ${if (it.optBoolean("online")) "online" else "offline"}" }
        }.getOrNull()
    }

    Text("FLEET", style = label, color = Sys.dim)
    SysToggle("Join the fleet", when (FleetLive.state) {
        "online" -> "Connected: say \"… on the ${FleetService.kind(ctx)}\" from your other devices"
        "connecting" -> "Connecting…"
        "offline" -> "Offline (${FleetLive.detail ?: "no connection"}): retrying"
        else -> FleetLive.detail ?: "Let Optimus use this device from your other devices"
    }, on) { on = it; p.fleet = it; FleetService.sync(ctx) }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        SysField(name, { name = it }, "This device's name", Modifier.weight(1f))
        SysChip("Rename") { p.deviceName = name.trim(); FleetService.sync(ctx, reconnect = true); tick++ }
    }
    Spacer(Modifier.height(4.dp))
    Text(others?.let { if (it.isEmpty()) "No devices yet." else "Devices: " + it.joinToString("  ·  ") } ?: "Devices: (server not reachable)",
        color = Sys.dim, fontSize = 11.sp)
    Spacer(Modifier.height(10.dp))
}
