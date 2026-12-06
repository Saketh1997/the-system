package org.sakethmetta.cutlog

import android.content.Context
import androidx.glance.appwidget.updateAll
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import org.json.JSONObject
import java.time.LocalDate
import java.util.concurrent.TimeUnit

/**
 * Background sync: sends the offline outbox, pulls Health Connect into the day log, refreshes status + quests for the
 * widget, and announces a level-up that happened elsewhere (a Vikunja quest via Chip, the hourly catch-up).
 */
class SyncWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        Updater.check(applicationContext) // at most every 6 hours
        val ctx = applicationContext
        val repo = Repo.get(ctx)
        if (!repo.prefs.configured) return Result.success()
        val ok = repo.flush { msg -> Notify.post(ctx, Notify.ID_ERROR, "The System", msg) }
        if (repo.prefs.health) runCatching { Health.sync(ctx, repo, force = false) }
        runCatching {
            val st = repo.fetch("/api/status") as? JSONObject
            repo.fetch("/api/quests")
            repo.fetch(Repo.dayPath(LocalDate.now().toString()))
            if (st != null) Notify.levelCheck(ctx, repo.prefs, st)
        }
        runCatching { SystemWidget().updateAll(ctx) }
        return if (ok) Result.success() else Result.retry()
    }

    companion object {
        private val net = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        /** Run soon (when online): after an offline write, or when the app opens. */
        fun kick(ctx: Context) {
            WorkManager.getInstance(ctx).enqueueUniqueWork(
                "system-sync", ExistingWorkPolicy.REPLACE,
                OneTimeWorkRequestBuilder<SyncWorker>().setConstraints(net).build(),
            )
        }

        /** Every 15 minutes (Android's minimum), so the widget and Health Connect stay current. */
        fun schedule(ctx: Context) {
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(
                "system-periodic", ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequestBuilder<SyncWorker>(15, TimeUnit.MINUTES).setConstraints(net).build(),
            )
        }
    }
}
