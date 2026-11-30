package org.sakethmetta.cutlog

import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Talks to the real server (read-only, plus one outbox round trip on a far-past day that is cleaned up).
 * Runs only with SYSTEM_TOKEN set: SYSTEM_TOKEN=... ./gradlew testDebugUnitTest --tests '*LiveApiTest*'
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class LiveApiTest {
    private val token = System.getenv("SYSTEM_TOKEN") ?: ""

    @Test fun readsAndOutbox() = runBlocking {
        assumeTrue(token.isNotBlank())
        val repo = Repo.get(ApplicationProvider.getApplicationContext())
        repo.prefs.server = "https://system.sakethmetta.org"
        repo.prefs.token = token
        val st = repo.fetch("/api/status") as JSONObject
        assertTrue(st.has("level") && st.optJSONArray("attributes")!!.length() == 5)
        assertTrue(repo.fetch("/api/quests") is JSONArray)
        assertTrue((repo.cached("/api/status") as JSONObject).optInt("level") == st.optInt("level"))
        println("LIVE level=${st.optInt("level")} quests=${(repo.cached("/api/quests") as JSONArray).length()}")

        // Offline write -> queued + optimistic day -> flush sends it -> server has it -> delete it again.
        val day = "2001-01-01"
        repo.prefs.server = "http://127.0.0.1:9"
        val r = repo.write("POST", "/api/day/$day/foods", JSONObject().put("name", "outbox test").put("kcal", 1).put("protein", 0), "outbox test", day)
        assertTrue(r.queued)
        assertEquals(1, (repo.cached(Repo.dayPath(day)) as JSONObject).getJSONArray("foods").length())
        repo.prefs.server = "https://system.sakethmetta.org"
        assertTrue(repo.flush())
        assertTrue(repo.dao.outbox().isEmpty())
        val foods = (repo.fetch(Repo.dayPath(day)) as JSONObject).getJSONArray("foods").objects().filter { it.optString("name") == "outbox test" }
        assertEquals(1, foods.size)
        foods.forEach { repo.api.call("DELETE", "/api/foods/${it.optLong("id")}") }
        assertEquals(0, (repo.fetch(Repo.dayPath(day)) as JSONObject).getJSONArray("foods").length())
        println("LIVE outbox round trip ok")
    }
}
