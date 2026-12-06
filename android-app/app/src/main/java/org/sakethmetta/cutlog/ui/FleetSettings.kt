package org.sakethmetta.cutlog.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import org.sakethmetta.cutlog.AppVM
import org.sakethmetta.cutlog.FleetLive
import org.sakethmetta.cutlog.FleetService
import org.sakethmetta.cutlog.Repo
import org.sakethmetta.cutlog.objects
import java.net.URLEncoder

/** Settings > Fleet: join the fleet, this device's name, and the button to the fleet page. */
@Composable
fun FleetSettings(vm: AppVM) {
    val ctx = LocalContext.current
    val p = vm.prefs
    var on by remember { mutableStateOf(p.fleet) }
    var name by remember { mutableStateOf(FleetService.deviceName(ctx)) }
    var page by remember { mutableStateOf(false) }

    Text("FLEET", style = label, color = Sys.dim)
    SysToggle("Join the fleet", when (FleetLive.state) {
        "online" -> "Connected: say \"… on the ${FleetService.kind(ctx)}\" from your other devices"
        "connecting" -> "Connecting…"
        "offline" -> "Offline (${FleetLive.detail ?: "no connection"}): retrying"
        else -> FleetLive.detail ?: "Let Optimus use this device from your other devices"
    }, on) { on = it; p.fleet = it; FleetService.sync(ctx) }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        SysField(name, { name = it }, "This device's name", Modifier.weight(1f))
        SysChip("Rename") { p.deviceName = name.trim(); FleetService.sync(ctx, reconnect = true) }
    }
    Spacer(Modifier.height(6.dp))
    SysButton("Open the fleet page", Modifier.fillMaxWidth(), primary = false) { page = true }
    Spacer(Modifier.height(10.dp))
    if (page) FleetPage(onClose = { page = false })
}

/**
 * The fleet page: the kill switch, a device picker with that device's state and one set of controls (media, volume,
 * ring, screen, Do Not Disturb),
 * rename / block / forget, adding a computer or board with a pairing code, routines, and the action log.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FleetPage(onClose: () -> Unit) {
    val ctx = LocalContext.current
    val api = remember { Repo.get(ctx).api }
    val scope = rememberCoroutineScope()
    var tick by remember { mutableIntStateOf(0) }
    var off by remember { mutableStateOf(false) }
    var devices by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var states by remember { mutableStateOf<Map<String, JSONObject>>(emptyMap()) }
    var routines by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var log by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var msg by remember { mutableStateOf<String?>(null) }
    var code by remember { mutableStateOf<String?>(null) }
    var renaming by remember { mutableStateOf<String?>(null) }
    var newName by remember { mutableStateOf("") }
    val me = remember { Repo.get(ctx).prefs.deviceId }
    var picked by remember { mutableStateOf<String?>(me) }
    var menu by remember { mutableStateOf(false) }

    LaunchedEffect(tick) {
        runCatching {
            devices = (api.call("GET", "/api/fleet") as? JSONArray).objects()
            val st = api.call("GET", "/api/fleet/status") as? JSONObject
            off = st?.optBoolean("off") == true
            states = st?.optJSONArray("devices").objects().associateBy { it.optString("device") }
            routines = (api.call("GET", "/api/routines") as? JSONArray).objects()
            log = (api.call("GET", "/api/fleet/log?limit=25") as? JSONArray).objects()
        }.onFailure { msg = "Server not reachable: ${it.message}" }
    }
    fun call(method: String, path: String, body: JSONObject? = null, after: (Any?) -> Unit = {}) = scope.launch {
        runCatching { api.call(method, path, body) }.onSuccess { after(it); tick++ }.onFailure { msg = it.message }
    }
    fun run(dev: JSONObject, tool: String, args: JSONObject) =
        call("POST", "/api/fleet/${enc(dev.optString("id"))}/run", JSONObject().put("tool", tool).put("args", args)) { r ->
            (r as? JSONObject)?.let { msg = "${dev.optString("name")}: ${it.optString("text")}" }
        }

    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Box(Modifier.fillMaxSize().background(Color(0xCC02050C)).padding(16.dp), contentAlignment = Alignment.Center) {
            Panel("Fleet", Modifier.widthIn(max = 560.dp)) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    SysToggle("Fleet on", if (off) "Switched off: every device is cut off and no command runs" else "Devices can be used from each other", !off) {
                        call("POST", "/api/fleet/off", JSONObject().put("off", !it))
                    }
                    msg?.let { Text(it, color = Sys.cyan, fontSize = 12.sp); Spacer(Modifier.height(6.dp)) }

                    Text("DEVICE", style = label, color = Sys.dim)
                    Spacer(Modifier.height(6.dp))
                    if (devices.isEmpty()) Hint("No devices yet.")
                    // One device at a time: picked from the list (this device first), with one set of controls.
                    val d = devices.firstOrNull { it.optString("id") == picked } ?: devices.firstOrNull()
                    if (d != null) {
                        val id = d.optString("id")
                        val s = states[d.optString("name")]
                        val online = d.optBoolean("online")
                        val blocked = d.optBoolean("blocked")
                        val tools = d.optJSONArray("tools")?.let { a -> (0 until a.length()).map { a.optString(it) }.toSet() }
                        fun can(t: String) = tools == null || t in tools
                        Box {
                            SysButton("${d.optString("name")} · ${status(d)}  ▾", Modifier.fillMaxWidth(), primary = false) { menu = true }
                            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                                devices.forEach { o ->
                                    DropdownMenuItem(
                                        text = { Text("${o.optString("name")} · ${o.optString("kind")} · ${status(o)}${if (o.optString("id") == me) " (this device)" else ""}") },
                                        onClick = { picked = o.optString("id"); menu = false; renaming = null },
                                    )
                                }
                            }
                        }
                        Spacer(Modifier.height(4.dp))
                        Text(s?.let { stateLine(it) } ?: if (online) "…" else "offline", color = Sys.dim, fontSize = 12.sp)
                        Spacer(Modifier.height(6.dp))
                        if (online && !blocked) {
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                if (can("media_control")) {
                                    SysChip("⏮ Prev") { run(d, "media_control", JSONObject().put("action", "previous")) }
                                    SysChip("▶ Play") { run(d, "media_control", JSONObject().put("action", "play")) }
                                    SysChip("⏸ Pause") { run(d, "media_control", JSONObject().put("action", "pause")) }
                                    SysChip("⏭ Next") { run(d, "media_control", JSONObject().put("action", "next")) }
                                }
                            }
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                if (can("set_volume")) {
                                    SysChip("Vol −") { run(d, "set_volume", JSONObject().put("level", "down")) }
                                    SysChip("Vol +") { run(d, "set_volume", JSONObject().put("level", "up")) }
                                    val muted = s?.optBoolean("muted") == true
                                    SysChip(if (muted) "Unmute" else "Mute") { run(d, "set_volume", JSONObject().put("level", if (muted) "unmute" else "mute")) }
                                }
                                if (can("ring")) {
                                    val ringing = s?.optBoolean("ringing") == true
                                    SysChip(if (ringing) "Stop ring" else "Ring") { run(d, "ring", JSONObject().put("stop", ringing)) }
                                }
                            }
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                if (can("screen_action")) {
                                    if (d.optString("kind") != "computer") SysChip("Screen on") { run(d, "screen_action", JSONObject().put("action", "wake")) }
                                    SysChip(if (d.optString("kind") == "computer") "Lock" else "Screen off") { run(d, "screen_action", JSONObject().put("action", "lock")) }
                                }
                                if (can("do_not_disturb")) {
                                    val dnd = s?.optBoolean("dnd") == true
                                    SysChip(if (dnd) "DND off" else "DND on") { run(d, "do_not_disturb", JSONObject().put("on", !dnd)) }
                                }
                            }
                        }
                        Spacer(Modifier.height(4.dp))
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            SysChip("Rename") { renaming = id; newName = d.optString("name") }
                            SysChip(if (blocked) "Unblock" else "Block") { call("POST", "/api/fleet/${enc(id)}/block", JSONObject().put("blocked", !blocked)) }
                            SysChip("Forget") { call("DELETE", "/api/fleet/${enc(id)}") { msg = "Forgot ${d.optString("name")}."; picked = null } }
                        }
                        if (renaming == id) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            SysField(newName, { newName = it }, "New name", Modifier.weight(1f))
                            SysChip("Save") { call("PUT", "/api/fleet/${enc(id)}", JSONObject().put("name", newName.trim())); renaming = null }
                        }
                    }
                    Spacer(Modifier.height(10.dp))
                    SysButton("Add a computer or board", Modifier.fillMaxWidth(), primary = false) {
                        call("POST", "/api/fleet/pair-code") { r -> code = (r as? JSONObject)?.optString("code") }
                    }
                    code?.let {
                        Text("Pairing code: $it (10 minutes, one use). On the computer run the Optimus agent's pair step and type this code.",
                            color = Sys.cyan, fontSize = 13.sp)
                    }

                    Spacer(Modifier.height(12.dp))
                    Text("ROUTINES (say the name, or tap)", style = label, color = Sys.dim)
                    Spacer(Modifier.height(6.dp))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        routines.forEach { r ->
                            val name = r.optString("name")
                            val auto = r.optJSONObject("schedule")?.let { " · ${it.optString("time")}" } ?: if (r.has("trigger")) " · auto" else ""
                            SysChip("$name$auto${if (!r.optBoolean("enabled", true)) " (off)" else ""}") {
                                call("POST", "/api/routines/${enc(name)}/run") { x -> msg = (x as? JSONObject)?.optString("reply") }
                            }
                        }
                    }

                    Spacer(Modifier.height(12.dp))
                    Text("RECENT ACTIONS", style = label, color = Sys.dim)
                    log.forEach { l ->
                        Text("${l.optString("at").takeLast(8).take(5)}  ${l.optString("src", "?")} → ${l.optString("dst", "?")}: ${l.optString("tool").replace('_', ' ')}${if (!l.optBoolean("ok")) " (failed: ${l.optString("text").take(60)})" else ""}",
                            color = if (l.optBoolean("ok")) Sys.dim else Sys.warn, fontSize = 11.sp)
                    }
                    Spacer(Modifier.height(12.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        SysButton("Refresh", Modifier.weight(1f), primary = false) { msg = null; tick++ }
                        SysButton("Close", Modifier.weight(1f)) { onClose() }
                    }
                }
            }
        }
    }
}

private fun status(d: JSONObject) = if (d.optBoolean("blocked")) "blocked" else if (d.optBoolean("online")) "online" else "offline"

private fun enc(s: String) = URLEncoder.encode(s, "UTF-8").replace("+", "%20")

/** "64% · charging · Wi-Fi · vol 40% · ▶ Yellow – Coldplay". */
private fun stateLine(s: JSONObject): String {
    if (!s.optBoolean("online")) return "offline"
    s.optString("error").takeIf { it.isNotBlank() }?.let { return it }
    val parts = mutableListOf<String>()
    if (s.has("battery")) parts += "${s.optInt("battery")}%${if (s.optBoolean("charging")) " charging" else ""}"
    s.optString("network").takeIf { it.isNotBlank() }?.let { parts += it }
    if (s.has("volume")) parts += if (s.optBoolean("muted")) "muted" else "vol ${s.optInt("volume")}%"
    if (s.optBoolean("dnd")) parts += "DND"
    s.optJSONObject("playing")?.takeIf { it.has("title") }?.let {
        parts += "${if (it.optString("state") == "playing") "▶" else "⏸"} ${it.optString("title")}${it.optString("artist").takeIf { a -> a.isNotBlank() }?.let { a -> " – $a" } ?: ""}"
    }
    return parts.joinToString(" · ")
}
