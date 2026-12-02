package com.tmmstudios.wallpapers.upload

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class UploadBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        UploadScheduler.start(context.applicationContext)
    }
}
