package org.sakethmetta.cutlog.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.RecordVoiceOver
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONArray
import org.json.JSONObject
import org.sakethmetta.cutlog.AppVM
import org.sakethmetta.cutlog.num
import org.sakethmetta.cutlog.objects
import org.sakethmetta.cutlog.strings
import java.time.LocalDate

// ================================================================================================================ OPTIMUS
@Composable
fun OptimusScreen(
    vm: AppVM, pad: PaddingValues, draft: String, onDraft: (String) -> Unit, listening: Boolean, onMic: () -> Unit,
    talk: String = "off", onTalk: () -> Unit = {}, onInterrupt: () -> Unit = {},
) {
    val list = rememberLazyListState()
    // Messages with a date line wherever the day changes, so last night's chat doesn't read as today's.
    val rows = remember(vm.messages) { withDayLines(vm.messages) }
    LaunchedEffect(rows.size, vm.optimusBusy) { if (rows.isNotEmpty()) list.animateScrollToItem(rows.size) }
    Column(Modifier.fillMaxSize().padding(top = pad.calculateTopPadding()).imePadding()) {
        LazyColumn(Modifier.weight(1f), state = list, contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (vm.messages.isEmpty()) item { Hint("Tell Optimus what you ate or lifted, or ask about your plan. It logs for you.") }
            items(rows, key = { r -> r.first ?: r.second!!.let { "${it.optLong("id")}-${it.optString("created")}-${it.optString("content").hashCode()}" } }) { r ->
                if (r.first != null) DayLine(r.first!!.removePrefix("day:")) else Bubble(r.second!!)
            }
            item {
                if (vm.optimusBusy) Row(verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.size(16.dp), color = Sys.cyan, strokeWidth = 2.dp)
                    Spacer(Modifier.width(8.dp)); Text("Processing…", style = label, color = Sys.cyan)
                }
            }
        }
        if (talk != "off") TalkBar(talk, draft, onInterrupt, onTalk)
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            vm.ui.optJSONArray("prompts").strings().forEach { p -> SysChip(p) { vm.askOptimus(p) } }
        }
        Spacer(Modifier.height(8.dp))
        Row(
            Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = pad.calculateBottomPadding() + 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // Conversation mode: hands-free back and forth, replies read aloud.
            Box(
                Modifier.size(48.dp)
                    .background(if (talk != "off") Sys.good.copy(alpha = 0.18f) else Color.Transparent, RoundedCornerShape(3.dp))
                    .border(1.dp, if (talk != "off") Sys.good else Sys.edgeDim, RoundedCornerShape(3.dp)).clickable(onClick = onTalk),
                contentAlignment = Alignment.Center,
            ) { Icon(Icons.Filled.RecordVoiceOver, if (talk != "off") "End conversation" else "Start conversation", tint = if (talk != "off") Sys.good else Sys.cyan) }
            Spacer(Modifier.width(8.dp))
            // Tap to talk, tap again to stop. Pauses don't end it; the text fills in live.
            Box(
                Modifier.size(48.dp)
                    .background(if (listening) Sys.bad.copy(alpha = 0.18f) else Color.Transparent, RoundedCornerShape(3.dp))
                    .border(1.dp, if (listening) Sys.bad else Sys.edgeDim, RoundedCornerShape(3.dp)).clickable(onClick = onMic),
                contentAlignment = Alignment.Center,
            ) {
                if (listening) Icon(Icons.Filled.Stop, "Stop listening", tint = Sys.bad) else Icon(Icons.Filled.Mic, "Talk", tint = Sys.cyan)
            }
            Spacer(Modifier.width(8.dp))
            SysField(draft, onDraft, if (listening) "Listening… tap ■ when done" else if (vm.date == vm.today) "Talk or type" else "Logging to ${vm.date}", Modifier.weight(1f), singleLine = false)
            Spacer(Modifier.width(8.dp))
            Box(
                Modifier.size(48.dp).background(Color(0x3300B4FF), RoundedCornerShape(3.dp)).border(1.dp, Sys.electric, RoundedCornerShape(3.dp))
                    .clickable(enabled = draft.isNotBlank() && !vm.optimusBusy) { vm.askOptimus(draft.trim()); onDraft("") },
                contentAlignment = Alignment.Center,
            ) { Icon(Icons.AutoMirrored.Filled.Send, "Send", tint = if (draft.isNotBlank()) Sys.cyan else Sys.faint) }
        }
    }
}

/** The local day of a message ("created" is UTC "yyyy-MM-dd HH:mm:ss"); messages not saved yet count as today. */
private fun messageDay(m: JSONObject): java.time.LocalDate = runCatching {
    java.time.LocalDateTime.parse(m.optString("created").replace(' ', 'T')).atZone(java.time.ZoneOffset.UTC)
        .withZoneSameInstant(java.time.ZoneId.systemDefault()).toLocalDate()
}.getOrDefault(java.time.LocalDate.now())

/** (day key, null) for a date line, (null, message) for a message. */
private fun withDayLines(msgs: List<JSONObject>): List<Pair<String?, JSONObject?>> {
    val out = mutableListOf<Pair<String?, JSONObject?>>()
    var last: java.time.LocalDate? = null
    for (m in msgs) {
        val d = messageDay(m)
        if (d != last) { out += "day:$d" to null; last = d }
        out += null to m
    }
    return out
}

@Composable
private fun DayLine(iso: String) {
    val d = java.time.LocalDate.parse(iso)
    val today = java.time.LocalDate.now()
    val text = when (d) {
        today -> "TODAY"
        today.minusDays(1) -> "YESTERDAY"
        else -> d.format(java.time.format.DateTimeFormatter.ofPattern("EEE, MMM d", java.util.Locale.US)).uppercase()
    }
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f).height(1.dp).background(Sys.edgeDim))
        Text(text, style = label, color = Sys.dim, fontSize = 10.sp, modifier = Modifier.padding(horizontal = 10.dp))
        Box(Modifier.weight(1f).height(1.dp).background(Sys.edgeDim))
    }
}

/** Conversation status strip. Tap it while Optimus speaks to cut in; END stops the conversation. */
@Composable
private fun TalkBar(talk: String, heard: String, onInterrupt: () -> Unit, onEnd: () -> Unit) {
    val (title, color) = when (talk) {
        "listening" -> "● LISTENING · pause or say \"send\" to finish" to Sys.bad
        "thinking" -> "◆ THINKING…" to Sys.cyan
        "speaking" -> "▶ SPEAKING · tap to cut in" to Sys.good
        else -> "" to Sys.dim
    }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp)
            .background(color.copy(alpha = 0.10f), RoundedCornerShape(3.dp)).border(1.dp, color, RoundedCornerShape(3.dp))
            .clickable(onClick = onInterrupt).padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = label, color = color)
            if (talk == "listening" && heard.isNotBlank()) Text(heard, color = Sys.text, fontSize = 13.sp, maxLines = 3)
        }
        Spacer(Modifier.width(8.dp))
        Text("END", style = label, color = Sys.text, modifier = Modifier.border(1.dp, Sys.edgeDim, RoundedCornerShape(3.dp)).clickable(onClick = onEnd).padding(horizontal = 10.dp, vertical = 6.dp))
    }
}

@Composable
private fun Bubble(m: JSONObject) {
    val user = m.optString("role") == "user"
    Row(Modifier.fillMaxWidth(), horizontalArrangement = if (user) Arrangement.End else Arrangement.Start) {
        Column(
            Modifier.widthIn(max = 520.dp)
                .background(if (user) Color(0x3300B4FF) else Sys.glass, RoundedCornerShape(4.dp))
                .border(1.dp, if (user) Sys.edgeDim else Sys.edge.copy(alpha = 0.3f), RoundedCornerShape(4.dp))
                .padding(12.dp),
        ) {
            Text(md(m.optString("content")), color = Sys.text, fontSize = 14.sp, lineHeight = 20.sp)
            val logs = (m.opt("logs") as? JSONArray).strings()
            if (logs.isNotEmpty()) {
                Spacer(Modifier.height(8.dp))
                logs.forEach { Text("▸ $it", color = Sys.cyan, fontSize = 12.sp, style = monoNum) }
            }
        }
    }
}

/** Just enough Markdown for Optimus: **bold** and "- " bullets. */
fun md(src: String): AnnotatedString = buildAnnotatedString {
    src.lines().forEachIndexed { li, raw ->
        if (li > 0) append("\n")
        var line = raw
        if (line.trimStart().startsWith("- ") || line.trimStart().startsWith("* ")) line = "  • " + line.trimStart().drop(2)
        val parts = line.split("**")
        parts.forEachIndexed { i, part ->
            if (i % 2 == 1) withStyle(SpanStyle(fontWeight = FontWeight.Bold, color = Sys.cyan)) { append(part) } else append(part)
        }
    }
}

// =============================================================================================================== TRENDS
@Composable
fun TrendsScreen(vm: AppVM, pad: PaddingValues) {
    val rows = vm.summary
    val by = rows.associateBy { it.optString("date") }
    val plan = vm.plan
    val end = LocalDate.parse(vm.today)
    val all = (0 until 60).map { end.minusDays((59 - it).toLong()).toString() }
    fun mean(xs: List<Double>) = if (xs.isEmpty()) null else xs.average()
    val last7 = all.takeLast(7); val prev7 = all.dropLast(7).takeLast(7)
    val wNow = mean(last7.mapNotNull { by[it]?.num("weight") }); val wPrev = mean(prev7.mapNotNull { by[it]?.num("weight") })
    val kNow = mean(last7.mapNotNull { by[it]?.num("kcal")?.takeIf { v -> v > 0 } })
    val pNow = mean(last7.mapNotNull { by[it]?.num("protein")?.takeIf { v -> v > 0 } })
    val gym = last7.count { (by[it]?.optInt("sets") ?: 0) > 0 }
    val waist = all.mapNotNull { d -> by[d]?.num("waist")?.let { d to it } }
    val steps = mean(last7.mapNotNull { by[it]?.num("steps") })
    val delta = if (wNow != null && wPrev != null) wNow - wPrev else null

    LazyColumn(contentPadding = pad, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Tile("Weight · 7d avg", fmt1(wNow), delta?.let { "%+.1f lb vs prior week".format(it) } ?: "Weigh in this week and last week to compare",
                        if (delta == null) Sys.dim else if (delta <= 0) Sys.good else Sys.warn, Modifier.weight(1f))
                    Tile("Waist · navel", waist.lastOrNull()?.second?.let { "%.2f".format(it) } ?: "–",
                        if (waist.size > 1) "%+.2f in · goal 35.5".format(waist.last().second - waist.first().second) else "Goal under 35.5 in",
                        if (waist.size > 1 && waist.last().second < waist.first().second) Sys.good else Sys.dim, Modifier.weight(1f))
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Tile("Calories · 7d avg", fmt(kNow), "Target ${fmt(plan.optDouble("lo", 2200.0))}–${fmt(plan.optDouble("hi", 2400.0))}",
                        if (kNow == null) Sys.dim else if (kNow <= plan.optDouble("hi", 2400.0)) Sys.good else Sys.warn, Modifier.weight(1f))
                    Tile("Gym days · last 7", "$gym / ${plan.optInt("gymGoal", 5)}", pNow?.let { "Protein avg ${fmt(it)} g" } ?: "Protein target ${plan.optInt("protein", 150)} g",
                        if (gym >= plan.optInt("gymGoal", 5)) Sys.good else Sys.dim, Modifier.weight(1f))
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Tile("Steps · 7d avg", fmt(steps), "Goal 7,000", if ((steps ?: 0.0) >= 7000) Sys.good else Sys.dim, Modifier.weight(1f))
                    val runs = all.takeLast(30).mapNotNull { by[it]?.num("run_mi") }
                    Tile("Runs · 30d", if (runs.isEmpty()) "–" else "%.1f mi".format(runs.sum()), if (runs.size == 1) "1 run" else "${runs.size} runs", Sys.dim, Modifier.weight(1f))
                }
            }
        }
        item {
            val win = all.takeLast(42)
            val pts = win.mapIndexedNotNull { i, d -> by[d]?.num("weight")?.let { i to it } }
            Panel("Weight · 6 weeks") { if (pts.size < 2) Hint("Log your morning weight on 2 days to see the trend.") else LineChart(pts, win.size, "lb") }
        }
        item {
            val pts = all.mapIndexedNotNull { i, d -> by[d]?.num("waist")?.let { i to it } }
            Panel("Waist") { if (pts.size < 2) Hint("Measure your waist on 2 Fridays to see the trend.") else LineChart(pts, all.size, "in") }
        }
        item {
            val win = all.takeLast(14)
            Panel("Calories · 14 days") { KcalBars(win.map { by[it]?.num("kcal") ?: 0.0 }, plan.optDouble("lo", 2200.0), plan.optDouble("hi", 2400.0)) }
        }
    }
}

@Composable
private fun Tile(k: String, v: String, s: String, sc: Color, modifier: Modifier) {
    Panel(modifier = modifier) {
        Text(k.uppercase(), style = label, color = Sys.dim, fontSize = 10.sp)
        Spacer(Modifier.height(4.dp))
        Text(v, style = monoNum, color = Sys.text, fontSize = 22.sp)
        Text(s, color = sc, fontSize = 11.sp)
    }
}

@Composable
private fun LineChart(pts: List<Pair<Int, Double>>, n: Int, unit: String) {
    val lo = pts.minOf { it.second }; val hi = pts.maxOf { it.second }
    val pad = ((hi - lo) * 0.15).coerceAtLeast(0.5)
    Row {
        Column(Modifier.height(140.dp), verticalArrangement = Arrangement.SpaceBetween) {
            Text("%.1f".format(hi + pad), style = monoNum, color = Sys.faint, fontSize = 10.sp)
            Text("%.1f".format(lo - pad), style = monoNum, color = Sys.faint, fontSize = 10.sp)
        }
        Spacer(Modifier.width(6.dp))
        Canvas(Modifier.fillMaxWidth().height(140.dp)) {
            val x = { i: Int -> size.width * i / (n - 1).coerceAtLeast(1) }
            val y = { v: Double -> (size.height * (1 - (v - (lo - pad)) / ((hi + pad) - (lo - pad)))).toFloat() }
            for (g in 0..3) { val gy = size.height * g / 3; drawLine(Color(0x220B6FD0), Offset(0f, gy), Offset(size.width, gy), 1f) }
            val path = Path()
            pts.forEachIndexed { i, (xi, v) -> if (i == 0) path.moveTo(x(xi), y(v)) else path.lineTo(x(xi), y(v)) }
            drawPath(path, Sys.electric.copy(alpha = 0.3f), style = Stroke(8f))
            drawPath(path, Sys.cyan, style = Stroke(3f))
            pts.forEach { (xi, v) -> drawCircle(Sys.cyan, 4f, Offset(x(xi), y(v))) }
        }
    }
    Spacer(Modifier.height(4.dp))
    Text("Latest ${"%.1f".format(pts.last().second)} $unit", color = Sys.dim, fontSize = 12.sp)
}

@Composable
private fun KcalBars(vals: List<Double>, lo: Double, hi: Double) {
    val top = maxOf(vals.maxOrNull() ?: 0.0, hi) * 1.1
    Canvas(Modifier.fillMaxWidth().height(140.dp)) {
        val yb = { v: Double -> (size.height * (1 - v / top)).toFloat() }
        drawRect(Color(0x223DFFB0), topLeft = Offset(0f, yb(hi)), size = androidx.compose.ui.geometry.Size(size.width, yb(lo) - yb(hi)))
        val w = size.width / vals.size
        vals.forEachIndexed { i, v ->
            if (v <= 0) return@forEachIndexed
            val c = when { v > hi -> Sys.warn; v >= lo -> Sys.good; else -> Sys.electric }
            drawRect(c.copy(alpha = 0.85f), topLeft = Offset(i * w + w * 0.18f, yb(v)), size = androidx.compose.ui.geometry.Size(w * 0.64f, size.height - yb(v)))
        }
    }
    Spacer(Modifier.height(4.dp))
    Text("Band = ${fmt(lo)}–${fmt(hi)} kcal", color = Sys.dim, fontSize = 12.sp)
}
