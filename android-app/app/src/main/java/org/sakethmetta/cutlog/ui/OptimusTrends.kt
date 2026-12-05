package org.sakethmetta.cutlog.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Mic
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
/**
 * Optimus is voice only: the conversation so far, one big talk button, and the wake word switch.
 * The conversation itself runs in OptimusService, so it carries on with the screen off or in another app.
 */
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
