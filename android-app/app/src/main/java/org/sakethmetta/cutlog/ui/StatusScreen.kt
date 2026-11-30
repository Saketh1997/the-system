package org.sakethmetta.cutlog.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject
import org.sakethmetta.cutlog.AppVM
import org.sakethmetta.cutlog.num
import org.sakethmetta.cutlog.objects
import org.sakethmetta.cutlog.strings
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.format.DateTimeFormatter

@Composable
fun StatusScreen(vm: AppVM, pad: PaddingValues) {
    val s = vm.status
    // The 3 things first: where you stand, what to do next, and the quickest way to log. The rest is below.
    LazyColumn(contentPadding = pad, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item { LevelPanel(s) }
        item { QuestsPanel(vm.quests) }
        item { ActivityPanel(vm) }
        item { AttributesPanel(s) }
        item { SkillsPanel(s) }
        item { TestPanel(vm, s) }
        item { FeedPanel(s) }
    }
}

/** Attribute scores are shown x10 (5.63 -> 56.3), so a day's gain reads as +0.9 or +2, not +0.06. */
fun attr10(v: Double): String = (v * 10).let { if (Math.abs(it - Math.rint(it)) < 0.05) "%.0f".format(it) else "%.1f".format(it) }
fun gain10(v: Double): String = (if (v >= 0) "+" else "−") + attr10(Math.abs(v))

/** "5 of last 7 days · 9 day streak" (1 streak freeze per week covers one missed day). */
fun consistencyText(s: JSONObject): String {
    val parts = mutableListOf("${s.optInt("last7")} of last 7 days")
    val streak = s.optInt("streak")
    if (streak >= 2) parts += "$streak day streak" + if (s.optInt("freezesUsed") > 0) " (freeze used)" else ""
    return parts.joinToString(" · ")
}

@Composable
fun LevelPanel(s: JSONObject?, big: Boolean = false) {
    Panel("Status") {
        if (s == null) { Hint("Waiting for the server…"); return@Panel }
        Row(verticalAlignment = Alignment.Bottom) {
            Text("LV", style = label, color = Sys.dim)
            Spacer(Modifier.width(6.dp))
            Text("${s.optInt("level")}", style = monoNum, color = Sys.cyan, fontSize = if (big) 64.sp else 44.sp)
            Spacer(Modifier.width(14.dp))
            Column(Modifier.padding(bottom = 6.dp)) {
                Text(s.optString("rank"), color = Sys.text, fontSize = if (big) 22.sp else 17.sp, fontWeight = FontWeight.SemiBold)
                Text("${fmt(s.num("total"))} XP total", color = Sys.dim, fontSize = 12.sp, style = monoNum)
            }
        }
        Spacer(Modifier.height(10.dp))
        val into = s.optDouble("into", 0.0); val span = s.optDouble("span", 1.0)
        SysBar((into / span).toFloat(), height = if (big) 16.dp else 12.dp, segments = 10)
        Spacer(Modifier.height(6.dp))
        Text("EXP ${fmt(into)} / ${fmt(span)} · ${fmt(span - into)} to Lv ${s.optInt("level") + 1}", style = monoNum, color = Sys.cyan, fontSize = 12.sp)
        Spacer(Modifier.height(4.dp))
        Text(consistencyText(s), style = monoNum, color = Sys.dim, fontSize = 12.sp)
        Spacer(Modifier.height(4.dp))
        val gains = s.optJSONArray("todayGains").objects()
        val today = s.optInt("today")
        Text(
            when {
                today <= 0 -> "Today: log anything to start the day"
                gains.isEmpty() -> "Today: +$today XP"
                else -> "Today: +$today XP · " + gains.joinToString("  ") { "${it.optString("short")} ${gain10(it.optDouble("points"))}" }
            },
            color = if (today > 0) Sys.good else Sys.dim, fontSize = 12.sp, style = monoNum,
        )
    }
}

@Composable
fun AttributesPanel(s: JSONObject?, compact: Boolean = false) {
    Panel("Attributes") {
        val attrs = s?.optJSONArray("attributes").objects()
        if (attrs.isEmpty()) { Hint("No attributes yet."); return@Panel }
        attrs.forEachIndexed { i, a -> if (i > 0) Spacer(Modifier.height(10.dp)); AttrRow(a, compact) }
        if (!compact) { Spacer(Modifier.height(10.dp)); Hint("Points come every day from what you train. 50 is an average adult. Tap an attribute for its tests.") }
    }
}

@Composable
private fun AttrRow(a: JSONObject, compact: Boolean) {
    var open by remember { mutableStateOf(false) }
    val c = Sys.attrColor[a.optString("key")] ?: Sys.electric
    val score = a.optDouble("score", 5.0)
    Column(Modifier.fillMaxWidth().clickable(enabled = !compact) { open = !open }) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(a.optString("short"), style = monoNum, color = c, fontSize = 15.sp, modifier = Modifier.width(44.dp))
            Column(Modifier.weight(1f)) {
                SysBar((score / 10.0).toFloat().coerceIn(0f, 1f), height = 6.dp, color = c.copy(alpha = 0.8f), color2 = c)
            }
            Spacer(Modifier.width(10.dp))
            Text(attr10(score), style = monoNum, color = Sys.text, fontSize = 17.sp, modifier = Modifier.widthIn(min = 44.dp))
        }
        if (!compact) {
            val pts = a.optDouble("points", 0.0)
            Text(
                "${a.optString("name")} · base ${attr10(a.optDouble("base"))}${if (a.optBoolean("tested")) "" else " (untested)"}" +
                    if (pts > 0) " · ${gain10(pts)} trained" else "",
                color = Sys.dim, fontSize = 11.sp, modifier = Modifier.padding(start = 44.dp, top = 2.dp),
            )
        }
        AnimatedVisibility(open) {
            Column(Modifier.padding(start = 44.dp, top = 6.dp)) {
                val tests = a.optJSONArray("tests").objects()
                if (tests.isEmpty()) Hint("No tests. This attribute grows from tasks and quests only.")
                tests.forEach { t ->
                    val v = t.num("value")
                    KV(
                        t.optString("name") + if (t.optBoolean("auto")) " · auto" else "",
                        if (v == null) "–" else "${trimNum(v)} ${t.optString("unit")} → ${t.num("score")?.let { attr10(it) } ?: "–"}",
                        if (v == null) Sys.faint else Sys.text,
                    )
                }
            }
        }
    }
}

fun trimNum(v: Double) = if (v == Math.floor(v)) v.toLong().toString() else "%.2f".format(v)

/** The 3 quest slots (from the ADHD daily planner): one must-do, one nice-to-have, one stretch. */
val QUEST_SLOTS = listOf("THE THING", "WOULD BE NICE", "IF I'M ON FIRE")

@Composable
fun QuestsPanel(quests: List<JSONObject>, limit: Int = 3, dense: Boolean = false) {
    val ctx = LocalContext.current
    Panel("Quests") {
        if (quests.isEmpty()) { Hint("No open quests (or the server can't reach Vikunja)."); return@Panel }
        quests.take(limit.coerceAtMost(3)).forEachIndexed { i, q ->
            if (i > 0) Spacer(Modifier.height(if (dense) 8.dp else 12.dp))
            Text(QUEST_SLOTS[i], style = label, color = if (i == 0) Sys.cyan else Sys.dim, fontSize = 10.sp)
            Spacer(Modifier.height(3.dp))
            QuestRow(q, dense) { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(q.optString("url")))) }
        }
    }
}

@Composable
fun QuestRow(q: JSONObject, dense: Boolean, onClick: () -> Unit) {
    val c = Sys.attrColor[q.optString("attr")] ?: Sys.electric
    Row(Modifier.fillMaxWidth().clickable(onClick = onClick), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.width(3.dp).height(if (dense) 34.dp else 40.dp).background(if (q.optBoolean("boss")) Sys.warn else c))
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Text(q.optString("title"), color = Sys.text, fontSize = if (dense) 13.sp else 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(questLine(q), color = Sys.dim, fontSize = 11.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        Spacer(Modifier.width(8.dp))
        Text(q.optString("short"), style = monoNum, color = c, fontSize = 12.sp)
    }
}

private fun dueAt(q: JSONObject): OffsetDateTime? =
    q.optString("due").takeIf { q.has("due") && !q.isNull("due") && it.isNotBlank() }?.let { runCatching { OffsetDateTime.parse(it) }.getOrNull() }

/** When a quest is due, without "overdue": a repeating quest past its date is simply due today (Vikunja keeps
 *  the old date until it is done); a one-off past its date says when it was due, in neutral words. */
fun dueText(q: JSONObject): String? {
    val d = dueAt(q)?.atZoneSameInstant(java.time.ZoneId.systemDefault())?.toLocalDate() ?: return null
    val days = java.time.temporal.ChronoUnit.DAYS.between(LocalDate.now(), d)
    return when {
        days < 0 && q.optBoolean("repeating") -> "today"
        days < 0 -> "was due " + d.format(DateTimeFormatter.ofPattern("MMM d"))
        days == 0L -> "today"
        days == 1L -> "tomorrow"
        days < 7 -> d.format(DateTimeFormatter.ofPattern("EEE"))
        else -> d.format(DateTimeFormatter.ofPattern("MMM d"))
    }
}

/** "ml-from-scratch · today · 50 XP, 63 if done by Thu 17:00": the XP Chip will really pay (your share included). */
fun questLine(q: JSONObject): String {
    val xp = q.optInt("xp")
    val onTime = if (q.isNull("xpOnTime")) 0 else q.optInt("xpOnTime")
    val reward = if (onTime > xp) {
        val at = dueAt(q)!!.atZoneSameInstant(java.time.ZoneId.systemDefault())
        val days = java.time.temporal.ChronoUnit.DAYS.between(LocalDate.now(), at.toLocalDate())
        val whenText = when {
            days == 0L -> "today " + at.format(DateTimeFormatter.ofPattern("HH:mm"))
            days < 7 -> at.format(DateTimeFormatter.ofPattern("EEE HH:mm"))
            else -> at.format(DateTimeFormatter.ofPattern("MMM d"))
        }
        "$xp XP, $onTime if done by $whenText"
    } else "$xp XP"
    val share = q.optDouble("share", 1.0)
    return listOfNotNull(
        q.optString("project").replace(Regex("^\\P{L}+"), "").ifBlank { null },
        dueText(q).takeIf { onTime <= xp },
        reward + if (share < 1.0) " (your ${Math.round(share * 100)}%)" else "",
    ).joinToString(" · ")
}

@Composable
private fun SkillsPanel(s: JSONObject?) {
    var all by rememberSaveable { mutableStateOf(false) }
    val skills = s?.optJSONArray("skills").objects()
    val shown = if (all) skills else skills.filter { it.optInt("xp") > 0 }
    Panel("Skills", trailing = { Text(if (all) "TRAINED" else "ALL", style = label, color = Sys.dim, modifier = Modifier.clickable { all = !all }) }) {
        if (shown.isEmpty()) Hint("No skill XP yet.")
        shown.forEachIndexed { i, k ->
            if (i > 0) Spacer(Modifier.height(8.dp))
            val c = Sys.attrColor[k.optString("attr")] ?: Sys.electric
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(k.optString("name"), color = if (k.optInt("xp") > 0) Sys.text else Sys.faint, fontSize = 14.sp, modifier = Modifier.weight(1f))
                Text("Lv ${k.optInt("level")} · ${fmt(k.num("xp"))}", style = monoNum, color = Sys.dim, fontSize = 12.sp)
            }
            Spacer(Modifier.height(3.dp))
            SysBar((k.optDouble("into", 0.0) / k.optDouble("span", 1.0)).toFloat(), height = 4.dp, color = c.copy(alpha = 0.7f), color2 = c)
        }
    }
}

/** Activity chips: the 4 skills used most in the last 90 days, plus More. The last one used is picked for you. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ActivityPanel(vm: AppVM) {
    val skills = vm.config?.optJSONArray("skills").objects()
    val keys = skills.map { it.optString("key") }
    val used = vm.status?.optJSONArray("activityTop").strings().filter { it in keys }
    val top = (used + listOf("reading", "ml", "engineering", "mindfulness").filter { it in keys }).distinct().take(4)
    val last = vm.status?.optString("lastActivity")?.takeIf { it.isNotBlank() && it != "null" && it in keys }
    var picked by rememberSaveable { mutableStateOf<String?>(null) }
    var more by rememberSaveable { mutableStateOf(false) }
    val skill = picked ?: last ?: top.firstOrNull() ?: "reading"
    var min by rememberSaveable { mutableStateOf("") }
    var note by rememberSaveable { mutableStateOf("") }
    Panel("Log activity") {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            val shown = if (more) keys else (top + listOf(skill)).distinct()
            shown.forEach { k ->
                val name = skills.firstOrNull { it.optString("key") == k }?.optString("name") ?: return@forEach // config not loaded yet
                SysChip(name, selected = k == skill) { picked = k; more = false }
            }
            if (!more) SysChip("More…") { more = true }
        }
        Spacer(Modifier.height(8.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            SysField(min, { min = it.filter(Char::isDigit) }, "min", Modifier.width(84.dp), number = true)
            Spacer(Modifier.width(8.dp))
            SysField(note, { note = it }, "What (e.g. DDIA ch 5)", Modifier.weight(1f))
        }
        Spacer(Modifier.height(6.dp))
        val m = min.toIntOrNull() ?: 0
        Hint(if (m > 0) "${m} min = +${Math.round(m / 15.0 * 10)} XP" else "15 min = 10 XP")
        Spacer(Modifier.height(8.dp))
        SysButton("Log", Modifier.fillMaxWidth(), enabled = m > 0) {
            vm.logActivity(skill, m, note); min = ""; note = ""
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TestPanel(vm: AppVM, s: JSONObject?) {
    val manual = s?.optJSONArray("attributes").objects().flatMap { a -> a.optJSONArray("tests").objects().filter { !it.optBoolean("auto") } }
    var key by rememberSaveable { mutableStateOf("") }
    var value by rememberSaveable { mutableStateOf("") }
    if (manual.isEmpty()) return
    val sel = manual.firstOrNull { it.optString("key") == key } ?: manual.first()
    Panel("Record a test") {
        Hint("Tests set an attribute's base, 0 to 100: 50 is an average adult, 100 the best humans. Bench, squat, run pace, longest run (1 mi or more) and steps are read from your log automatically. Training points add on top, with no cap.")
        Spacer(Modifier.height(8.dp))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            manual.forEach { t -> SysChip(t.optString("name"), selected = t.optString("key") == sel.optString("key")) { key = t.optString("key") } }
        }
        Spacer(Modifier.height(8.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            SysField(value, { value = it }, "Result (${sel.optString("unit")})", Modifier.weight(1f), number = true)
            Spacer(Modifier.width(8.dp))
            SysButton("Record", enabled = value.toDoubleOrNull() != null) { vm.recordTest(sel.optString("key"), value.toDouble()); value = "" }
        }
    }
}

@Composable
private fun FeedPanel(s: JSONObject?) {
    Panel("Log") {
        // Attribute gains: one line per day, all attributes together.
        val gains = s?.optJSONArray("recentGains").objects()
        gains.forEach { g ->
            val day = runCatching { LocalDate.parse(g.optString("day")).format(DateTimeFormatter.ofPattern("EEE MMM d")) }.getOrDefault(g.optString("day"))
            Text("▲ $day · " + g.optJSONArray("gains").objects().joinToString("  ") { "${it.optString("short")} ${gain10(it.optDouble("points"))}" },
                color = Sys.cyan, fontSize = 13.sp)
            Spacer(Modifier.height(6.dp))
        }
        val recent = s?.optJSONArray("recent").objects()
        if (recent.isEmpty() && gains.isEmpty()) Hint("Nothing yet. Log food, lifts or a quest.")
        recent.take(10).forEachIndexed { i, e -> // latest 10
            if (i > 0) Spacer(Modifier.height(7.dp))
            Row(verticalAlignment = Alignment.Top) {
                Text("+${e.optInt("xp")}", style = monoNum, color = Sys.electric, fontSize = 13.sp, modifier = Modifier.width(44.dp))
                Column(Modifier.weight(1f)) {
                    Text(e.optString("title"), color = Sys.text, fontSize = 13.sp)
                    Text(listOfNotNull(e.optString("day"), e.optString("skill")).joinToString(" · "), color = Sys.faint, fontSize = 11.sp)
                }
            }
        }
    }
}

@Composable
fun Tag(text: String, color: Color = Sys.electric) = Text(
    text, color = color, fontSize = 11.sp, style = label,
    modifier = Modifier.border(1.dp, color.copy(alpha = 0.6f), RoundedCornerShape(2.dp)).padding(horizontal = 6.dp, vertical = 2.dp),
)
