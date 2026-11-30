package org.sakethmetta.cutlog

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.DistanceRecord
import androidx.health.connect.client.records.ExerciseSessionRecord
import androidx.health.connect.client.records.SleepSessionRecord
import androidx.health.connect.client.records.StepsRecord
import androidx.health.connect.client.records.WeightRecord
import androidx.health.connect.client.request.AggregateRequest
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import org.json.JSONObject
import java.time.Duration
import java.time.LocalDate
import java.time.ZoneId
import kotlin.math.roundToInt

/**
 * Health Connect -> the day log. Fills steps, sleep, runs (miles + minutes), other cardio minutes and the morning
 * weight from the phone or watch, so END/DEX tests and XP come from measured data.
 * It only raises a value (or fills an empty one); it never lowers what you typed. Weight only fills an empty day.
 */
object Health {
    val PERMS = setOf(
        HealthPermission.getReadPermission(StepsRecord::class),
        HealthPermission.getReadPermission(SleepSessionRecord::class),
        HealthPermission.getReadPermission(ExerciseSessionRecord::class),
        HealthPermission.getReadPermission(DistanceRecord::class),
        HealthPermission.getReadPermission(WeightRecord::class),
    )

    private val RUNS = setOf(ExerciseSessionRecord.EXERCISE_TYPE_RUNNING, ExerciseSessionRecord.EXERCISE_TYPE_RUNNING_TREADMILL)
    // Not cardio: lifting is logged as sets, and walks are already in steps.
    private val NOT_CARDIO = setOf(
        ExerciseSessionRecord.EXERCISE_TYPE_STRENGTH_TRAINING, ExerciseSessionRecord.EXERCISE_TYPE_WEIGHTLIFTING,
        ExerciseSessionRecord.EXERCISE_TYPE_CALISTHENICS, ExerciseSessionRecord.EXERCISE_TYPE_WALKING,
        ExerciseSessionRecord.EXERCISE_TYPE_STRETCHING, ExerciseSessionRecord.EXERCISE_TYPE_YOGA,
    )

    fun available(ctx: Context) = HealthConnectClient.getSdkStatus(ctx) == HealthConnectClient.SDK_AVAILABLE

    suspend fun granted(ctx: Context): Boolean =
        available(ctx) && HealthConnectClient.getOrCreate(ctx).permissionController.getGrantedPermissions().containsAll(PERMS)

    data class DayRead(val steps: Long?, val sleepH: Double?, val runMi: Double?, val runMin: Double?, val cardioMin: Double?, val weightLb: Double?)

    suspend fun read(ctx: Context, date: LocalDate): DayRead {
        val hc = HealthConnectClient.getOrCreate(ctx)
        val zone = ZoneId.systemDefault()
        val start = date.atStartOfDay(zone).toInstant()
        val end = date.plusDays(1).atStartOfDay(zone).toInstant()
        val day = TimeRangeFilter.between(start, end)

        val steps = hc.aggregate(AggregateRequest(setOf(StepsRecord.COUNT_TOTAL), day))[StepsRecord.COUNT_TOTAL]

        // Sleep belongs to the day you woke up.
        val sleeps = hc.readRecords(ReadRecordsRequest(SleepSessionRecord::class, TimeRangeFilter.between(start.minus(Duration.ofHours(14)), end)))
            .records.filter { !it.endTime.isBefore(start) && it.endTime.isBefore(end) }
        val sleepMin = sleeps.sumOf { Duration.between(it.startTime, it.endTime).toMinutes() }

        val sessions = hc.readRecords(ReadRecordsRequest(ExerciseSessionRecord::class, day)).records
        var runMi = 0.0
        var runMin = 0.0
        var cardio = 0.0
        for (s in sessions) {
            val min = Duration.between(s.startTime, s.endTime).toSeconds() / 60.0
            when (s.exerciseType) {
                in RUNS -> {
                    runMin += min
                    val d = hc.aggregate(AggregateRequest(setOf(DistanceRecord.DISTANCE_TOTAL), TimeRangeFilter.between(s.startTime, s.endTime)))
                    runMi += d[DistanceRecord.DISTANCE_TOTAL]?.inMiles ?: 0.0
                }
                in NOT_CARDIO -> {}
                else -> cardio += min
            }
        }

        val weight = hc.readRecords(ReadRecordsRequest(WeightRecord::class, day)).records.maxByOrNull { it.time }?.weight?.inPounds

        return DayRead(
            steps = steps,
            sleepH = if (sleepMin > 0) (sleepMin / 15.0).roundToInt() * 0.25 else null,
            runMi = if (runMi > 0.05) (runMi * 100).roundToInt() / 100.0 else null,
            runMin = if (runMin > 0) (runMin * 10).roundToInt() / 10.0 else null,
            cardioMin = if (cardio >= 1) cardio.roundToInt().toDouble() else null,
            weightLb = weight?.let { (it * 10).roundToInt() / 10.0 },
        )
    }

    /** What to send to PUT /body for one day, given what is already logged. Empty when nothing would change. */
    fun changes(cur: JSONObject, r: DayRead): JSONObject {
        val out = JSONObject()
        fun raise(k: String, v: Double?) { if (v != null && v > (cur.num(k) ?: -1.0) + 1e-9) out.put(k, v) }
        raise("steps", r.steps?.toDouble())
        raise("sleep_h", r.sleepH)
        raise("cardio_min", r.cardioMin)
        // Runs come as a pair, so the pace stays consistent.
        if (r.runMi != null && r.runMin != null && r.runMi > (cur.num("run_mi") ?: 0.0) + 0.01) { out.put("run_mi", r.runMi); out.put("run_min", r.runMin) }
        if (r.weightLb != null && cur.num("weight") == null) out.put("weight", r.weightLb)
        return out
    }

    /** Syncs today and the 2 days before. Returns a short summary of what changed. */
    suspend fun sync(ctx: Context, repo: Repo, force: Boolean): List<String> {
        if (!repo.prefs.health || !granted(ctx)) return emptyList()
        if (!force && System.currentTimeMillis() - repo.prefs.lastHealthSync < 10 * 60_000) return emptyList()
        val done = mutableListOf<String>()
        val today = LocalDate.now()
        for (back in 0..2) {
            val date = today.minusDays(back.toLong())
            val r = read(ctx, date)
            val dayObj = (runCatching { repo.fetch(Repo.dayPath(date.toString())) }.getOrNull() ?: repo.cached(Repo.dayPath(date.toString()))) as? JSONObject
            val cur = dayObj?.optJSONObject("body") ?: JSONObject()
            val ch = changes(cur, r)
            if (ch.length() == 0) continue
            repo.write("PUT", "${Repo.dayPath(date.toString())}/body", ch, "Health Connect $date", date.toString())
            done += "$date: " + ch.keys().asSequence().joinToString(", ") { "$it ${ch.get(it)}" }
        }
        repo.prefs.lastHealthSync = System.currentTimeMillis()
        return done
    }
}
