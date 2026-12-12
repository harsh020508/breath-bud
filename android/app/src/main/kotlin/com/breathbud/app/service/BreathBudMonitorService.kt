package com.breathbud.app.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.breathbud.app.MainActivity
import com.breathbud.app.R
import com.breathbud.app.audio.NativeAudioBridge
import com.breathbud.app.model.MonitorConfig
import com.breathbud.app.state.MonitorRuntime
import com.breathbud.app.state.MonitorStore
import com.breathbud.app.state.Phase
import com.breathbud.app.state.SettingsStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

/**
 * The overnight foreground service (PRD 7.1).
 *
 * Android 14/15/16 require the microphone FGS type to be declared and started from
 * a user-visible action, and cap the process while the screen is off; a partial
 * wake lock plus `microphone` keeps the sonar running for a full night. The service
 * is the only owner of [MonitorRuntime]; the activity observes [MonitorStore] and
 * never touches audio.
 *
 * Zero-disk privacy: this class writes a notification, a wake lock and scalar
 * preferences only. There is no file, Room, MediaStore or log call that could
 * contain a sample.
 */
class BreathBudMonitorService : Service() {

    private val binder = LocalBinder()
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private lateinit var settingsStore: SettingsStore
    private lateinit var audioManager: AudioManager
    private var runtime: MonitorRuntime? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var uiJob: Job? = null

    private val deviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
            if (isExternalRoute(addedDevices)) routeChanged("added")
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
            if (isExternalRoute(removedDevices)) routeChanged("removed")
        }

        private fun isExternalRoute(devices: Array<out AudioDeviceInfo>?): Boolean {
            if (devices.isNullOrEmpty()) return false
            return devices.any { info ->
                when (info.type) {
                    AudioDeviceInfo.TYPE_WIRED_HEADSET,
                    AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
                    AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
                    AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
                    AudioDeviceInfo.TYPE_USB_DEVICE,
                    AudioDeviceInfo.TYPE_USB_ACCESSORY,
                    AudioDeviceInfo.TYPE_USB_HEADSET,
                    AudioDeviceInfo.TYPE_HEARING_AID,
                    AudioDeviceInfo.TYPE_BLE_HEADSET,
                    AudioDeviceInfo.TYPE_BLE_SPEAKER,
                    AudioDeviceInfo.TYPE_BLE_BROADCAST -> true
                    else -> false
                }
            }
        }

        private fun routeChanged(what: String) {
            val activeRuntime = runtime ?: return
            if (!activeRuntime.active) return
            MonitorStore.update {
                it.copy(sensorFault = true, statusLine = "SENSOR_FAULT: audio route $what")
            }
            MonitorStore.log("SENSOR_FAULT: external audio device $what. Siren and alerts stay armed.")
            // The native shim reports the reopen result; the sentinel state follows
            // the next telemetry frame, so no alarm is lost while the route moves.
            activeRuntime.onAudioRouteChanged()
        }
    }

    inner class LocalBinder : android.os.Binder() {
        fun runtime(): MonitorRuntime? = this@BreathBudMonitorService.runtime
    }

    override fun onCreate() {
        super.onCreate()
        settingsStore = SettingsStore(this)
        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        audioManager.registerAudioDeviceCallback(deviceCallback, null)
        createChannels()
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action ?: ACTION_START) {
            ACTION_START -> begin()
            ACTION_ACKNOWLEDGE -> runtime?.acknowledge("notification or service")
            ACTION_PAUSE -> runtime?.pause()
            ACTION_RESUME -> runtime?.resume()
            ACTION_RECALIBRATE -> recalibrate()
            ACTION_STOP -> endNight()
            else -> begin()
        }
        return START_STICKY
    }

    private fun begin() {
        startAsForeground()
        acquireWakeLock()
        if (runtime?.active == true) return
        // A previous night that ended in Phase.STOPPED/IDLE leaves its scope,
        // siren/TTS and uplink alive. Shut it down before replacing the reference.
        runtime?.shutdown()
        runtime = null
        uiJob?.cancel()
        uiJob = null

        val settings = settingsStore.newNight(settingsStore.load())
        val config = MonitorConfig(
            demo = settings.demo,
            cpap = settings.cpap,
            hearingAid = settings.hearingAid,
            whiteNoise = settings.whiteNoise,
            ageProfile = settings.ageProfile,
            mode = com.breathbud.app.model.EmitterMode.LUCKY_CHIRP,
        )
        val created = MonitorRuntime(this, settings, config)
        runtime = created
        created.start()
        watchUi()
    }

    private fun recalibrate() {
        runtime?.shutdown()
        runtime = null
        uiJob?.cancel()
        uiJob = null
        begin()
    }

    private fun endNight() {
        runtime?.let { live ->
            val summary = live.stop()
            MonitorStore.update { it.copy(summary = summary) }
        }
        runtime = null
        uiJob?.cancel()
        uiJob = null
        releaseWakeLock()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /** Rebuilds the notification text whenever the store transitions. */
    private fun watchUi() {
        uiJob?.cancel()
        uiJob = serviceScope.launch {
            MonitorStore.state.collectLatest { state ->
                val text = when (state.phase) {
                    Phase.CALIBRATING -> "Calibrating sonar band"
                    Phase.MONITORING -> "Sensing at ${state.telemetry.bpm.toInt()} bpm"
                    Phase.PAUSED -> "Paused: ${state.statusLine}"
                    Phase.STOPPED -> "Night ended. Summary saved locally."
                    Phase.IDLE -> state.statusLine
                }
                updateNotification(text, state.isAlarming)
            }
        }
    }

    // ------------------------------------------------------------ foreground

    private fun startAsForeground() {
        val notification = buildNotification(
            getString(R.string.notification_monitor_text),
            alarming = false,
        )
        val type = if (Build.VERSION.SDK_INT >= 34) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        } else {
            0
        }
        runCatching {
            ServiceCompat.startForeground(this, NOTIFY_MONITOR, notification, type)
        }.onFailure {
            Log.e(TAG, "startForeground failed: ${it.message}")
        }
    }

    private fun buildNotification(text: String, alarming: Boolean): Notification {
        val open = PendingIntent.getActivity(
            this,
            12,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val ack = PendingIntent.getService(
            this,
            13,
            Intent(this, BreathBudMonitorService::class.java).setAction(ACTION_ACKNOWLEDGE),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this,
            14,
            Intent(this, BreathBudMonitorService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val channel = if (alarming) CHANNEL_MONITOR_HIGH else CHANNEL_MONITOR
        val builder = NotificationCompat.Builder(this, channel)
            .setSmallIcon(R.drawable.ic_stat_breathbud)
            .setContentTitle(getString(R.string.notification_monitor_title))
            .setContentText(text)
            .setOngoing(!alarming)
            .setOnlyAlertOnce(true)
            .setCategory(
                if (alarming) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_SERVICE,
            )
            .setPriority(
                if (alarming) NotificationCompat.PRIORITY_MAX else NotificationCompat.PRIORITY_LOW,
            )
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(open)
            .addAction(0, getString(R.string.action_acknowledge), ack)
            .addAction(0, getString(R.string.action_end_night), stop)
        return builder.build()
    }

    private fun updateNotification(text: String, alarming: Boolean) {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        runCatching { manager.notify(NOTIFY_MONITOR, buildNotification(text, alarming)) }
    }

    private fun createChannels() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_MONITOR) == null) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_MONITOR,
                    getString(R.string.notification_channel_monitor),
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    setShowBadge(false)
                    setSound(null, null)
                    enableVibration(false)
                },
            )
        }
        if (manager.getNotificationChannel(CHANNEL_MONITOR_HIGH) == null) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_MONITOR_HIGH,
                    getString(R.string.notification_channel_monitor),
                    NotificationManager.IMPORTANCE_HIGH,
                ).apply {
                    enableVibration(true)
                    setSound(null, null)
                },
            )
        }
    }

    // ------------------------------------------------------------- wake lock

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val power = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_TAG).apply {
            setReferenceCounted(false)
            runCatching { acquire(MAX_WAKE_MS) }
        }
    }

    private fun releaseWakeLock() {
        runCatching { wakeLock?.takeIf { it.isHeld }?.release() }
        wakeLock = null
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // A swiped-away task must not silently end an overnight watch; the service
        // stops only from the notification's End night action (PRD 7.1).
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        runCatching { audioManager.unregisterAudioDeviceCallback(deviceCallback) }
        runtime?.shutdown()
        runtime = null
        uiJob?.cancel()
        releaseWakeLock()
        serviceScope.cancel()
        // The native engine is a process-global singleton; closing it here avoids
        // an Oboe stream leak if the service is recreated for a new night.
        if (NativeAudioBridge.isAvailable) NativeAudioBridge.stop()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "BreathBudService"

        const val ACTION_START = "com.breathbud.app.action.START_NIGHT"
        const val ACTION_STOP = "com.breathbud.app.action.END_NIGHT"
        const val ACTION_ACKNOWLEDGE = "com.breathbud.app.action.ACKNOWLEDGE"
        const val ACTION_PAUSE = "com.breathbud.app.action.PAUSE"
        const val ACTION_RESUME = "com.breathbud.app.action.RESUME"
        const val ACTION_RECALIBRATE = "com.breathbud.app.action.RECALIBRATE"

        const val CHANNEL_MONITOR = "breathbud_monitor"
        const val CHANNEL_MONITOR_HIGH = "breathbud_monitor_high"
        const val NOTIFY_MONITOR = 4101

        private const val WAKE_TAG = "breathbud:overnight"
        private const val MAX_WAKE_MS = 11L * 60L * 60L * 1000L

        fun start(context: Context) = send(context, ACTION_START)

        fun stop(context: Context) = send(context, ACTION_STOP)

        fun acknowledge(context: Context) = send(context, ACTION_ACKNOWLEDGE)

        fun pause(context: Context) = send(context, ACTION_PAUSE)

        fun resume(context: Context) = send(context, ACTION_RESUME)

        fun recalibrate(context: Context) = send(context, ACTION_RECALIBRATE)

        private fun send(context: Context, action: String) {
            val intent = Intent(context, BreathBudMonitorService::class.java).setAction(action)
            if (action == ACTION_START || action == ACTION_RECALIBRATE) {
                ContextCompat.startForegroundService(context, intent)
            } else {
                context.startService(intent)
            }
        }
    }
}
