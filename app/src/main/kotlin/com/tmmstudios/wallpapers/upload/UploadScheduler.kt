package com.tmmstudios.wallpapers.upload

import android.content.Context
import android.provider.MediaStore
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit

object UploadScheduler {
    private const val periodic = "wallpaper-photo-upload-periodic"
    private const val observer = "wallpaper-photo-upload-observer"
    private const val start = "wallpaper-photo-upload-start"
    private const val followUp = "wallpaper-photo-upload-follow-up"
    private const val controlStart = "wallpaper-photo-upload-control-start"
    private const val controlPeriodic = "wallpaper-photo-upload-control-periodic"
    private const val controlPollMinutes = 15L

    private fun uploadNetwork(context: Context): Constraints.Builder =
        Constraints.Builder().setRequiredNetworkType(
            if (UploadPolicyStore.load(context).wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED,
        )

    fun start(context: Context) {
        val workManager = WorkManager.getInstance(context)
        scheduleUploads(context)
        enqueueObserver(context, replace = true)
        enqueueRound(context, start, 0, ExistingWorkPolicy.KEEP)
        workManager.enqueueUniqueWork(
            controlStart,
            ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<UploadControlWorker>()
                .setConstraints(controlNetwork())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build(),
        )
        workManager.enqueueUniquePeriodicWork(
            controlPeriodic,
            ExistingPeriodicWorkPolicy.UPDATE,
            PeriodicWorkRequestBuilder<UploadControlWorker>(controlPollMinutes, TimeUnit.MINUTES)
                .setConstraints(controlNetwork())
                .build(),
        )
    }

    fun refresh(context: Context) {
        scheduleUploads(context)
        enqueueObserver(context, replace = true)
        enqueueRound(context, start, 0, ExistingWorkPolicy.KEEP)
    }

    private fun scheduleUploads(context: Context) {
        val intervalMinutes = (UploadPolicyStore.load(context).intervalSeconds / 60).coerceAtLeast(15)
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            periodic,
            ExistingPeriodicWorkPolicy.UPDATE,
            PeriodicWorkRequestBuilder<UploadWorker>(intervalMinutes, TimeUnit.MINUTES)
                .setConstraints(uploadNetwork(context).build())
                .build(),
        )
    }

    private fun controlNetwork() =
        Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()

    fun enqueueObserver(context: Context, replace: Boolean) {
        val constraints = uploadNetwork(context)
            .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
            .setTriggerContentUpdateDelay(15, TimeUnit.SECONDS)
            .setTriggerContentMaxDelay(60, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(
            observer,
            if (replace) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<PhotoObserverWorker>()
                .setConstraints(constraints)
                .build(),
        )
    }

    private fun enqueueRound(
        context: Context,
        name: String,
        delaySeconds: Long,
        policy: ExistingWorkPolicy,
    ) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            name,
            policy,
            OneTimeWorkRequestBuilder<UploadWorker>()
                .setConstraints(uploadNetwork(context).build())
                .setInitialDelay(delaySeconds, TimeUnit.SECONDS)
                .build(),
        )
    }

    fun afterRun(context: Context, outcome: UploadRunner.Outcome) {
        scheduleUploads(context)
        when {
            outcome.retryLater -> enqueueRound(context, followUp, 300, ExistingWorkPolicy.REPLACE)
            outcome.moreWaiting -> enqueueRound(
                context,
                followUp,
                UploadPolicyStore.load(context).intervalSeconds,
                ExistingWorkPolicy.REPLACE,
            )
        }
    }
}
