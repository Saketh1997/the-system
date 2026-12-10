package org.sakethmetta.cutlog.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.delay
import org.sakethmetta.cutlog.AppVM
import org.sakethmetta.cutlog.Ding
import org.sakethmetta.cutlog.VoiceModel
import androidx.lifecycle.viewModelScope
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.ui.platform.LocalContext

/** The "[ LEVEL UP ]" / "[ DING! ]" System window. */
@Composable
fun DingOverlay(d: Ding?, onDone: () -> Unit) {
    LaunchedEffect(d) { if (d != null) { delay(2600L + d.lines.size * 900L); onDone() } }
    val calm = LocalCalm.current
    AnimatedVisibility(d != null,
        enter = if (calm) androidx.compose.animation.EnterTransition.None else fadeIn() + scaleIn(initialScale = 0.85f),
        exit = if (calm) androidx.compose.animation.ExitTransition.None else fadeOut() + scaleOut(targetScale = 1.05f)) {
        val shown = remember(d) { d } ?: return@AnimatedVisibility
        Box(Modifier.fillMaxSize().background(Color(0x99000814)).clickable { onDone() }, contentAlignment = Alignment.Center) {
            Panel(modifier = Modifier.widthIn(max = 420.dp).padding(28.dp), accent = if (shown.big) Sys.cyan else Sys.electric) {
                Text(shown.title, style = label, color = Sys.cyan, fontSize = if (shown.big) 18.sp else 14.sp,
                    textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
                Spacer(Modifier.height(12.dp))
                shown.lines.forEach {
                    Text(it, color = Sys.text, fontSize = if (shown.big) 16.sp else 14.sp, style = if (it.first().isLetter() && shown.big) monoNum else monoNum.copy(fontWeight = null),
                        textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp))
                }
            }
        }
    }
}

@Composable
fun ToastBar(msg: String?, onDone: () -> Unit) {
    LaunchedEffect(msg) { if (msg != null) { delay(3500); onDone() } }
    Box(Modifier.fillMaxSize().navigationBarsPadding().padding(bottom = 90.dp, start = 16.dp, end = 16.dp), contentAlignment = Alignment.BottomCenter) {
        val calm = LocalCalm.current
        AnimatedVisibility(msg != null,
            enter = if (calm) androidx.compose.animation.EnterTransition.None else slideInVertically { it } + fadeIn(),
            exit = if (calm) androidx.compose.animation.ExitTransition.None else slideOutVertically { it } + fadeOut()) {
            val shown = remember(msg) { msg } ?: return@AnimatedVisibility
            Panel(modifier = Modifier.clickable { onDone() }) { Text(shown, color = Sys.text, fontSize = 13.sp) }
        }
    }
}

@Composable
fun SysToggle(text: String, sub: String?, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().clickable { onChange(!checked) }.padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(text, color = Sys.text, fontSize = 14.sp)
            if (sub != null) Text(sub, color = Sys.dim, fontSize = 11.sp)
        }
        Switch(checked, onChange, colors = SwitchDefaults.colors(
            checkedThumbColor = Sys.cyan, checkedTrackColor = Color(0x6600B4FF), uncheckedThumbColor = Sys.faint,
            uncheckedTrackColor = Color(0x22061A33), uncheckedBorderColor = Sys.edgeDim, checkedBorderColor = Sys.cyan,
        ))
    }
}

data class SettingsActions(
    val onHealth: (Boolean) -> Unit,
    val onExport: () -> Unit,
    val onDisplay: () -> Unit,
    val onSeeThrough: (Boolean) -> Unit,
    val onCalm: (Boolean) -> Unit = {},
    val onAddWidget: () -> Unit,
    val onVoiceTest: () -> Unit = {},
    val onPickFace: () -> Unit = {},
    val wakeOn: Boolean = false,
    val onWake: (Boolean) -> Unit = {},
)

/** Conversation voice: download the natural voice once, pick a voice and speed. Saved as soon as it is changed. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun NaturalVoiceSettings(vm: AppVM, onTest: () -> Unit) {
    val ctx = LocalContext.current
    val p = vm.prefs
    var installed by remember { mutableStateOf(VoiceModel.installed(ctx)) }
    var on by remember { mutableStateOf(p.naturalVoice) }
    var voice by remember { mutableIntStateOf(p.voiceId) }
    var speed by remember { mutableFloatStateOf(p.voiceSpeed) }
    val progress = VoiceModel.progress
    Text("CONVERSATION VOICE", style = label, color = Sys.dim)
    Spacer(Modifier.height(6.dp))
    var robot by remember { mutableStateOf(p.robotVoice) }
    SysToggle("Robot voice (from the server)", "Optimus's own voice, made on machinegun. Off or offline = the voice below", robot) { robot = it; p.robotVoice = it }
    Spacer(Modifier.height(6.dp))
    OptimusVolume(onTest)
    Spacer(Modifier.height(6.dp))
    if (!installed) {
        Text("Natural voice (Supertonic 3) runs on the phone, offline. One download of 129 MB; it uses about 145 MB of storage. Until then the phone's own voice is used.",
            color = Sys.dim, fontSize = 12.sp)
        Spacer(Modifier.height(6.dp))
        if (progress != null) Text(progress, style = label, color = Sys.cyan)
        else SysButton("Download natural voice (129 MB)", Modifier.fillMaxWidth(), primary = false) {
            VoiceModel.download(ctx, vm.viewModelScope) { msg -> vm.toast = msg; installed = VoiceModel.installed(ctx) }
        }
    } else {
        SysToggle("Natural voice (Supertonic 3)", "Off = the phone's own voice", on) { on = it; p.naturalVoice = it }
        if (on) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                VoiceModel.VOICES.forEach { (id, name) -> SysChip(name, selected = voice == id) { voice = id; p.voiceId = id } }
            }
            Spacer(Modifier.height(6.dp))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                listOf(1.0f to "Slower", 1.1f to "Normal", 1.25f to "Faster").forEach { (v, n) ->
                    SysChip(n, selected = kotlin.math.abs(speed - v) < 0.01f) { speed = v; p.voiceSpeed = v }
                }
            }
        }
        Spacer(Modifier.height(6.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SysButton("Test voice", Modifier.weight(1f), primary = false) { onTest() }
            SysButton("Remove download", Modifier.weight(1f), primary = false) { VoiceModel.delete(ctx); installed = false }
        }
    }
}

/** Wake word sensitivity and the Bluetooth headset mic. Saved at once; a running wake word restarts with them. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun OptimusVoiceSettings(vm: AppVM) {
    val ctx = LocalContext.current
    val p = vm.prefs
    var level by remember { mutableStateOf(p.wakeLevel) }
    var mic by remember { mutableStateOf(p.headsetMic) }
    var wakeHs by remember { mutableStateOf(p.headsetWake) }
    var over by remember { mutableStateOf(p.overWord) }
    val restart = { if (org.sakethmetta.cutlog.OptimusLive.state == "wake") org.sakethmetta.cutlog.OptimusService.send(ctx, org.sakethmetta.cutlog.OptimusService.ACTION_WAKE_RESTART) }
    Spacer(Modifier.height(4.dp))
    Text("OPTIMUS WAKE WORD", style = label, color = Sys.dim)
    Spacer(Modifier.height(6.dp))
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        org.sakethmetta.cutlog.WakeWord.Level.entries.forEach { l -> SysChip(l.label, selected = level == l) { level = l; p.wakeLevel = l; restart() } }
    }
    Text("Strict wakes less often by mistake; Very sensitive hears you from across the room. Turn the wake word on in the Optimus tab.",
        color = Sys.dim, fontSize = 11.sp)
    WakeMeter()
    Spacer(Modifier.height(6.dp))
    // Android 12+: "Nearby devices" lets Optimus use Bluetooth voice recognition instead of call mode, so the
    // headset's assistant gesture keeps working during and after a conversation.
    var btTick by remember { mutableStateOf(0) }
    val btAsk = androidx.activity.compose.rememberLauncherForActivityResult(androidx.activity.result.contract.ActivityResultContracts.RequestPermission()) { btTick++ }
    val btOk = remember(btTick) { android.os.Build.VERSION.SDK_INT < 31 ||
        ctx.checkSelfPermission(android.Manifest.permission.BLUETOOTH_CONNECT) == android.content.pm.PackageManager.PERMISSION_GRANTED }
    SysToggle("Bluetooth headset mic", "In a conversation, hear you through a connected headset (call-quality sound, music pauses until it ends).", mic) {
        mic = it; p.headsetMic = it
        if (it && !btOk) btAsk.launch(android.Manifest.permission.BLUETOOTH_CONNECT)
    }
    if (mic && !btOk) SysToggle("Headset button during conversations", "Off: the headset goes into call mode and its assistant button stops working. Tap to allow Nearby devices.", false) {
        btAsk.launch(android.Manifest.permission.BLUETOOTH_CONNECT)
    }
    Spacer(Modifier.height(6.dp))
    Text("WAKE WORD BATTERY", style = label, color = Sys.dim)
    var night by remember { mutableStateOf(p.wakeNight) }
    var from by remember { mutableStateOf(p.wakeNightFrom) }
    var to by remember { mutableStateOf(p.wakeNightTo) }
    var low by remember { mutableStateOf(p.wakeLowBattery) }
    var charging by remember { mutableStateOf(p.wakeOnlyCharging) }
    val duty = org.sakethmetta.cutlog.WakeWord.duty
    Text(if (duty > 0f) "The listening model ran ${"%.0f".format(duty * 100)}% of the time (it only runs while there is sound)."
        else "The listening model only runs while there is sound.", color = Sys.dim, fontSize = 11.sp)
    org.sakethmetta.cutlog.OptimusLive.paused?.let { Text("Paused now: $it", color = Sys.dim, fontSize = 11.sp) }
    SysToggle("Pause at night", "No listening from $from:00 to $to:00", night) { night = it; p.wakeNight = it; restart() }
    if (night) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf(21, 22, 23, 0).forEach { h -> SysChip("from $h:00", selected = from == h) { from = h; p.wakeNightFrom = h; restart() } }
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf(5, 6, 7, 8, 9).forEach { h -> SysChip("to $h:00", selected = to == h) { to = h; p.wakeNightTo = h; restart() } }
        }
    }
    SysToggle("Pause on low battery", "Under 20% or with Battery Saver on (not while charging)", low) { low = it; p.wakeLowBattery = it; restart() }
    SysToggle("Only while charging", "Listen for \"Optimus\" only when plugged in; the talk button always works", charging) { charging = it; p.wakeOnlyCharging = it; restart() }
    SysToggle("Say \"over\" to send", "End a sentence with \"over\": it is sent at once, and Optimus stops listening after the reply", over) { over = it; p.overWord = it }
    if (mic) SysToggle("Wake word through the headset", "Hears \"Optimus\" from the headset too, but keeps it in call mode all the time: music stays at call quality and the headset battery drains faster.", wakeHs) { wakeHs = it; p.headsetWake = it; restart() }
}

/**
 * The popup over other apps, its picture, and Optimus as the phone's assistant. The two switches live in Android
 * Settings; these rows show whether they are on and open the right page (re-checked when the app comes back).
 */
@Composable
private fun OptimusPopupSettings(onPickFace: () -> Unit) {
    val ctx = LocalContext.current
    var tick by remember { mutableStateOf(0) }
    androidx.lifecycle.compose.LifecycleResumeEffect(Unit) { tick++; onPauseOrDispose {} }
    val overlay = remember(tick) { android.provider.Settings.canDrawOverlays(ctx) }
    val assistant = remember(tick) {
        val r = ctx.getSystemService(android.app.role.RoleManager::class.java)
        r != null && r.isRoleHeld(android.app.role.RoleManager.ROLE_ASSISTANT)
    }
    val open = { action: String, pkg: Boolean ->
        val i = android.content.Intent(action).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        if (pkg) i.data = android.net.Uri.parse("package:${ctx.packageName}")
        runCatching { ctx.startActivity(i) }.onFailure {
            ctx.startActivity(android.content.Intent(android.provider.Settings.ACTION_SETTINGS).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
        }
        Unit
    }
    Spacer(Modifier.height(6.dp))
    Text("OPTIMUS POPUP", style = label, color = Sys.dim)
    SysToggle("Popup over other apps", if (overlay) "A small card shows while Optimus listens and talks" else "Off: tap to allow \"Display over other apps\" for The System", overlay) {
        open(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION, true)
    }
    SysToggle("Optimus as phone assistant", if (assistant) "Hold power/home or swipe up from a corner to talk" else "Off: tap, then pick The System as the digital assistant app", assistant) {
        open(android.provider.Settings.ACTION_VOICE_INPUT_SETTINGS, false)
    }
    Spacer(Modifier.height(4.dp))
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        SysButton("Popup picture", Modifier.weight(1f), primary = false) { onPickFace() }
        SysButton("Default picture", Modifier.weight(1f), primary = false) { org.sakethmetta.cutlog.OptimusFace.clear(ctx) }
    }
    Spacer(Modifier.height(8.dp))
}

/**
 * What Optimus may do on the phone. Runtime permissions are asked here in one go; notification access, screen
 * control and all files access are switches in Android Settings (rows open them). Sideloaded apps on Android 13+
 * must first get "Allow restricted settings" (App info > menu) before the first two can be turned on.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun OptimusPhoneSettings(vm: AppVM) {
    val ctx = LocalContext.current
    val p = vm.prefs
    var tick by remember { mutableStateOf(0) }
    androidx.lifecycle.compose.LifecycleResumeEffect(Unit) { tick++; onPauseOrDispose {} }
    val runtime = buildList {
        addAll(listOf(android.Manifest.permission.CALL_PHONE, android.Manifest.permission.READ_CONTACTS, android.Manifest.permission.READ_CALENDAR,
            android.Manifest.permission.WRITE_CALENDAR, android.Manifest.permission.READ_SMS))
        if (android.os.Build.VERSION.SDK_INT >= 33) addAll(listOf(android.Manifest.permission.READ_MEDIA_IMAGES, android.Manifest.permission.READ_MEDIA_VIDEO, android.Manifest.permission.READ_MEDIA_AUDIO))
        else add(android.Manifest.permission.READ_EXTERNAL_STORAGE)
    }
    val ask = androidx.activity.compose.rememberLauncherForActivityResult(androidx.activity.result.contract.ActivityResultContracts.RequestMultiplePermissions()) { tick++ }
    val granted = remember(tick) { runtime.count { ctx.checkSelfPermission(it) == android.content.pm.PackageManager.PERMISSION_GRANTED } }
    val listener = remember(tick) { org.sakethmetta.cutlog.OptimusNotifications.enabled(ctx) }
    val screen = remember(tick) {
        (android.provider.Settings.Secure.getString(ctx.contentResolver, android.provider.Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: "").contains(ctx.packageName)
    }
    val files = remember(tick) { android.os.Build.VERSION.SDK_INT >= 30 && runCatching { android.os.Environment.isExternalStorageManager() }.getOrDefault(false) }
    val open = { action: String, pkg: Boolean ->
        val i = android.content.Intent(action).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        if (pkg) i.data = android.net.Uri.parse("package:${ctx.packageName}")
        runCatching { ctx.startActivity(i) }
        Unit
    }
    var cal by remember { mutableStateOf(p.calendar) }
    val notes = remember { org.sakethmetta.cutlog.PhoneActions.notesApps(ctx) }
    var note by remember { mutableStateOf(org.sakethmetta.cutlog.PhoneActions.notesApp(ctx, p.notesApp) ?: "") }

    Text("OPTIMUS PHONE ACCESS", style = label, color = Sys.dim)
    SysToggle("Calls, contacts, calendar, SMS, media", "$granted of ${runtime.size} allowed${if (granted < runtime.size) ": tap to allow" else ""}", granted == runtime.size) {
        ask.launch(runtime.toTypedArray())
    }
    SysToggle("Messages and music control", if (listener) "Reads chat notifications and their reply button; controls one app's player" else "Off: tap, then turn on \"Optimus messages\"", listener) {
        open(android.provider.Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS, false)
    }
    SysToggle("Screen control", if (screen) "Home (closes the app on screen), Back, Recents, lock" else "Off: tap, then Installed apps > \"Optimus screen control\"", screen) {
        open(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS, false)
    }
    SysToggle("All files access", if (files) "Finds documents and PDFs, not only photos and music" else "Off: tap to let Optimus search documents", files) {
        open(android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, true)
    }
    if (!listener || !screen) Text("If Android greys out a switch (\"restricted setting\"): App info for The System > ⋮ menu > Allow restricted settings, then try again.",
        color = Sys.dim, fontSize = 11.sp)
    Spacer(Modifier.height(8.dp))
    Text("DEFAULT CALENDAR (say \"on Outlook\" or \"on Notion\" to use another)", style = label, color = Sys.dim)
    Spacer(Modifier.height(6.dp))
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        listOf("google" to "Google", "outlook" to "Outlook", "notion" to "Notion").forEach { (k, n) -> SysChip(n, selected = cal == k) { cal = k; p.calendar = k } }
    }
    Spacer(Modifier.height(8.dp))
    Text("NOTES APP", style = label, color = Sys.dim)
    Spacer(Modifier.height(6.dp))
    if (notes.isEmpty()) Text("No notes app found on the phone.", color = Sys.dim, fontSize = 11.sp)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        notes.forEach { (pkg, name) -> SysChip(name, selected = note == pkg) { note = pkg; p.notesApp = pkg } }
    }
    Spacer(Modifier.height(10.dp))
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsDialog(vm: AppVM, healthAvailable: Boolean, actions: SettingsActions, onClose: () -> Unit) {
    val p = vm.prefs
    var server by remember { mutableStateOf(p.server) }
    var token by remember { mutableStateOf(p.token) }
    var lang by remember { mutableStateOf(p.lang) }
    var see by remember { mutableStateOf(p.seeThrough) }
    var calm by remember { mutableStateOf(p.calm) }
    var disp by remember { mutableStateOf(p.displayOnStart) }
    var health by remember { mutableStateOf(p.health) }
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Box(Modifier.fillMaxSize().background(Color(0xCC02050C)).padding(16.dp), contentAlignment = Alignment.Center) {
            Panel("Settings", Modifier.widthIn(max = 520.dp)) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    SysField(server, { server = it }, "Server address", Modifier.fillMaxWidth())
                    Spacer(Modifier.height(6.dp))
                    SysField(token, { token = it }, "Server token", Modifier.fillMaxWidth(), password = true)
                    Spacer(Modifier.height(12.dp))
                    Text("VOICE LANGUAGE", style = label, color = Sys.dim)
                    Spacer(Modifier.height(6.dp))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("en-US" to "English (US)", "en-IN" to "English (India)", "en-GB" to "English (UK)").forEach { (k, n) ->
                            SysChip(n, selected = lang == k) { lang = k }
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                    var wake by remember { mutableStateOf(actions.wakeOn) }
                    SysToggle("Wake word \"Optimus\"", "Listens for its name, also with the screen off", wake) { wake = it; actions.onWake(it) }
                    NaturalVoiceSettings(vm, actions.onVoiceTest)
                    Spacer(Modifier.height(8.dp))
                    OptimusVoiceSettings(vm)
                    OptimusPopupSettings(actions.onPickFace)
                    OptimusPhoneSettings(vm)
                    FleetSettings(vm)
                    SysToggle("See-through", "Show your wallpaper behind the System windows", see) { see = it; actions.onSeeThrough(it) }
                    SysToggle("Calm mode", "No animation: popups and messages appear and go without moving", calm) { calm = it; actions.onCalm(it) }
                    SysToggle("Open in display mode", "For a spare phone used as an always-on status screen", disp) { disp = it }
                    SysToggle(
                        "Health Connect",
                        if (healthAvailable) "Fill steps, sleep, runs, cardio and weight from your phone or watch" else "Health Connect isn't installed on this phone",
                        health,
                    ) { if (healthAvailable) { health = it; actions.onHealth(it) } }
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        SysButton("Display mode", Modifier.weight(1f), primary = false) { actions.onDisplay() }
                        SysButton("Add widget", Modifier.weight(1f), primary = false) { actions.onAddWidget() }
                    }
                    Spacer(Modifier.height(8.dp))
                    SysButton("Download backup (JSON)", Modifier.fillMaxWidth(), primary = false) { actions.onExport() }
                    Spacer(Modifier.height(12.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        SysButton("Cancel", Modifier.weight(1f), primary = false) { onClose() }
                        SysButton("Save", Modifier.weight(1f)) {
                            p.server = server; p.token = token; p.lang = lang; p.displayOnStart = disp
                            onClose(); vm.refresh()
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    Hint("The System ${org.sakethmetta.cutlog.BuildConfig.VERSION_NAME} · writes made offline are kept and sent when you're back online.")
                }
            }
        }
    }
}

/**
 * Live mic meter for tuning the wake word: how loud the mic hears you, whether the keyword model is running, and
 * when it last heard "Optimus". Only moves while the wake word is listening.
 */
@Composable
private fun WakeMeter() {
    var lvl by remember { mutableStateOf(0f) }
    var open by remember { mutableStateOf(false) }
    var last by remember { mutableStateOf(0L) }
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    androidx.compose.runtime.LaunchedEffect(Unit) {
        while (true) {
            lvl = org.sakethmetta.cutlog.WakeWord.micLevel
            open = org.sakethmetta.cutlog.WakeWord.gateOpen
            last = org.sakethmetta.cutlog.WakeWord.lastWake
            now = System.currentTimeMillis()
            kotlinx.coroutines.delay(150)
        }
    }
    val on = org.sakethmetta.cutlog.OptimusLive.state == "wake"
    // -70 dBFS (silence) .. -10 dBFS (shouting next to the phone) across the bar.
    val db = if (lvl > 0f) 20f * kotlin.math.log10(lvl) else -90f
    val frac = ((db + 70f) / 60f).coerceIn(0f, 1f)
    Spacer(Modifier.height(6.dp))
    Box(Modifier.fillMaxWidth().height(8.dp).background(Color(0x33061A33))) {
        Box(Modifier.fillMaxWidth(frac).height(8.dp).background(if (open) Sys.cyan else Sys.dim))
    }
    val heard = if (last > 0L && now - last < 4000) "  ·  heard \"Optimus\"!" else ""
    Text(if (heard.isNotEmpty() && !on) "Heard \"Optimus\"!" else if (!on) "Mic meter: turn the wake word on to see how loud you reach the phone."
        else "Mic ${"%.0f".format(db)} dB  ·  ${if (open) "model listening" else "quiet, model asleep"}$heard",
        color = if (heard.isNotEmpty()) Sys.cyan else Sys.dim, fontSize = 11.sp)
}

/** Optimus's voice volume: the accessibility volume, apart from music. Changing it needs the app's accessibility
 *  service on (Android's rule); without it Android plays his voice on the media volume and this row says so. */
@Composable
private fun OptimusVolume(onTest: () -> Unit) {
    val ctx = LocalContext.current
    val am = remember { ctx.getSystemService(android.media.AudioManager::class.java) }
    val stream = android.media.AudioManager.STREAM_ACCESSIBILITY
    val max = remember { am.getStreamMaxVolume(stream) }
    var vol by remember { mutableIntStateOf(am.getStreamVolume(stream)) }
    var note by remember { mutableStateOf<String?>(null) }
    fun set(v: Int) {
        runCatching { am.setStreamVolume(stream, v.coerceIn(0, max), 0) }
        vol = am.getStreamVolume(stream)
        note = if (vol != v.coerceIn(0, max)) "Turn on The System's accessibility service to set this; until then Optimus uses the media volume." else null
        onTest()
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text("Optimus voice volume  $vol / $max", color = Sys.dim, fontSize = 13.sp, modifier = Modifier.weight(1f))
        SysButton("−", primary = false) { set(vol - 1) }
        Spacer(Modifier.width(6.dp))
        SysButton("+", primary = false) { set(vol + 1) }
    }
    note?.let { Text(it, color = Sys.dim, fontSize = 12.sp) }
}
