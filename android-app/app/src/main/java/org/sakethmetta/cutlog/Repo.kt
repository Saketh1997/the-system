package org.sakethmetta.cutlog

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

/**
 * One place for data: cached reads, writes that fall back to the outbox when offline (with an optimistic change to
 * the cached day so the screen updates at once), and the flush the sync worker runs.
 */
class Repo private constructor(private val ctx: Context) {
    val prefs = Prefs(ctx)
    val api = Api(prefs)
    val dao = StoreDb.get(ctx).dao()

    suspend fun cached(path: String): Any? = dao.get(path)?.json?.let { Api.parse(it) }
    suspend fun cachedAt(path: String): Long = dao.get(path)?.at ?: 0

    /** GET from the server and remember the answer. */
    suspend fun fetch(path: String): Any? {
        val v = api.call("GET", path)
        dao.put(CacheRow(path, v?.toString() ?: "null", System.currentTimeMillis()))
        return v
    }

    data class WriteResult(val reply: JSONObject?, val queued: Boolean)

    /**
     * Sends a write. Offline: queues it, patches the cached day, and asks the sync worker to send it later.
     * Server errors (bad input, wrong token) are thrown, not queued.
     */
    suspend fun write(method: String, path: String, body: JSONObject?, label: String, date: String? = null): WriteResult {
        try {
            val r = api.call(method, path, body) as? JSONObject
            if (date != null && r != null && r.has("foods")) remember(dayPath(date), r)
            return WriteResult(r, false)
        } catch (e: IOException) {
            val id = dao.add(OutRow(method = method, path = path, body = body?.toString(), label = label, created = System.currentTimeMillis()))
            if (date != null) patchDay(date, method, path, body, id)
            runCatching { SyncWorker.kick(ctx) }
            return WriteResult(null, true)
        }
    }

    /** Remove a row from the cached day. A negative id is a queued add: drop it from the outbox instead. */
    suspend fun deleteRow(date: String, kind: String, id: Long): WriteResult {
        if (id < 0) {
            dao.drop(-id)
            val day = (cached(dayPath(date)) as? JSONObject) ?: return WriteResult(null, true)
            removeRows(day, kind, id)
            remember(dayPath(date), day)
            return WriteResult(day, true)
        }
        val r = write("DELETE", "/api/$kind/$id", null, "Delete ${kind.dropLast(1)}", null)
        val day = (cached(dayPath(date)) as? JSONObject)
        if (day != null) { removeRows(day, kind, id); remember(dayPath(date), day) }
        return r
    }

    /** Sends queued writes in order. Returns false if the network failed (the worker retries). */
    suspend fun flush(onError: (String) -> Unit = {}): Boolean {
        val touched = mutableSetOf<String>()
        for (row in dao.outbox()) {
            try {
                api.call(row.method, row.path, row.body?.let { JSONObject(it) })
                dao.drop(row.id)
                Regex("^/api/day/(\\d{4}-\\d{2}-\\d{2})/").find(row.path)?.let { touched += it.groupValues[1] }
            } catch (e: IOException) {
                return false
            } catch (e: ApiException) {
                if (e.code == 401 || e.code == 0) return true // token or address is wrong: keep the queue until fixed
                dao.drop(row.id)
                onError("Couldn't save \"${row.label}\": ${e.message}")
            }
        }
        for (d in touched) runCatching { fetch(dayPath(d)) }
        return true
    }

    private suspend fun remember(path: String, v: Any) = dao.put(CacheRow(path, v.toString(), System.currentTimeMillis()))

    private suspend fun patchDay(date: String, method: String, path: String, body: JSONObject?, outId: Long) {
        val day = (cached(dayPath(date)) as? JSONObject) ?: blankDay(date)
        val pid = -outId
        when {
            method == "POST" && path.endsWith("/foods") && body != null -> {
                day.getJSONArray("foods").put(JSONObject().put("id", pid).put("name", body.optString("name"))
                    .put("kcal", body.optDouble("kcal", 0.0)).put("protein", body.optDouble("protein", 0.0)).put("source", "pending"))
            }
            method == "POST" && path.endsWith("/sets") && body != null -> {
                repeat(body.optInt("count", 1).coerceIn(1, 10)) {
                    day.getJSONArray("sets").put(JSONObject().put("id", pid).put("exercise", body.optString("exercise"))
                        .put("reps", body.optInt("reps")).put("weight", body.optDouble("weight", 0.0))
                        .put("split", body.opt("split") ?: JSONObject.NULL).put("source", "pending"))
                }
            }
            method == "PUT" && path.endsWith("/body") && body != null -> {
                val b = day.optJSONObject("body") ?: JSONObject().also { day.put("body", it) }
                for (k in body.keys()) b.put(k, body.get(k))
            }
        }
        retotal(day)
        remember(dayPath(date), day)
    }

    private fun removeRows(day: JSONObject, kind: String, id: Long) {
        val arr = day.optJSONArray(kind) ?: return
        val keep = JSONArray()
        arr.objects().filter { it.optLong("id") != id }.forEach { keep.put(it) }
        day.put(kind, keep)
        retotal(day)
    }

    private fun retotal(day: JSONObject) {
        val foods = day.optJSONArray("foods").objects()
        day.put("totals", JSONObject().put("kcal", foods.sumOf { it.optDouble("kcal", 0.0) }.toInt())
            .put("protein", foods.sumOf { it.optDouble("protein", 0.0) }.toInt()))
    }

    companion object {
        @Volatile private var inst: Repo? = null
        fun get(ctx: Context): Repo = inst ?: synchronized(this) { inst ?: Repo(ctx.applicationContext).also { inst = it } }
        fun dayPath(date: String) = "/api/day/$date"
        fun blankDay(date: String) = JSONObject().put("date", date).put("foods", JSONArray()).put("sets", JSONArray())
            .put("body", JSONObject()).put("totals", JSONObject().put("kcal", 0).put("protein", 0))
    }
}
