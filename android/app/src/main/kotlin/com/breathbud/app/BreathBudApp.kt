package com.breathbud.app

import android.app.Application
import com.breathbud.app.audio.NativeAudioBridge
import com.breathbud.app.state.SettingsStore

/**
 * Process-wide wiring. The application owns no audio and no state besides the
 * scalar settings store; the foreground service owns the night.
 */
class BreathBudApp : Application() {
    lateinit var settings: SettingsStore
        private set

    override fun onCreate() {
        super.onCreate()
        settings = SettingsStore(this)
        // Loading here surfaces a missing native build in the first screen instead
        // of failing mid-night when the sonar stream is requested.
        NativeAudioBridge.ensureLoaded()
    }
}
