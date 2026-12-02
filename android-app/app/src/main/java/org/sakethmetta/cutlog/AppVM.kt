package org.sakethmetta.cutlog

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.glance.appwidget.updateAll
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.time.LocalDate

/** A "[Ding!]" popup: level-ups first, then attribute changes, then XP awards. */
data class Ding(val title: String, val lines: List<String>, val big: Boolean)

class AppVM(app: Application) : AndroidViewModel(app) {
    val repo = Repo.get(app)
    val prefs get() = repo.prefs

    var status by mutableStateOf<JSONObject?>(null); private set
    var quests by mutableStateOf<List<JSONObject>>(emptyList()); private set
    var config by mutableStateOf<JSONObject?>(null); private set
    var meta by mutableStateOf<JSONObject?>(null); private set
    var today by mutableStateOf(LocalDate.now().toString()); private set
    var date by mutableStateOf(today); private set
    var day by mutableStateOf(Repo.blankDay(today)); private set
    var summary by mutableStateOf<List<JSONObject>>(emptyList()); private set
    var messages by mutableStateOf<List<JSONObject>>(emptyList()); private set
    var lastSession by mutableStateOf<JSONObject?>(null); private set
    /** Lift tab: last session of every exercise in the split (null = never done). */
    var lastSessions by mutableStateOf<Map<String, JSONObject?>>(emptyMap()); private set
    /** Lift tab rest timer: when the rest ends (epoch ms, 0 = off) and how long it is. Kept here so it survives tab switches. */
    var restEndAt by mutableStateOf(0L)
    var restTotalMs by mutableStateOf(90_000L)
    var optimusBusy by mutableStateOf(false); private set
    var ding by mutableStateOf<Ding?>(null)
    var toast by mutableStateOf<String?>(null)
    var banner by mutableStateOf<String?>(null); private set
    var offline by mutableStateOf(false); private set
    var refreshing by mutableStateOf(false); private set

    val pending = repo.dao.pending().stateIn(viewModelScope, SharingStarted.Eagerly, 0)

    val ui: JSONObject get() = config?.optJSONObject("ui") ?: JSONObject()
    val plan: JSONObject get() = ui.optJSONObject("plan") ?: JSONObject()

    init {
        viewModelScope.launch {
            // Cache first, so the screens open instantly (also offline).
            (repo.cached("/api/status") as? JSONObject)?.let { status = it }
            (repo.cached("/api/quests") as? JSONArray)?.let { quests = it.objects() }
            (repo.cached("/api/config") as? JSONObject)?.let { config = it }
            (repo.cached("/api/meta") as? JSONObject)?.let { meta = it }
            (repo.cached(Repo.dayPath(date)) as? JSONObject)?.let { day = it }
            (repo.cached("/api/summary?days=60") as? JSONArray)?.let { summary = it.objects() }
            (repo.cached("/api/messages") as? JSONArray)?.let { messages = it.objects() }
            refresh()
        }
    }

    private suspend fun <T> net(block: suspend () -> T): T? = try {
        block().also { offline = false; banner = null }
    } catch (e: IOException) {
        offline = true; null
    } catch (e: ApiException) {
        banner = e.message; null
    }

    /** Screenshot tests: fill the screens from saved server answers, without a server. */
    fun seed(s: JSONObject?, q: List<JSONObject>, c: JSONObject?, m: JSONObject?, d: JSONObject?, sum: List<JSONObject>, msgs: List<JSONObject>) {
        status = s; quests = q; config = c; meta = m; summary = sum; messages = msgs
        if (d != null) { date = d.optString("date", date); day = d }
        banner = null
    }

    fun refresh() = viewModelScope.launch {
        if (!prefs.configured) { banner = "Set the server token in Settings."; return@launch }
        refreshing = true
        today = LocalDate.now().toString()
        net { config = repo.fetch("/api/config") as? JSONObject }
        net { meta = repo.fetch("/api/meta") as? JSONObject }
        loadStatus()
        loadDayNow(date)
        net { summary = (repo.fetch("/api/summary?days=60") as? JSONArray).objects() }
        net { messages = (repo.fetch("/api/messages") as? JSONArray).objects() }
        refreshing = false
        runCatching { SystemWidget().updateAll(getApplication()) }
    }

    suspend fun loadStatus() {
        net { status = repo.fetch("/api/status") as? JSONObject }
        net { quests = (repo.fetch("/api/quests") as? JSONArray).objects() }
        status?.let { if (prefs.seenLevel < 0) prefs.seenLevel = it.optInt("level") }
    }

    private suspend fun loadDayNow(d: String) {
        val cached = repo.cached(Repo.dayPath(d)) as? JSONObject
        if (d == date) { if (cached != null) day = cached else if (day.optString("date") != d) day = Repo.blankDay(d) }
        net { (repo.fetch(Repo.dayPath(d)) as? JSONObject)?.let { if (d == date) day = it } }
    }

    fun goTo(d: String) {
        if (d > today) return
        date = d
        viewModelScope.launch { loadDayNow(d) }
    }

    fun shiftDate(by: Long) = goTo(LocalDate.parse(date).plusDays(by).toString())

    // ---- writes ---------------------------------------------------------------------------------------------------
    private fun write(method: String, path: String, body: JSONObject?, label: String, forDay: Boolean, after: suspend () -> Unit = {}) =
        viewModelScope.launch {
            try {
                val r = repo.write(method, path, body, label, if (forDay) date else null)
                if (r.queued) {
                    offline = true
                    toast = "Offline · \"$label\" saved here, sends when you're back online"
                    (repo.cached(Repo.dayPath(date)) as? JSONObject)?.let { day = it }
                } else {
                    r.reply?.let { if (it.has("foods")) day = it; showDing(it.optJSONObject("ding")) }
                    loadStatus()
                }
                after()
            } catch (e: ApiException) {
                toast = e.message
            }
        }

    fun addFood(name: String, kcal: Double, protein: Double) =
        write("POST", "/api/day/$date/foods", JSONObject().put("name", name).put("kcal", kcal).put("protein", protein), name, true)

    fun deleteRow(kind: String, id: Long) = viewModelScope.launch {
        try {
            val r = repo.deleteRow(date, kind, id)
            (repo.cached(Repo.dayPath(date)) as? JSONObject)?.let { day = it }
            if (!r.queued) { showDing(r.reply?.optJSONObject("ding")); loadStatus() }
        } catch (e: ApiException) { toast = e.message }
    }

    fun saveBody(fields: JSONObject) = write("PUT", "/api/day/$date/body", fields, "Body log", true)

    fun addSets(exercise: String, reps: Int, weight: Double, count: Int, split: Int?) =
        write("POST", "/api/day/$date/sets", JSONObject().put("exercise", exercise).put("reps", reps).put("weight", weight)
            .put("count", count).put("split", split ?: JSONObject.NULL), "$exercise ${count}x$reps", true)

    fun logActivity(skill: String, minutes: Int, note: String) =
        write("POST", "/api/xp/activity", JSONObject().put("skill", skill).put("minutes", minutes).put("note", note).put("date", date), "Activity", false)

    fun recordTest(key: String, value: Double, note: String = "") =
        write("POST", "/api/tests", JSONObject().put("test", key).put("value", value).put("date", today).put("note", note), "Test", false)

    fun deleteActivity(id: Long) = write("DELETE", "/api/xp/activity/$id", null, "Delete activity", false)

    private var lsJob: Job? = null
    fun loadLastSession(exercise: String) {
        lsJob?.cancel()
        if (exercise.isBlank()) { lastSession = null; return }
        lsJob = viewModelScope.launch {
            delay(250)
            val q = URLEncoder.encode(exercise, "UTF-8")
            val path = "/api/last-session?exercise=$q&before=$date"
            lastSession = (net { repo.fetch(path) } ?: repo.cached(path)) as? JSONObject
        }
    }

    fun loadLastSessions(names: List<String>) = viewModelScope.launch {
        if (names.isEmpty()) { lastSessions = emptyMap(); return@launch }
        val q = URLEncoder.encode(names.joinToString("|"), "UTF-8")
        val path = "/api/last-sessions?exercises=$q&before=$date"
        val o = (net { repo.fetch(path) } ?: repo.cached(path)) as? JSONObject ?: return@launch
        lastSessions = names.associateWith { o.optJSONObject(it) }
    }

    fun startRest(ms: Long = restTotalMs) { restTotalMs = ms; restEndAt = System.currentTimeMillis() + ms }

    /** voice = conversation mode: the server answers in short spoken sentences, and onReply gets the text to read
     *  aloud (null when Optimus could not answer). */
    fun askOptimus(text: String, voice: Boolean = false, onReply: ((String?) -> Unit)? = null) = viewModelScope.launch {
        if (text.isBlank() || optimusBusy) { onReply?.invoke(null); return@launch }
        var spoken: String? = null
        optimusBusy = true
        messages = messages + JSONObject().put("role", "user").put("content", text).put("id", -1)
        try {
            val body = JSONObject().put("text", text).put("date", date)
            if (voice) body.put("voice", true)
            val r = repo.api.call("POST", "/api/optimus", body) as? JSONObject
            spoken = r?.optString("reply")?.takeIf { it.isNotBlank() }
            showDing(r?.optJSONObject("ding"))
            net { messages = (repo.fetch("/api/messages") as? JSONArray).objects() }
            loadDayNow(date)
            loadStatus()
        } catch (e: IOException) {
            messages = messages + JSONObject().put("role", "assistant").put("content", "Offline. Optimus needs the server; try again when you're online.").put("id", -2)
            spoken = "I'm offline. Optimus needs the server."
        } catch (e: ApiException) {
            messages = messages + JSONObject().put("role", "assistant").put("content", "Error: ${e.message}").put("id", -2)
            spoken = "Something went wrong. ${e.message}"
        } finally {
            optimusBusy = false
            onReply?.invoke(spoken)
        }
    }

    fun syncHealth() = viewModelScope.launch {
        try {
            val done = Health.sync(getApplication(), repo, force = true)
            toast = if (done.isEmpty()) "Health Connect: nothing new" else "Health Connect: " + done.joinToString("; ")
            loadDayNow(date); loadStatus()
        } catch (e: Exception) { toast = "Health Connect: ${e.message}" }
    }

    /** The "[ DING! ]" window for every write that paid XP; "[ LEVEL UP ]" (big) only for a new level.
     *  Attribute gains show on one line, x10 like the Status tab ("STR +0.9  END +0.2"). */
    fun showDing(d: JSONObject?) {
        if (d == null) return
        val lines = mutableListOf<String>()
        var title = "[ NOTICE ]"
        var big = false
        for (u in d.optJSONArray("levelUps").objects()) {
            if (u.optString("what") == "Level") {
                title = "[ LEVEL UP ]"; big = true
                lines += "Level ${u.optInt("level")} reached"
                lines += "Rank: ${u.optString("rank")}"
                prefs.seenLevel = maxOf(prefs.seenLevel, u.optInt("level"))
            } else lines += "${u.optString("what")} is now level ${u.optInt("level")}"
        }
        val ups = d.optJSONArray("attrUps").objects().filter { it.optDouble("gain") > 0 }
        if (ups.isNotEmpty()) lines += ups.joinToString("  ") { "${it.optString("short")} ${org.sakethmetta.cutlog.ui.gain10(it.optDouble("gain"))}" }
        val aw = d.optJSONArray("awards").objects()
        aw.take(4).forEach { lines += "+${it.optInt("xp")} ${it.optString("skillName")} · ${it.optString("title")}" }
        if (aw.size > 4) lines += "+${aw.drop(4).sumOf { it.optInt("xp") }} XP more"
        if (lines.isEmpty()) return
        if (title == "[ NOTICE ]" && aw.isNotEmpty()) title = "[ DING! ]"
        ding = Ding(title, lines, big)
    }
}
