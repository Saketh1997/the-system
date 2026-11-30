package org.sakethmetta.cutlog

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.LocalSize
import androidx.glance.action.actionStartActivity
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.LinearProgressIndicator
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.width
import androidx.glance.text.FontFamily
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import org.json.JSONArray
import org.json.JSONObject
import org.sakethmetta.cutlog.ui.attr10
import org.sakethmetta.cutlog.ui.consistencyText
import org.sakethmetta.cutlog.ui.questLine
import java.text.SimpleDateFormat
import java.time.LocalDate
import java.util.Date
import java.util.Locale

/**
 * Home-screen widget in the System look. Stretch it to a full page: it shows level, rank and the XP bar, the five
 * attributes, as many priority quests as fit, and today's intake. Reads the app's cache (the sync worker refreshes
 * it every 15 minutes), so it never blocks on the network.
 */
class SystemWidget : GlanceAppWidget() {
    override val sizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val repo = Repo.get(context)
        val status = repo.cached("/api/status") as? JSONObject
        val quests = (repo.cached("/api/quests") as? JSONArray).objects()
        val day = repo.cached(Repo.dayPath(LocalDate.now().toString())) as? JSONObject
        val plan = (repo.cached("/api/config") as? JSONObject)?.optJSONObject("ui")?.optJSONObject("plan") ?: JSONObject()
        val at = repo.cachedAt("/api/status")
        provideContent { Body(status, quests, day, plan, at) }
    }

    private object C {
        val bg = ColorProvider(Color(0x99041226)) // glass: wallpaper shows through
        val cyan = ColorProvider(Color(0xFF3DF2FF))
        val electric = ColorProvider(Color(0xFF00B4FF))
        val text = ColorProvider(Color(0xFFE6F7FF))
        val dim = ColorProvider(Color(0xFF7FB8D9))
        val faint = ColorProvider(Color(0xFF3E6A8A))
        val track = ColorProvider(Color(0xFF0A2340))
        val line = ColorProvider(Color(0x5500B4FF))
        val boss = ColorProvider(Color(0xFFFFB020)) // amber: no red on the status views
        val attr = mapOf(
            "str" to Color(0xFFFF6B5A), "dex" to Color(0xFF3DFFB0), "int" to Color(0xFF4DA8FF),
            "wis" to Color(0xFFB98CFF), "end" to Color(0xFFFFB020),
        ).mapValues { ColorProvider(it.value) }
    }

    private fun mono(size: TextUnit, color: ColorProvider = C.text, bold: Boolean = false) =
        TextStyle(color = color, fontSize = size, fontFamily = FontFamily.Monospace, fontWeight = if (bold) FontWeight.Bold else FontWeight.Normal)

    private fun plain(size: TextUnit, color: ColorProvider = C.text) = TextStyle(color = color, fontSize = size)

    @Composable
    private fun Body(s: JSONObject?, quests: List<JSONObject>, day: JSONObject?, plan: JSONObject, at: Long) {
        val size: DpSize = LocalSize.current
        val tall = size.height
        Box(
            GlanceModifier.fillMaxSize().cornerRadius(16.dp).background(C.bg).padding(14.dp)
                .clickable(actionStartActivity<MainActivity>()),
        ) {
            Column(GlanceModifier.fillMaxSize()) {
                Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text("[ THE SYSTEM ]", style = mono(11.sp, C.cyan, true))
                    Spacer(GlanceModifier.defaultWeight())
                    if (at > 0) Text(SimpleDateFormat("HH:mm", Locale.US).format(Date(at)), style = mono(10.sp, C.faint))
                }
                Spacer(GlanceModifier.height(8.dp))
                if (s == null) {
                    Text("Open The System once to sign in.", style = plain(13.sp, C.dim))
                    return@Column
                }
                // Glance drops children past 10 per Row/Column, so each part is its own Column.
                LevelBlock(s, tall)
                AttrBlock(s.optJSONArray("attributes").objects(), tall)
                val showToday = tall > 360.dp && day != null
                val used = (if (tall > 420.dp) 300 else 210) + (if (showToday) 70 else 0)
                val fit = ((tall.value - used) / 38f).toInt().coerceIn(0, 9)
                if (fit > 0 && quests.isNotEmpty()) QuestBlock(quests.take(fit.coerceAtMost(3)))
                if (showToday) {
                    Spacer(GlanceModifier.defaultWeight())
                    TodayBlock(day!!, plan)
                }
            }
        }
    }

    @Composable
    private fun LevelBlock(s: JSONObject, tall: androidx.compose.ui.unit.Dp) {
        Column(GlanceModifier.fillMaxWidth()) {
                Row(verticalAlignment = Alignment.Bottom) {
                    Text("LV", style = mono(11.sp, C.dim))
                    Spacer(GlanceModifier.width(4.dp))
                    Text("${s.optInt("level")}", style = mono(if (tall > 300.dp) 40.sp else 30.sp, C.cyan, true))
                    Spacer(GlanceModifier.width(10.dp))
                    Column {
                        Text(s.optString("rank"), style = TextStyle(color = C.text, fontSize = 15.sp, fontWeight = FontWeight.Bold), maxLines = 1)
                        Text((if (s.optInt("today") > 0) "+${s.optInt("today")} today · " else "") + consistencyText(s), style = mono(11.sp, C.dim), maxLines = 1)
                    }
                }
                Spacer(GlanceModifier.height(8.dp))
                val into = s.optDouble("into", 0.0); val span = s.optDouble("span", 1.0)
                LinearProgressIndicator(
                    progress = (into / span).toFloat().coerceIn(0f, 1f),
                    modifier = GlanceModifier.fillMaxWidth().height(10.dp).cornerRadius(2.dp),
                    color = C.cyan, backgroundColor = C.track,
                )
                Spacer(GlanceModifier.height(3.dp))
                Text("EXP ${into.toInt()} / ${span.toInt()} · ${s.optInt("total")} total", style = mono(10.sp, C.electric))
        }
    }

    @Composable
    private fun AttrBlock(attrs: List<JSONObject>, tall: androidx.compose.ui.unit.Dp) {
        Column(GlanceModifier.fillMaxWidth().padding(top = 10.dp)) {
                Rule("ATTRIBUTES")
                if (tall > 420.dp) {
                    attrs.forEach { a ->
                        val c = C.attr[a.optString("key")] ?: C.electric
                        Row(GlanceModifier.fillMaxWidth().padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(a.optString("short"), style = mono(12.sp, c, true), modifier = GlanceModifier.width(40.dp))
                            LinearProgressIndicator(
                                progress = (a.optDouble("score", 5.0) / 10.0).toFloat().coerceIn(0f, 1f),
                                modifier = GlanceModifier.defaultWeight().height(6.dp), color = c, backgroundColor = C.track,
                            )
                            Text(attr10(a.optDouble("score", 5.0)), style = mono(12.sp, C.text, true), modifier = GlanceModifier.width(44.dp).padding(start = 8.dp))
                        }
                    }
                } else {
                    Row(GlanceModifier.fillMaxWidth()) {
                        attrs.forEach { a ->
                            Column(GlanceModifier.defaultWeight(), horizontalAlignment = Alignment.CenterHorizontally) {
                                Text(a.optString("short"), style = mono(10.sp, C.attr[a.optString("key")] ?: C.electric, true))
                                Text(attr10(a.optDouble("score", 5.0)), style = mono(14.sp, C.text, true))
                            }
                        }
                    }
                }

        }
    }

    @Composable
    private fun QuestBlock(quests: List<JSONObject>) {
        Column(GlanceModifier.fillMaxWidth().padding(top = 10.dp)) {
                    Rule("PRIORITY QUESTS")
                    quests.forEach { q ->
                        val c = if (q.optBoolean("boss")) C.boss else (C.attr[q.optString("attr")] ?: C.electric)
                        Row(
                            GlanceModifier.fillMaxWidth().padding(vertical = 3.dp)
                                .clickable(actionStartActivity(Intent(Intent.ACTION_VIEW, Uri.parse(q.optString("url"))))),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Box(GlanceModifier.width(3.dp).height(28.dp).background(c)) {}
                            Spacer(GlanceModifier.width(8.dp))
                            Column(GlanceModifier.defaultWeight()) {
                                Text(q.optString("title"), style = plain(12.sp), maxLines = 2)
                                Text(questLine(q), style = plain(10.sp, C.dim), maxLines = 1)
                            }
                            Text(q.optString("short"), style = mono(10.sp, c, true))
                        }
                    }
        }
    }

    @Composable
    private fun TodayBlock(day: JSONObject, plan: JSONObject) {
        Column(GlanceModifier.fillMaxWidth()) {
                    Rule("TODAY")
                    val t = day.optJSONObject("totals") ?: JSONObject()
                    val b = day.optJSONObject("body") ?: JSONObject()
                    Row(GlanceModifier.fillMaxWidth()) {
                        Stat("KCAL", "${t.optInt("kcal")}", "/${plan.optInt("hi", 2400)}")
                        Stat("PROT", "${t.optInt("protein")}g", "/${plan.optInt("protein", 150)}g")
                        Stat("STEPS", b.num("steps")?.toInt()?.toString() ?: "–", "/7000")
                        Stat("SETS", "${day.optJSONArray("sets")?.length() ?: 0}", "")
                    }
        }
    }

    @Composable
    private fun Rule(title: String) {
        Row(GlanceModifier.fillMaxWidth().padding(bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("◆ $title", style = mono(10.sp, C.electric, true))
            Spacer(GlanceModifier.width(6.dp))
            Box(GlanceModifier.defaultWeight().height(1.dp).background(C.line)) {}
        }
    }

    @Composable
    private fun androidx.glance.layout.RowScope.Stat(k: String, v: String, sub: String) {
        Column(GlanceModifier.defaultWeight()) {
            Text(k, style = mono(9.sp, C.dim))
            Text(v, style = mono(14.sp, C.text, true))
            if (sub.isNotEmpty()) Text(sub, style = mono(9.sp, C.faint))
        }
    }
}

class SystemWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = SystemWidget()
}
