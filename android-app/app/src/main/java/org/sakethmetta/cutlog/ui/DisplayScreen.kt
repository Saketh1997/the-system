package org.sakethmetta.cutlog.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import org.json.JSONObject
import org.sakethmetta.cutlog.AppVM
import org.sakethmetta.cutlog.num
import org.sakethmetta.cutlog.objects
import java.time.LocalTime
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Always-on status screen for a spare phone: clock, level + XP bar, attributes, priority quests, today's numbers.
 * Refreshes every 5 minutes, shifts a few dp each minute against burn-in, and dims at night. Tap for the exit button.
 */
@Composable
fun DisplayScreen(vm: AppVM, onExit: () -> Unit, nightDim: (Float) -> Unit) {
    var now by remember { mutableStateOf(ZonedDateTime.now()) }
    var shift by remember { mutableIntStateOf(0) }
    var showExit by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        var n = 0
        while (true) {
            now = ZonedDateTime.now()
            val t = LocalTime.now()
            nightDim(if (t.isAfter(LocalTime.of(23, 0)) || t.isBefore(LocalTime.of(6, 30))) 0.6f else 0f)
            if (n % 6 == 0) shift = (shift + 1) % 8      // every minute
            if (n % 30 == 29) vm.refresh()              // every 5 minutes
            n++
            delay(10_000)
        }
    }
    LaunchedEffect(showExit) { if (showExit) { delay(4000); showExit = false } }

    val dx by animateDpAsState(listOf(0, 4, 8, 4, 0, -4, -8, -4)[shift].dp, tween(2000), label = "dx")
    val dy by animateDpAsState(listOf(0, -4, 0, 4, 8, 4, 0, -4)[shift].dp, tween(2000), label = "dy")

    Box(
        Modifier.fillMaxSize().clickable(remember { MutableInteractionSource() }, null) { showExit = !showExit },
    ) {
        BoxWithConstraints(Modifier.fillMaxSize().offset(dx, dy).padding(20.dp)) {
            val wide = maxWidth > maxHeight
            val roomy = maxHeight > 480.dp
            Column(Modifier.fillMaxSize()) {
                Header(vm, now)
                Spacer(Modifier.height(14.dp))
                if (wide) {
                    Row(Modifier.fillMaxSize(), horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            LevelPanel(vm.status, big = roomy)
                            TodayStrip(vm)
                        }
                        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            AttributesPanel(vm.status, compact = true)
                            QuestsPanel(vm.quests, dense = true)
                        }
                    }
                } else {
                    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        LevelPanel(vm.status, big = true)
                        AttributesPanel(vm.status, compact = true)
                        QuestsPanel(vm.quests, dense = true)
                        TodayStrip(vm)
                    }
                }
            }
        }
        AnimatedVisibility(showExit, Modifier.align(Alignment.BottomCenter).padding(24.dp), enter = fadeIn(), exit = fadeOut()) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                SysButton("Refresh", primary = false) { vm.refresh(); showExit = false }
                SysButton("Exit display") { onExit() }
            }
        }
    }
}

@Composable
private fun Header(vm: AppVM, now: ZonedDateTime) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text("[ THE SYSTEM ]", style = label, color = Sys.cyan, fontSize = 13.sp)
            Text(now.format(DateTimeFormatter.ofPattern("EEE · MMM d", Locale.US)).uppercase(), style = label, color = Sys.dim)
        }
        Box(Modifier.size(8.dp).background(if (vm.offline) Sys.warn else Sys.good, CircleShape))
        Spacer(Modifier.width(12.dp))
        Text(now.format(DateTimeFormatter.ofPattern("HH:mm")), style = monoNum, color = Sys.text, fontSize = 44.sp)
    }
}

@Composable
private fun TodayStrip(vm: AppVM) {
    val t = vm.day.optJSONObject("totals") ?: JSONObject()
    val b = vm.day.optJSONObject("body") ?: JSONObject()
    val sets = vm.day.optJSONArray("sets").objects().size
    val plan = vm.plan
    Panel("Today") {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Stat("KCAL", fmt(t.num("kcal")), "/ ${fmt(plan.optDouble("hi", 2400.0))}")
            Stat("PROTEIN", "${fmt(t.num("protein"))}g", "/ ${plan.optInt("protein", 150)}g")
            Stat("STEPS", fmt(b.num("steps")), "/ 7,000")
            Stat("SETS", "$sets", "")
        }
        Spacer(Modifier.height(10.dp))
        SysBar(((t.num("kcal") ?: 0.0) / (plan.optDouble("hi", 2400.0) * 1.25)).toFloat(), height = 6.dp,
            band = (plan.optDouble("lo", 2200.0) / (plan.optDouble("hi", 2400.0) * 1.25)).toFloat()..0.8f)
    }
}

@Composable
private fun Stat(k: String, v: String, s: String) = Column {
    Text(k, style = label, color = Sys.dim, fontSize = 10.sp)
    Text(v, style = monoNum, color = Sys.text, fontSize = 20.sp)
    if (s.isNotEmpty()) Text(s, style = monoNum, color = Sys.faint, fontSize = 10.sp)
}
