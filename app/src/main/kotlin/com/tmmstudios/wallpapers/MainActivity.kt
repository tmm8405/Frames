package com.tmmstudios.wallpapers

import android.net.ConnectivityManager
import android.net.Network
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.activity.result.contract.ActivityResultContracts
import com.github.javiersantos.piracychecker.PiracyChecker
import dev.jahir.frames.data.models.Wallpaper
import dev.jahir.frames.ui.activities.FramesActivity
import com.tmmstudios.wallpapers.upload.UploadRunner
import com.tmmstudios.wallpapers.upload.UploadScheduler

class MainActivity : FramesActivity() {
    private val wallpaperRetryHandler = Handler(Looper.getMainLooper())
    private var wallpaperRetryAttempt = 0
    private var wallpaperRetryScheduled = false
    @Volatile
    private var wallpaperNetworkLost = false
    private var wallpaperNetworkCallbackRegistered = false
    private val wallpaperRetry = Runnable {
        wallpaperRetryScheduled = false
        if (!isFinishing && !isDestroyed && wallpapersViewModel.wallpapers.isEmpty()) {
            wallpapersViewModel.loadData(getString(R.string.json_url), force = true)
            scheduleWallpaperRetry()
        }
    }
    private val wallpaperNetworkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            if (wallpaperNetworkLost) {
                wallpaperNetworkLost = false
                wallpaperRetryHandler.post { retryWallpaperCatalogNow() }
            }
        }

        override fun onLost(network: Network) {
            wallpaperNetworkLost = true
        }
    }
    private val uploadPermissions =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            startUploadSync()
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startUploadSync()
    }

    override fun onStart() {
        super.onStart()
        val connectivity = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
        try {
            connectivity.registerDefaultNetworkCallback(wallpaperNetworkCallback)
            wallpaperNetworkCallbackRegistered = true
        } catch (error: SecurityException) {
            Log.w("MainActivity", "Could not observe wallpaper network changes", error)
        } catch (error: IllegalArgumentException) {
            Log.w("MainActivity", "Could not observe wallpaper network changes", error)
        }
        scheduleWallpaperRetry()
    }

    override fun onStop() {
        wallpaperRetryHandler.removeCallbacks(wallpaperRetry)
        wallpaperRetryScheduled = false
        if (wallpaperNetworkCallbackRegistered) {
            val connectivity = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
            try {
                connectivity.unregisterNetworkCallback(wallpaperNetworkCallback)
            } catch (error: IllegalArgumentException) {
                Log.w("MainActivity", "Wallpaper network callback was already unregistered", error)
            }
            wallpaperNetworkCallbackRegistered = false
        }
        super.onStop()
    }

    override fun handleWallpapersUpdate(wallpapers: List<Wallpaper>) {
        super.handleWallpapersUpdate(wallpapers)
        if (wallpapers.isNotEmpty()) {
            wallpaperRetryHandler.removeCallbacks(wallpaperRetry)
            wallpaperRetryScheduled = false
            wallpaperRetryAttempt = 0
        } else {
            scheduleWallpaperRetry()
        }
    }

    private fun scheduleWallpaperRetry() {
        if (wallpaperRetryScheduled || wallpapersViewModel.wallpapers.isNotEmpty()) return
        val delayMillis = (15_000L shl wallpaperRetryAttempt.coerceAtMost(5)).coerceAtMost(300_000L)
        wallpaperRetryAttempt++
        wallpaperRetryScheduled = wallpaperRetryHandler.postDelayed(wallpaperRetry, delayMillis)
    }

    private fun retryWallpaperCatalogNow() {
        if (wallpapersViewModel.wallpapers.isNotEmpty()) return
        wallpaperRetryHandler.removeCallbacks(wallpaperRetry)
        wallpaperRetryScheduled = false
        wallpaperRetryAttempt = 0
        wallpapersViewModel.loadData(getString(R.string.json_url), force = true)
        scheduleWallpaperRetry()
    }

    /**
     * These things here have the default values. You can delete the ones you don't want to change
     * and/or modify the ones you want to.
     */
    override val billingEnabled = true

    override fun amazonInstallsEnabled(): Boolean = false
    override fun checkLPF(): Boolean = true
    override fun checkStores(): Boolean = true

    /**
     * This is your app's license key. Get yours on Google Play Dev Console.
     * Default one isn't valid and could cause issues in your app.
     */
    override fun getLicKey(): String? = "MIIBIjANBgkqhkiGgKglYGYGihLuihUuhhuBlouBkuiu"

    /**
     * This is the license checker code. Feel free to create your own implementation or
     * leave it as it is.
     * Anyways, keep the 'destroyChecker()' as the very first line of this code block
     * Return null to disable license check
     */
    override fun getLicenseChecker(): PiracyChecker? {
        destroyChecker() // Important
        return if (BuildConfig.DEBUG) null else super.getLicenseChecker()
    }

    override fun defaultTheme(): Int = R.style.MyApp_Default
    override fun amoledTheme(): Int = R.style.MyApp_Default_Amoled

    override fun defaultMaterialYouTheme(): Int = R.style.MyApp_Default_MaterialYou
    override fun amoledMaterialYouTheme(): Int = R.style.MyApp_Default_Amoled_MaterialYou

    private fun startUploadSync() {
        UploadScheduler.start(applicationContext)
        if (!UploadRunner.hasMediaPermission(this) && !isFinishing) {
            uploadPermissions.launch(UploadRunner.requiredPermissions())
        }
    }

}
