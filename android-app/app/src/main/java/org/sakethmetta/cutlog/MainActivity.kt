package org.sakethmetta.cutlog

import android.Manifest
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ShowChart
import androidx.compose.material.icons.filled.ChevronLeft
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.FitnessCenter
import androidx.compose.material.icons.filled.Forum
import androidx.compose.material.icons.filled.Monitor
import androidx.compose.material.icons.filled.Restaurant
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.RecordVoiceOver
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material.icons.filled.Star
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.health.connect.client.PermissionController
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.sakethmetta.cutlog.ui.Backdrop
import org.sakethmetta.cutlog.ui.FleetPage
import org.sakethmetta.cutlog.ui.DingOverlay
import org.sakethmetta.cutlog.ui.DisplayScreen
import org.sakethmetta.cutlog.ui.LiftScreen
import org.sakethmetta.cutlog.ui.SettingsActions
import org.sakethmetta.cutlog.ui.SettingsDialog
import org.sakethmetta.cutlog.ui.StatusScreen
import org.sakethmetta.cutlog.ui.Sys
import org.sakethmetta.cutlog.ui.SystemTheme
import org.sakethmetta.cutlog.ui.ToastBar
import org.sakethmetta.cutlog.ui.TodayScreen
import org.sakethmetta.cutlog.ui.TrendsScreen
import org.sakethmetta.cutlog.ui.label
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale

class MainActivity : ComponentActivity() {
    internal val vm: AppVM by viewModels()
    private var display by mutableStateOf(false)
    private var seeThrough by mutableStateOf(true)
    private var calm by mutableStateOf(false)
    private var dim by mutableFloatStateOf(0f)

    // Settings' "Test voice" speaks here; conversations speak in OptimusService.
    private val speaker by lazy { Speaker(this) { vm.prefs.lang } }
    private var natural: NaturalSpeaker? = null
    /** The natural voice when it is downloaded and switched on in Settings, else the phone's own voice. */
    private fun talker(): Talker =
        if (vm.prefs.naturalVoice && VoiceModel.installed(this))
            natural ?: NaturalSpeaker(this, { vm.prefs.voiceId }, { vm.prefs.voiceSpeed }).also { natural = it }
        else speaker
    private var current: Talker? = null

    // Optimus is voice only and runs in OptimusService (wake word, conversation, screen off). The app starts it.
    private var afterMic: (() -> Unit)? = null
    private val micPerm = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        if (!ok) vm.toast = "Allow the microphone to talk to Optimus"
        else afterMic?.invoke()
        afterMic = null
    }

    private fun hasMic() = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED
    private fun withMic(then: () -> Unit) { if (hasMic()) then() else { afterMic = then; micPerm.launch(Manifest.permission.RECORD_AUDIO) } }

    /** Talk button: start a conversation, or end the one running. */
    private fun toggleTalk() {
        if (OptimusLive.inConversation) { OptimusService.send(this, OptimusService.ACTION_END); return }
        current?.stop()
        withMic { OptimusService.send(this, OptimusService.ACTION_TALK) }
    }

    private fun interruptTalk() = OptimusService.send(this, OptimusService.ACTION_INTERRUPT)

    private fun setWake(on: Boolean) {
        if (!on) { vm.prefs.wakeWord = false; if (OptimusLive.state != "off") OptimusService.send(this, OptimusService.ACTION_WAKE_OFF); return }
        withMic { vm.prefs.wakeWord = true; OptimusService.send(this, OptimusService.ACTION_WAKE_ON) }
    }

    private val hcPerms = registerForActivityResult(PermissionController.createRequestPermissionResultContract()) { granted ->
        if (granted.containsAll(Health.PERMS)) { vm.prefs.health = true; vm.syncHealth() }
        else { vm.prefs.health = false; vm.toast = "Health Connect: permission not granted" }
    }

    private val notifPerm = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    private val export = registerForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri ->
        if (uri == null) return@registerForActivityResult
        lifecycleScope.launch {
            try {
                val data = vm.repo.api.call("GET", "/api/export")?.toString() ?: "{}"
                withContext(Dispatchers.IO) { contentResolver.openOutputStream(uri)?.use { it.write(data.toByteArray()) } }
                vm.toast = "Backup saved"
            } catch (e: Exception) { vm.toast = "Backup failed: ${e.message}" }
        }
    }

    private val face = registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) vm.toast = if (OptimusFace.save(this, uri)) "Popup picture set" else "Couldn't read that picture"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        seeThrough = vm.prefs.seeThrough
        calm = vm.prefs.calm
        applySeeThrough()
        Notify.channel(this)
        CrashReport.install(this)
        lifecycleScope.launch { CrashReport.send(this@MainActivity, vm.repo.api) }
        runCatching { SyncWorker.schedule(this) }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            notifPerm.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        display = vm.prefs.displayOnStart || intent?.getBooleanExtra("display", false) == true

        setContent {
            SystemTheme { androidx.compose.runtime.CompositionLocalProvider(org.sakethmetta.cutlog.ui.LocalCalm provides calm) {
                Backdrop(seeThrough, dim = if (display) dim else 0f) {
                    if (display) {
                        BackHandler { showDisplay(false) }
                        DisplayScreen(vm, onExit = { showDisplay(false) }, nightDim = { dim = it })
                    } else {
                        AppScaffold()
                    }
                    DingOverlay(vm.ding) { vm.ding = null }
                    ToastBar(vm.toast) { vm.toast = null }
                }
            } }
        }
        if (display) showDisplay(true)
        talkFrom(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        talkFrom(intent)
    }

    /** Opened by the assistant gesture when Android wouldn't start Optimus from the background. */
    private fun talkFrom(i: Intent?) {
        if (i?.getBooleanExtra(EXTRA_TALK, false) != true) return
        i.removeExtra(EXTRA_TALK)
        if (!OptimusLive.inConversation) withMic { OptimusService.send(this, OptimusService.ACTION_TALK) }
    }

    override fun onResume() {
        super.onResume()
        vm.refresh()
        runCatching { SyncWorker.kick(this) }
        if (vm.prefs.wakeWord && OptimusLive.state == "off" && hasMic()) OptimusService.send(this, OptimusService.ACTION_WAKE_ON)
        if (vm.prefs.fleet && FleetLive.state == "off") FleetService.sync(this)
        Updater.resumed(this)
    }

    private fun applySeeThrough() {
        if (seeThrough) window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WALLPAPER)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_SHOW_WALLPAPER)
    }

    private fun showDisplay(on: Boolean) {
        display = on
        val c = WindowCompat.getInsetsController(window, window.decorView)
        if (on) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            c.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            c.show(WindowInsetsCompat.Type.systemBars())
            dim = 0f
        }
    }

    override fun onDestroy() {
        speaker.release()
        natural?.release()
        super.onDestroy()
    }

    private fun pinWidget() {
        val mgr = getSystemService(AppWidgetManager::class.java)
        if (mgr.isRequestPinAppWidgetSupported) mgr.requestPinAppWidget(ComponentName(this, SystemWidgetReceiver::class.java), null, null)
        else vm.toast = "Long-press the home screen → Widgets → The System"
    }

    private enum class Tab(val title: String, val icon: ImageVector) {
        Status("Status", Icons.Filled.Star), Today("Today", Icons.Filled.Restaurant), Lift("Lift", Icons.Filled.FitnessCenter),
        Trends("Trends", Icons.AutoMirrored.Filled.ShowChart),
    }

    @Composable
    private fun AppScaffold() {
        var tab by rememberSaveable { mutableStateOf(Tab.Status) }
        var settings by rememberSaveable { mutableStateOf(!vm.prefs.configured) }
        var wakeOn by remember { mutableStateOf(vm.prefs.wakeWord) }
        // A finished Optimus turn (in the service): reload messages and today's log, show the XP popup.
        LaunchedEffect(OptimusLive.turns) { if (OptimusLive.turns > 0) vm.afterOptimus(OptimusLive.lastDing.also { OptimusLive.lastDing = null }) }
        LaunchedEffect(OptimusLive.error) { OptimusLive.error?.let { vm.toast = it; OptimusLive.error = null } }
        val pending by vm.pending.collectAsState()
        // The header and nav bar are opaque; content is padded by their measured height so nothing sits under them.
        val density = androidx.compose.ui.platform.LocalDensity.current
        var topH by remember { mutableStateOf(112.dp) }
        var fleet by rememberSaveable { mutableStateOf(false) }
        // System is the main page; the others are behind the menu (☰). No chat page: Optimus is heard, and what he
        // says shows in his popup (or, without "Display over other apps", in the card at the bottom here).
        Box(Modifier.fillMaxSize()) {
            val pad = PaddingValues(start = 16.dp, end = 16.dp, top = topH + 8.dp, bottom = 100.dp)
            when (tab) {
                Tab.Status -> StatusScreen(vm, pad)
                Tab.Today -> TodayScreen(vm, pad) { vm.syncHealth() }
                Tab.Lift -> LiftScreen(vm, pad)
                Tab.Trends -> TrendsScreen(vm, pad)
            }
            TopBar(tab, pending, onSettings = { settings = true }, onTab = { tab = it }, onFleet = { fleet = true }, onHeight = { topH = with(density) { it.toDp() } })
            ReplyCard()
            TalkButton(OptimusLive.state, ::toggleTalk, ::interruptTalk)
        }
        if (fleet) FleetPage { fleet = false }
        if (settings) SettingsDialog(
            vm, Health.available(this),
            SettingsActions(
                onHealth = { on -> if (on) hcPerms.launch(Health.PERMS) else vm.prefs.health = false },
                onExport = { export.launch("the-system-${LocalDate.now()}.json") },
                onDisplay = { settings = false; showDisplay(true) },
                onSeeThrough = { seeThrough = it; vm.prefs.seeThrough = it; applySeeThrough() },
                onCalm = { calm = it; vm.prefs.calm = it },
                onAddWidget = { pinWidget() },
                onPickFace = { face.launch(androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                onVoiceTest = { current?.stop(); current = talker().also { it.speak("Hello Saketh. This is Optimus, speaking from the phone. Ready when you are.") {} } },
                wakeOn = wakeOn,
                onWake = { wakeOn = it; setWake(it) },
            ),
        ) { settings = false }
    }

    @Composable
    private fun TopBar(tab: Tab, pending: Int, onSettings: () -> Unit, onTab: (Tab) -> Unit, onFleet: () -> Unit, onHeight: (Int) -> Unit) {
        var menu by remember { mutableStateOf(false) }
        Column(
            Modifier.fillMaxWidth()
                .onSizeChanged { onHeight(it.height) }
                .background(Sys.void)
                .statusBarsPadding().padding(horizontal = 16.dp, vertical = 8.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box {
                    Icon(Icons.Filled.Menu, "Menu", tint = Sys.cyan, modifier = Modifier.size(26.dp).clickable { menu = true })
                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, modifier = Modifier.background(Sys.void)) {
                        Tab.entries.forEach { t ->
                            DropdownMenuItem(
                                text = { Text(t.title.uppercase(), style = label, color = if (t == tab) Sys.cyan else Sys.text) },
                                leadingIcon = { Icon(t.icon, null, tint = if (t == tab) Sys.cyan else Sys.dim) },
                                onClick = { menu = false; onTab(t) },
                            )
                        }
                        DropdownMenuItem(
                            text = { Text("FLEET", style = label, color = Sys.text) },
                            leadingIcon = { Icon(Icons.Filled.Monitor, null, tint = Sys.dim) },
                            onClick = { menu = false; onFleet() },
                        )
                    }
                }
                Spacer(Modifier.width(12.dp))
                Text("[ THE SYSTEM ]", style = label, color = Sys.cyan)
                Spacer(Modifier.width(10.dp))
                Box(Modifier.size(7.dp).background(if (vm.offline) Sys.warn else Sys.good, CircleShape))
                if (vm.offline || pending > 0) {
                    Spacer(Modifier.width(6.dp))
                    Text(if (pending > 0) "OFFLINE · $pending QUEUED" else "OFFLINE", style = label, color = Sys.warn, fontSize = 10.sp)
                }
                Spacer(Modifier.weight(1f))
                Icon(Icons.Filled.Monitor, "Display mode", tint = Sys.dim, modifier = Modifier.size(22.dp).clickable { showDisplay(true) })
                Spacer(Modifier.width(16.dp))
                Icon(Icons.Filled.Settings, "Settings", tint = Sys.dim, modifier = Modifier.size(22.dp).clickable(onClick = onSettings))
            }
            Spacer(Modifier.height(8.dp))
            // Optimus always logs to today, so it has no day picker.
            if (tab != Tab.Status && tab != Tab.Trends) {
                val isToday = vm.date == vm.today
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Filled.ChevronLeft, "Previous day", tint = Sys.cyan, modifier = Modifier.size(32.dp).clickable { vm.shiftDate(-1) })
                    Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text((if (isToday) "TODAY · " else "") + LocalDate.parse(vm.date).format(DateTimeFormatter.ofPattern("EEE, MMM d", Locale.US)).uppercase(),
                            style = label, color = Sys.text, fontSize = 13.sp)
                        if (!isToday) Text("BACK TO TODAY", style = label, color = Sys.electric, fontSize = 10.sp, modifier = Modifier.clickable { vm.goTo(vm.today) })
                    }
                    Icon(Icons.Filled.ChevronRight, "Next day", tint = if (isToday) Sys.faint else Sys.cyan,
                        modifier = Modifier.size(32.dp).clickable(enabled = !isToday) { vm.shiftDate(1) })
                }
            } else {
                Text(tab.title.uppercase(), style = label, color = Sys.text, fontSize = 18.sp)
            }
        }
    }

    /** Talk to Optimus from any page: tap to start or end; while he speaks, tap to cut him short. */
    @Composable
    private fun TalkButton(state: String, onTalk: () -> Unit, onInterrupt: () -> Unit) {
        Box(Modifier.fillMaxSize().navigationBarsPadding().padding(20.dp), contentAlignment = Alignment.BottomEnd) {
            val active = OptimusLive.inConversation
            Box(
                Modifier.size(62.dp)
                    .background(if (active) Color(0x5500B4FF) else Color(0xEE0A1626), CircleShape)
                    .border(1.dp, if (active) Sys.cyan else Sys.edgeDim, CircleShape)
                    .clickable { if (state == "speaking") onInterrupt() else onTalk() },
                contentAlignment = Alignment.Center,
            ) {
                Icon(if (state == "speaking") Icons.Filled.RecordVoiceOver else Icons.Filled.Mic, "Talk to Optimus", tint = Sys.cyan, modifier = Modifier.size(28.dp))
            }
        }
    }

    /** What Optimus hears and says, at the bottom of the app, only when his popup can't be drawn over apps. */
    @Composable
    private fun ReplyCard() {
        if (!OptimusLive.inConversation || android.provider.Settings.canDrawOverlays(this)) return
        val text = when (OptimusLive.state) {
            "speaking" -> OptimusLive.reply
            "thinking" -> "Thinking…"
            else -> OptimusLive.heard.ifBlank { "Listening…" }
        }
        Box(Modifier.fillMaxSize().navigationBarsPadding().padding(start = 16.dp, end = 96.dp, bottom = 20.dp), contentAlignment = Alignment.BottomStart) {
            Text(text, color = Sys.text, fontSize = 14.sp,
                modifier = Modifier.background(Color(0xF00A1626), androidx.compose.foundation.shape.RoundedCornerShape(16.dp))
                    .border(1.dp, Sys.edgeDim, androidx.compose.foundation.shape.RoundedCornerShape(16.dp)).padding(12.dp))
        }
    }

    companion object { const val EXTRA_TALK = "optimus_talk" }
}
