package org.sakethmetta.cutlog.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject
import org.sakethmetta.cutlog.AppVM
import org.sakethmetta.cutlog.num
import org.sakethmetta.cutlog.objects
import org.sakethmetta.cutlog.strings
import java.time.LocalDate

data class DayRule(val text: String, val fast: Boolean, val free: Boolean, val color: Color)

fun dayRule(date: String, plan: JSONObject): DayRule {
    val js = LocalDate.parse(date).dayOfWeek.value % 7 // JS getDay(): Sunday = 0
    val lo = plan.optInt("lo", 2200); val hi = plan.optInt("hi", 2400); val p = plan.optInt("protein", 150)
    return when (js) {
        plan.optInt("fastWeekday", 2) -> DayRule("Fast day · ${fmt(plan.optDouble("fastKcal", 1565.0))} kcal, ${plan.optInt("fastProt", 100)} g protein, rest", true, false, Sys.warn)
        plan.optInt("freeWeekday", 1) -> DayRule("Free meal at dinner · 1 plate, nothing on top", false, true, Sys.good)
        plan.optInt("waistWeekday", 5) -> DayRule("Waist day · measure at the navel this morning", false, false, Sys.cyan)
        else -> DayRule("Normal day · ${fmt(lo.toDouble())} to ${fmt(hi.toDouble())} kcal, $p g protein", false, false, Sys.dim)
    }
}

// ================================================================================================================ TODAY
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TodayScreen(vm: AppVM, pad: PaddingValues, onHealth: () -> Unit) {
    val plan = vm.plan
    val rule = dayRule(vm.date, plan)
    val totals = vm.day.optJSONObject("totals") ?: JSONObject()
    val kcal = totals.optDouble("kcal", 0.0); val prot = totals.optDouble("protein", 0.0)
    val lo = if (rule.fast) plan.optDouble("fastKcal", 1565.0) - 100 else plan.optDouble("lo", 2200.0)
    val hi = if (rule.fast) plan.optDouble("fastKcal", 1565.0) else plan.optDouble("hi", 2400.0)
    val pGoal = if (rule.fast) plan.optDouble("fastProt", 100.0) else plan.optDouble("protein", 150.0)
    val scale = hi * 1.25

    LazyColumn(contentPadding = pad, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Panel("Intake", accent = rule.color) {
                Text(rule.text, color = rule.color, fontSize = 13.sp)
                Spacer(Modifier.height(12.dp))
                Meter("Calories", fmt(kcal), "/ ${fmt(lo)}–${fmt(hi)}", (kcal / scale).toFloat(),
                    band = (lo / scale).toFloat()..(hi / scale).toFloat(),
                    note = when { kcal == 0.0 -> "Nothing logged yet"; kcal < lo -> "${fmt(lo - kcal)} to the range"; kcal <= hi -> "In range"; else -> "${fmt(kcal - hi)} over" } +
                        kcalXpNote(vm.day, vm.date == vm.today),
                    color = if (kcal > hi) Sys.warn else Sys.electric)
                Spacer(Modifier.height(12.dp))
                Meter("Protein", "${fmt(prot)} g", "/ ${fmt(pGoal)} g", (prot / pGoal).toFloat(),
                    note = if (prot >= pGoal) "Target hit" else "${fmt(pGoal - prot)} g to go", color = Sys.good)
            }
        }
        item {
            var name by rememberSaveable { mutableStateOf("") }
            var k by rememberSaveable { mutableStateOf("") }
            var p by rememberSaveable { mutableStateOf("") }
            Panel("Add food") {
                val ui = vm.ui
                val quick = ui.optJSONArray("quick").objects() +
                    (if (rule.fast) ui.optJSONArray("fast").objects() else emptyList()) +
                    (if (rule.free) ui.optJSONArray("free").objects() else emptyList())
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    quick.forEach { f -> SysChip("${f.optString("name")} · ${f.optInt("kcal")}") { vm.addFood(f.optString("name"), f.optDouble("kcal"), f.optDouble("protein")) } }
                }
                Spacer(Modifier.height(10.dp))
                SysField(name, { name = it }, "Food", Modifier.fillMaxWidth())
                Spacer(Modifier.height(6.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    SysField(k, { k = it }, "kcal", Modifier.weight(1f), number = true)
                    Spacer(Modifier.width(6.dp))
                    SysField(p, { p = it }, "g protein", Modifier.weight(1f), number = true)
                    Spacer(Modifier.width(6.dp))
                    SysButton("Add", enabled = name.isNotBlank() && k.toDoubleOrNull() != null) {
                        vm.addFood(name.trim(), k.toDouble(), p.toDoubleOrNull() ?: 0.0); name = ""; k = ""; p = ""
                    }
                }
            }
        }
        item {
            val foods = vm.day.optJSONArray("foods").objects()
            Panel("Eaten · ${foods.size}") {
                if (foods.isEmpty()) Hint("No food logged for this day.")
                foods.forEachIndexed { i, f ->
                    if (i > 0) Spacer(Modifier.height(8.dp))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(f.optString("name"), color = Sys.text, fontSize = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            Text("${fmt(f.num("kcal"))} kcal · ${fmt(f.num("protein"))} g" + if (f.optLong("id") < 0) " · queued" else "",
                                color = if (f.optLong("id") < 0) Sys.warn else Sys.dim, fontSize = 11.sp, style = monoNum)
                        }
                        DeleteX { vm.deleteRow("foods", f.optLong("id")) }
                    }
                }
            }
        }
        item { BodyPanel(vm, onHealth) }
    }
}

/** The "calories in range" reward: paid only after the day ends, never early. kcalRule comes from the server. */
private fun kcalXpNote(day: JSONObject, isToday: Boolean): String {
    val r = day.optJSONObject("kcalRule") ?: return ""
    val kcal = day.optJSONObject("totals")?.optDouble("kcal", 0.0) ?: 0.0
    val foods = day.optJSONArray("foods")?.length() ?: 0
    val inBand = kcal >= r.optDouble("lo") && kcal <= r.optDouble("hi")
    val xp = r.optInt("xp", 25)
    return when {
        !inBand -> ""
        foods < r.optInt("minFoods", 2) -> " · log ${r.optInt("minFoods", 2)}+ foods for the +$xp XP"
        isToday -> " · on track for +$xp XP, pays at midnight"
        r.optBoolean("judged") -> " · +$xp XP paid"
        else -> ""
    }
}

@Composable
private fun Meter(name: String, big: String, unit: String, p: Float, note: String, color: Color, band: ClosedFloatingPointRange<Float>? = null) {
    Row(verticalAlignment = Alignment.Bottom) {
        Text(name.uppercase(), style = label, color = Sys.dim, modifier = Modifier.weight(1f))
        Text(big, style = monoNum, color = Sys.text, fontSize = 24.sp)
        Spacer(Modifier.width(6.dp))
        Text(unit, color = Sys.dim, fontSize = 12.sp, modifier = Modifier.padding(bottom = 3.dp))
    }
    Spacer(Modifier.height(6.dp))
    SysBar(p, height = 10.dp, color = color, color2 = if (color == Sys.electric) Sys.cyan else color, band = band)
    Spacer(Modifier.height(4.dp))
    Text(note, color = Sys.dim, fontSize = 12.sp)
}

@Composable
fun DeleteX(onClick: () -> Unit) = Text("✕", color = Sys.faint, fontSize = 16.sp, modifier = Modifier.clickable(onClick = onClick).padding(10.dp))

@Composable
private fun BodyPanel(vm: AppVM, onHealth: () -> Unit) {
    val b = vm.day.optJSONObject("body") ?: JSONObject()
    val keys = listOf("weight" to "Weight lb", "waist" to "Waist in", "steps" to "Steps", "cardio_min" to "Cardio min",
        "sleep_h" to "Sleep h", "run_mi" to "Run mi", "run_min" to "Run min")
    // Reset the form whenever the day (or its saved values) changes.
    val sig = vm.date + b.toString()
    val vals = remember(sig) { mutableStateListOf<String>().apply { addAll(keys.map { (k, _) -> b.num(k)?.let { trimNum(it) } ?: "" }) } }
    Panel("Body") {
        keys.chunked(2).forEachIndexed { r, pair ->
            if (r > 0) Spacer(Modifier.height(6.dp))
            Row {
                pair.forEachIndexed { j, (_, lab) ->
                    val idx = r * 2 + j
                    if (j > 0) Spacer(Modifier.width(6.dp))
                    SysField(vals[idx], { vals[idx] = it }, lab, Modifier.weight(1f), number = true)
                }
                if (pair.size == 1) { Spacer(Modifier.width(6.dp)); Spacer(Modifier.weight(1f)) }
            }
        }
        Spacer(Modifier.height(10.dp))
        Row {
            SysButton("Save", Modifier.weight(1f)) {
                val o = JSONObject()
                keys.forEachIndexed { i, (k, _) ->
                    val v = vals[i].trim()
                    val old = b.num(k)
                    val nv = v.toDoubleOrNull()
                    if (nv != old) o.put(k, nv ?: JSONObject.NULL)
                }
                if (o.length() > 0) vm.saveBody(o) else vm.toast = "Nothing changed"
            }
            if (vm.prefs.health) {
                Spacer(Modifier.width(8.dp))
                SysButton("Health Connect", Modifier.weight(1f), primary = false, onClick = onHealth)
            }
        }
    }
}

// ================================================================================================================= LIFT
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun LiftScreen(vm: AppVM, pad: PaddingValues) {
    val splits = vm.ui.optJSONObject("splits") ?: JSONObject()
    val last = vm.meta?.optInt("lastSplit", 0) ?: 0
    var split by rememberSaveable(vm.date, last) { mutableStateOf(if (last in 1..3) last % 3 + 1 else 1) }
    var ex by rememberSaveable { mutableStateOf("") }
    var reps by rememberSaveable { mutableStateOf("") }
    var lb by rememberSaveable { mutableStateOf("") }
    var count by rememberSaveable { mutableStateOf("3") }
    val names = splits.optJSONObject("$split")?.optJSONArray("ex").strings()
    LaunchedEffect(ex, vm.date) { vm.loadLastSession(ex.trim()) }
    LaunchedEffect(names, vm.date) { vm.loadLastSessions(names) }
    /** Picks an exercise and fills reps and weight from its last session, so you only change what went up. */
    fun pick(n: String, ls: JSONObject?) {
        ex = n
        val top = ls?.optJSONArray("sets").objects().maxWithOrNull(compareBy({ it.optDouble("weight", 0.0) }, { it.optInt("reps") }))
        if (top != null) { reps = top.optInt("reps").toString(); lb = trimNum(top.optDouble("weight", 0.0)) }
    }

    LazyColumn(contentPadding = pad, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Panel("Split") {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    (1..3).forEach { n ->
                        SysChip("$n · ${splits.optJSONObject("$n")?.optString("name") ?: ""}", Modifier.weight(1f), selected = split == n) { split = n }
                    }
                }
                Spacer(Modifier.height(8.dp))
                Hint((if (last > 0) "Last session was day $last. " else "") + "3 exercises per muscle, 3 sets each. Beat last time's number by 1 rep or 5 lb.")
            }
        }
        if (vm.restEndAt > 0L) item { RestPanel(vm) } // only while resting: Log sets stays at the top otherwise
        item {
            Panel("Log sets") {
                // Every exercise of the split with last time's numbers: nothing to remember.
                names.forEachIndexed { i, n ->
                    if (i > 0) Spacer(Modifier.height(4.dp))
                    val ls = vm.lastSessions[n]
                    val on = n.equals(ex, true)
                    Row(
                        Modifier.fillMaxWidth().clickable { pick(n, ls) }
                            .background(if (on) Color(0x2200B4FF) else Color.Transparent).padding(horizontal = 8.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(n, color = if (on) Sys.cyan else Sys.text, fontSize = 14.sp, modifier = Modifier.weight(1f))
                        Text(if (ls == null) "New" else "Last: " + compressSets(ls.optJSONArray("sets").objects()),
                            style = monoNum, color = Sys.dim, fontSize = 12.sp)
                    }
                }
                Spacer(Modifier.height(10.dp))
                SysField(ex, { ex = it }, "Exercise", Modifier.fillMaxWidth())
                val sugg = vm.meta?.optJSONArray("exercises").strings().filter { ex.length >= 2 && it.contains(ex, true) && !it.equals(ex, true) }.take(4)
                if (sugg.isNotEmpty()) {
                    Spacer(Modifier.height(6.dp))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) { sugg.forEach { SysChip(it) { pick(it, null) } } }
                }
                Spacer(Modifier.height(6.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    SysField(reps, { reps = it.filter(Char::isDigit) }, "Reps", Modifier.weight(1f), number = true)
                    Spacer(Modifier.width(6.dp))
                    SysField(lb, { lb = it }, "lb", Modifier.weight(1f), number = true)
                    Spacer(Modifier.width(6.dp))
                    SysField(count, { count = it.filter(Char::isDigit) }, "Sets", Modifier.weight(0.8f), number = true)
                }
                Spacer(Modifier.height(8.dp))
                vm.lastSession?.takeIf { ex.isNotBlank() }?.let { ls ->
                    Text("Last time (${ls.optString("date")}): ${compressSets(ls.optJSONArray("sets").objects())}", color = Sys.cyan, fontSize = 13.sp)
                    Spacer(Modifier.height(8.dp))
                }
                SysButton("Add", Modifier.fillMaxWidth(), enabled = ex.isNotBlank() && (reps.toIntOrNull() ?: 0) > 0) {
                    vm.addSets(ex.trim(), reps.toInt(), lb.toDoubleOrNull() ?: 0.0, (count.toIntOrNull() ?: 1).coerceIn(1, 10), split)
                    vm.startRest()
                }
            }
        }
        item {
            val sets = vm.day.optJSONArray("sets").objects()
            Panel("Today's sets · ${sets.size}") {
                if (sets.isEmpty()) Hint("No sets logged for this day.")
                sets.groupBy { it.optString("exercise") }.entries.forEachIndexed { gi, (name, rows) ->
                    if (gi > 0) Spacer(Modifier.height(10.dp))
                    Text(name, color = Sys.text, fontSize = 14.sp)
                    rows.forEachIndexed { i, s ->
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("${i + 1}.  ${s.optInt("reps")} × ${trimNum(s.optDouble("weight", 0.0))} lb" + if (s.optLong("id") < 0) "  · queued" else "",
                                style = monoNum, fontSize = 13.sp, color = if (s.optLong("id") < 0) Sys.warn else Sys.dim, modifier = Modifier.weight(1f))
                            DeleteX { vm.deleteRow("sets", s.optLong("id")) }
                        }
                    }
                }
            }
        }
    }
}

/** Rest between sets: starts when you tap Add, shows time left and a bar, one short buzz at the end. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RestPanel(vm: AppVM) {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    val end = vm.restEndAt
    LaunchedEffect(end) {
        if (end == 0L) return@LaunchedEffect
        while (System.currentTimeMillis() < end) { now = System.currentTimeMillis(); kotlinx.coroutines.delay(250) }
        now = System.currentTimeMillis()
        runCatching {
            ctx.getSystemService(android.os.Vibrator::class.java)
                ?.vibrate(android.os.VibrationEffect.createOneShot(400, android.os.VibrationEffect.DEFAULT_AMPLITUDE))
        }
    }
    val left = (end - now).coerceAtLeast(0L)
    Panel("Rest", trailing = { if (end > 0L) Text("STOP", style = label, color = Sys.dim, modifier = Modifier.clickable { vm.restEndAt = 0L }) }) {
        when {
            left > 0L -> {
                Row(verticalAlignment = Alignment.Bottom) {
                    Text("%d:%02d".format(left / 60000, (left / 1000) % 60), style = monoNum, color = Sys.cyan, fontSize = 32.sp)
                    Spacer(Modifier.width(10.dp))
                    Text("left of ${vm.restTotalMs / 1000} s", color = Sys.dim, fontSize = 12.sp, modifier = Modifier.padding(bottom = 6.dp))
                }
                Spacer(Modifier.height(6.dp))
                SysBar(1f - left.toFloat() / vm.restTotalMs, height = 8.dp)
            }
            else -> Text("Rest done. Next set.", color = Sys.good, fontSize = 15.sp)
        }
        Spacer(Modifier.height(8.dp))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf(60_000L, 90_000L, 120_000L, 180_000L).forEach { ms ->
                SysChip("${ms / 1000} s", selected = vm.restTotalMs == ms) { vm.startRest(ms) }
            }
        }
    }
}

fun compressSets(sets: List<JSONObject>): String {
    if (sets.isEmpty()) return "–"
    val out = mutableListOf<String>()
    var i = 0
    while (i < sets.size) {
        val r = sets[i].optInt("reps"); val w = sets[i].optDouble("weight", 0.0)
        var n = 1
        while (i + n < sets.size && sets[i + n].optInt("reps") == r && sets[i + n].optDouble("weight", 0.0) == w) n++
        out += "${n}×$r @ ${trimNum(w)} lb"
        i += n
    }
    return out.joinToString(", ")
}
