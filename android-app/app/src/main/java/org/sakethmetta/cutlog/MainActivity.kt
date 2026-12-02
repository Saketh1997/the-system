package org.sakethmetta.cutlog

import android.Manifest
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.speech.RecognizerIntent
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
import androidx.compose.material.icons.filled.Star
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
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
import org.sakethmetta.cutlog.ui.OptimusScreen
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
    private var draft by mutableStateOf("")
    private var dim by mutableFloatStateOf(0f)

    // Fallback only: Google's dialog, used when the phone has no in-app recognizer. It ends at the first pause.
    private val speech = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val text = r.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull() ?: return@registerForActivityResult
        draft = if (draft.isBlank()) text else "$draft $text"
        if (vm.prefs.autoSend) { vm.askOptimus(draft.trim()); draft = "" }
    }

    // In-app dictation that keeps listening through pauses until the mic is tapped again (Voice.kt).
    private var listening by mutableStateOf(false)
    private val voice by lazy {
        Voice(this, { vm.prefs.lang },
            onText = { draft = it },
            onDone = { text, reason -> if (talk != "off") onTurn(text, reason) else onDictated(text, reason) },
            onListening = { listening = it })
    }
    private val speaker by lazy { Speaker(this) { vm.prefs.lang } }
    private var natural: NaturalSpeaker? = null
    /** The natural voice when it is downloaded and switched on in Settings, else the phone's own voice. */
    private fun talker(): Talker =
        if (vm.prefs.naturalVoice && VoiceModel.installed(this))
            natural ?: NaturalSpeaker(this, { vm.prefs.voiceId }, { vm.prefs.voiceSpeed }).also { natural = it }
        else speaker
    private var current: Talker? = null
    private var wantTalk = false
    private val micPerm = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        if (!ok) vm.toast = "Allow the microphone to talk to Optimus"
        else if (wantTalk) talkListen() else voice.start(draft)
    }

    private fun onDictated(text: String, reason: String) {
        draft = text
        when (reason) {
            "stopped" -> if (vm.prefs.autoSend && text.isNotBlank()) { vm.askOptimus(text.trim()); draft = "" }
            "quiet" -> vm.toast = "Stopped listening after a long pause"
            else -> vm.toast = reason
        }
    }

    // Conversation mode: listen -> send (short spoken answer) -> read it aloud -> listen again, hands free.
    // talk is "off", "listening", "thinking" or "speaking".
    private var talk by mutableStateOf("off")

    private fun hasMic() = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED

    private fun toggleTalk() {
        if (talk != "off") { endTalk(); return }
        if (!voice.available()) { vm.toast = "No speech recognizer on this phone"; return }
        if (voice.listening) voice.cancel()
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        (talker() as? NaturalSpeaker)?.warm() // load the voice model while he talks
        if (hasMic()) talkListen() else { wantTalk = true; micPerm.launch(Manifest.permission.RECORD_AUDIO) }
    }

    private fun talkListen() {
        wantTalk = false
        talk = "listening"
        draft = ""
        voice.start("", turn = true)
    }

    private fun onTurn(text: String, reason: String) {
        when (reason) {
            "turn" -> {
                draft = ""
                if (text.isBlank()) { talkListen(); return }
                talk = "thinking"
                vm.askOptimus(text.trim(), voice = true) { reply ->
                    if (talk == "off") return@askOptimus
                    if (reply.isNullOrBlank()) { talkListen(); return@askOptimus }
                    talk = "speaking"
                    current = talker().also { it.speak(reply) { if (talk == "speaking") talkListen() } }
                }
            }
            "quiet" -> { endTalk(); vm.toast = "Conversation ended after a long pause" }
            "stopped" -> endTalk()
            else -> { endTalk(); vm.toast = reason }
        }
    }

    /** Tap while it speaks: cut the reply and listen. */
    private fun interruptTalk() {
        if (talk == "speaking") { current?.stop(); talkListen() }
    }

    private fun endTalk() {
        talk = "off"
        wantTalk = false
        voice.cancel()
        current?.stop()
        natural?.unload() // give the model's memory back between conversations
        if (!display) window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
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
    }

    override fun onResume() {
        super.onResume()
        vm.refresh()
        runCatching { SyncWorker.kick(this) }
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

    private fun toggleVoice() {
        if (talk != "off") { endTalk(); return }
        if (voice.listening) { voice.stop(); return }
        if (!voice.available()) { dialogVoice(); return }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED) voice.start(draft)
        else micPerm.launch(Manifest.permission.RECORD_AUDIO)
    }

    override fun onPause() {
        super.onPause()
        if (talk != "off") endTalk() else if (voice.listening) voice.stop()
    }

    override fun onDestroy() {
        voice.release()
        speaker.release()
        natural?.release()
        super.onDestroy()
    }

    private fun dialogVoice() {
        val i = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, vm.prefs.lang)
            .putExtra(RecognizerIntent.EXTRA_PROMPT, "Speak to The System")
        try { speech.launch(i) } catch (e: Exception) { vm.toast = "No speech recognizer on this phone" }
    }

    private fun pinWidget() {
        val mgr = getSystemService(AppWidgetManager::class.java)
        if (mgr.isRequestPinAppWidgetSupported) mgr.requestPinAppWidget(ComponentName(this, SystemWidgetReceiver::class.java), null, null)
        else vm.toast = "Long-press the home screen → Widgets → The System"
    }

    private enum class Tab(val title: String, val icon: ImageVector) {
        Status("Status", Icons.Filled.Star), Today("Today", Icons.Filled.Restaurant), Lift("Lift", Icons.Filled.FitnessCenter),
        Optimus("Optimus", Icons.Filled.Forum), Trends("Trends", Icons.AutoMirrored.Filled.ShowChart),
    }

    @Composable
    private fun AppScaffold() {
        var tab by rememberSaveable { mutableStateOf(Tab.Status) }
        var settings by rememberSaveable { mutableStateOf(!vm.prefs.configured) }
        val pending by vm.pending.collectAsState()
        // The header and nav bar are opaque; content is padded by their measured height so nothing sits under them.
        val density = androidx.compose.ui.platform.LocalDensity.current
        var topH by remember { mutableStateOf(112.dp) }
        var bottomH by remember { mutableStateOf(80.dp) }
        Box(Modifier.fillMaxSize()) {
            val pad = PaddingValues(start = 16.dp, end = 16.dp, top = topH + 8.dp, bottom = bottomH + 12.dp)
            when (tab) {
                Tab.Status -> StatusScreen(vm, pad)
                Tab.Today -> TodayScreen(vm, pad) { vm.syncHealth() }
                Tab.Lift -> LiftScreen(vm, pad)
                Tab.Optimus -> OptimusScreen(vm, PaddingValues(top = topH, bottom = bottomH), draft, { draft = it }, listening && talk == "off", ::toggleVoice, talk, ::toggleTalk, ::interruptTalk)
                Tab.Trends -> TrendsScreen(vm, pad)
            }
            TopBar(tab, pending, onSettings = { settings = true }, onHeight = { topH = with(density) { it.toDp() } })
            BottomBar(tab, onHeight = { bottomH = with(density) { it.toDp() } }) { tab = it }
        }
        if (settings) SettingsDialog(
            vm, Health.available(this),
            SettingsActions(
                onHealth = { on -> if (on) hcPerms.launch(Health.PERMS) else vm.prefs.health = false },
                onExport = { export.launch("the-system-${LocalDate.now()}.json") },
                onDisplay = { settings = false; showDisplay(true) },
                onSeeThrough = { seeThrough = it; vm.prefs.seeThrough = it; applySeeThrough() },
                onCalm = { calm = it; vm.prefs.calm = it },
                onAddWidget = { pinWidget() },
                onVoiceTest = { current?.stop(); current = talker().also { it.speak("Hello Saketh. This is Optimus, speaking from the phone. Ready when you are.") {} } },
            ),
        ) { settings = false }
    }

    @Composable
    private fun TopBar(tab: Tab, pending: Int, onSettings: () -> Unit, onHeight: (Int) -> Unit) {
        Column(
            Modifier.fillMaxWidth()
                .onSizeChanged { onHeight(it.height) }
                .background(Sys.void)
                .statusBarsPadding().padding(horizontal = 16.dp, vertical = 8.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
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

    @Composable
    private fun BottomBar(tab: Tab, onHeight: (Int) -> Unit, onTab: (Tab) -> Unit) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.BottomCenter) {
            Row(
                Modifier.fillMaxWidth()
                    .onSizeChanged { onHeight(it.height) }
                    .background(Sys.void)
                    .navigationBarsPadding().padding(horizontal = 10.dp, vertical = 8.dp),
            ) {
                Tab.entries.forEach { t ->
                    val on = t == tab
                    Column(
                        Modifier.weight(1f).clickable { onTab(t) }.padding(vertical = 4.dp)
                            .then(if (on) Modifier.border(1.dp, Sys.edgeDim, androidx.compose.foundation.shape.RoundedCornerShape(3.dp)).background(Color(0x2200B4FF)) else Modifier)
                            .padding(vertical = 6.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Icon(t.icon, t.title, tint = if (on) Sys.cyan else Sys.faint, modifier = Modifier.size(22.dp))
                        Text(t.title.uppercase(), style = label, fontSize = 9.sp, color = if (on) Sys.cyan else Sys.faint)
                    }
                }
            }
        }
    }
}
