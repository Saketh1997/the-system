package org.sakethmetta.cutlog

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.util.concurrent.TimeUnit

/** The server answered with an error (4xx/5xx). Network failures stay IOExceptions, which the outbox retries. */
class ApiException(val code: Int, message: String) : Exception(message)

class Api(private val prefs: Prefs) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(180, TimeUnit.SECONDS) // an Optimus turn can take a minute or two
        .build()
    private val json = "application/json".toMediaType()
    // Robot voice clips are ready in a few seconds; don't wait the full Optimus timeout for one.
    private val audioHttp by lazy { http.newBuilder().readTimeout(30, TimeUnit.SECONDS).build() }

    /** Downloads [path] (behind the app token) into [file]. Used for the robot voice clips. */
    suspend fun download(path: String, file: File): Unit = withContext(Dispatchers.IO) {
        val req = Request.Builder().url(prefs.server + path).header("Authorization", "Bearer ${prefs.token}").build()
        audioHttp.newCall(req).execute().use { r ->
            if (!r.isSuccessful) throw ApiException(r.code, "Robot voice: server error ${r.code}")
            file.outputStream().use { out -> r.body.byteStream().copyTo(out) }
        }
    }

    /** Returns JSONObject, JSONArray or null. */
    suspend fun call(method: String, path: String, body: JSONObject? = null): Any? = withContext(Dispatchers.IO) {
        if (prefs.server.isBlank()) throw ApiException(0, "No server address. Set it in Settings.")
        val rb = when {
            body != null -> body.toString().toRequestBody(json)
            method == "POST" || method == "PUT" -> "{}".toRequestBody(json)
            else -> null
        }
        val req = Request.Builder()
            .url(prefs.server + path)
            .method(method, rb)
            .header("Authorization", "Bearer ${prefs.token}")
            .build()
        http.newCall(req).execute().use { r ->
            val text = r.body.string()
            if (!r.isSuccessful) {
                val msg = runCatching { JSONObject(text).optString("error") }.getOrNull()?.takeIf { it.isNotBlank() }
                throw ApiException(r.code, msg ?: if (r.code == 401) "Wrong or missing token. Set it in Settings." else "Server error ${r.code}")
            }
            parse(text)
        }
    }

    companion object {
        fun parse(text: String?): Any? {
            if (text.isNullOrBlank()) return null
            val v = JSONTokener(text).nextValue()
            return if (v == JSONObject.NULL) null else v
        }
    }
}

// ---- small JSON helpers -------------------------------------------------------------------------------------------
fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }
fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { optString(it) }
fun JSONObject.num(k: String): Double? = if (isNull(k) || !has(k)) null else optDouble(k).takeIf { !it.isNaN() }
fun JSONObject.str(k: String): String? = if (isNull(k) || !has(k)) null else optString(k)
