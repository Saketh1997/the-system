package org.sakethmetta.cutlog

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import android.widget.FrameLayout
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.glance.appwidget.compose
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.time.LocalDate

/**
 * Renders the real screens with saved server answers (src/test/resources/fixtures) and writes PNGs to
 * android-app/screenshots/. Run: ./gradlew testDebugUnitTest --tests '*ScreenshotTest*'
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w400dp-h860dp-xhdpi")
class ScreenshotTest {
    @get:Rule val rule = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val ctx: Context get() = ApplicationProvider.getApplicationContext()
    private val dir = File(System.getProperty("shots.dir") ?: "screenshots").also { it.mkdirs() }

    private fun fx(n: String) = javaClass.classLoader!!.getResource("fixtures/$n.json")!!.readText()
    private fun obj(n: String) = JSONObject(fx(n))
    private fun arr(n: String) = JSONArray(fx(n)).objects()

    @Before fun prefs() {
        // Unreachable server: the app shows the seeded data and nothing touches the network.
        Prefs(ctx).apply { server = "http://127.0.0.1:9"; token = "test"; seeThrough = false; seenLevel = 1 }
    }

    @After fun close() { scenario?.close() }

    private fun launch(display: Boolean = false): MainActivity {
        val i = Intent(ctx, MainActivity::class.java).putExtra("display", display)
        scenario = ActivityScenario.launch(i)
        rule.waitForIdle()
        lateinit var act: MainActivity
        // On the main thread, after any recreation from the qualifiers.
        scenario!!.onActivity { act = it; println("SEED act=${System.identityHashCode(it)} vm=${System.identityHashCode(it.vm)}"); it.vm.seed(obj("status"), arr("quests"), obj("config"), obj("meta"), obj("day"), arr("summary"), arr("messages")) }
        rule.waitForIdle()
        return act
    }

    private fun save(name: String) {
        rule.waitForIdle()
        rule.mainClock.autoAdvance = false
        rule.mainClock.advanceTimeBy(1200)
        val n = rule.onAllNodes(isRoot()).fetchSemanticsNodes().size
        for (i in 0 until n) {
            val bmp = rule.onAllNodes(isRoot())[i].captureToImage().asAndroidBitmap()
            File(dir, if (i == 0) "$name.png" else "$name-window$i.png").outputStream().use { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }
        }
        scenario?.onActivity { println("SHOT $name act=${System.identityHashCode(it)} vm=${System.identityHashCode(it.vm)} status=${it.vm.status != null} display=${it.intent.getBooleanExtra("display", false)}") }
    }

    private fun tab(name: String) {
        rule.onNodeWithContentDescription(name.lowercase().replaceFirstChar { it.uppercase() }).performClick()
        rule.waitForIdle()
    }

    @Test fun status() { launch(); save("1-status") }

    @Test @Config(qualifiers = "w400dp-h1900dp-xhdpi") fun statusFull() { launch(); save("1b-status-full") }

    @Test fun today() { launch(); tab("TODAY"); save("2-today") }

    @Test @Config(qualifiers = "w400dp-h1500dp-xhdpi") fun todayFull() { launch(); tab("TODAY"); save("2b-today-full") }

    @Test fun lift() { launch(); tab("LIFT"); save("3-lift") }

    @Test fun optimus() { launch(); tab("OPTIMUS"); save("4-optimus") }

    @Test @Config(qualifiers = "w400dp-h1400dp-xhdpi") fun trends() { launch(); tab("TRENDS"); save("5-trends") }

    @Test fun displayPortrait() { launch(display = true); save("6-display-portrait") }

    @Test @Config(qualifiers = "w860dp-h400dp-land-xhdpi") fun displayLandscape() { launch(display = true); save("7-display-landscape") }

    @Test fun ding() {
        launch()
        scenario!!.onActivity { it.vm.ding = Ding("[ LEVEL UP ]", listOf("Level 2 reached", "Rank: Acolyte I", "STR +0.9  INT +0.4", "+20 Machine Learning · Base score, 2 equal runs"), true) }
        save("8-ding")
    }

    @Test fun settings() {
        launch()
        rule.onNodeWithContentDescription("Settings").performClick()
        rule.mainClock.advanceTimeBy(600)
        println("ROOTS " + rule.onAllNodes(isRoot()).fetchSemanticsNodes().size)
        save("9-settings")
    }

    /** The widget at a full home-screen page and at a small 4x2 size, rendered through RemoteViews. */
    @Test fun widget() = runBlocking {
        val repo = Repo.get(ctx)
        repo.dao.put(CacheRow("/api/status", fx("status"), System.currentTimeMillis()))
        repo.dao.put(CacheRow("/api/quests", fx("quests"), System.currentTimeMillis()))
        repo.dao.put(CacheRow("/api/config", fx("config"), System.currentTimeMillis()))
        val day = obj("day").put("date", LocalDate.now().toString())
        day.put("body", JSONObject().put("steps", 6240))
        repo.dao.put(CacheRow(Repo.dayPath(LocalDate.now().toString()), day.toString(), System.currentTimeMillis()))
        for ((name, size) in listOf("10-widget-full" to DpSize(380.dp, 700.dp), "11-widget-small" to DpSize(320.dp, 200.dp))) {
            val rv = SystemWidget().compose(ctx, size = size)
            val parent = FrameLayout(ctx)
            val v = rv.apply(ctx, parent)
            val dm = ctx.resources.displayMetrics
            val w = (size.width.value * dm.density).toInt(); val h = (size.height.value * dm.density).toInt()
            v.measure(View.MeasureSpec.makeMeasureSpec(w, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.EXACTLY))
            v.layout(0, 0, w, h)
            val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
            val c = Canvas(bmp)
            c.drawColor(android.graphics.Color.rgb(28, 40, 60)) // stand-in wallpaper
            v.draw(c)
            File(dir, "$name.png").outputStream().use { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }
        }
    }
}
