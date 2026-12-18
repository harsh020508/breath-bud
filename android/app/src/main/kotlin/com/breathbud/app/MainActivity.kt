package com.breathbud.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.breathbud.app.battery.BatterySettingsLauncher
import com.breathbud.app.report.MorningPdfGenerator
import com.breathbud.app.service.BreathBudMonitorService
import com.breathbud.app.state.AppSettings
import com.breathbud.app.state.MonitorStore
import com.breathbud.app.state.Phase
import com.breathbud.app.state.SettingsStore
import com.breathbud.app.ui.CalibrationScreen
import com.breathbud.app.ui.DashboardScreen
import com.breathbud.app.ui.NightClockScreen
import com.breathbud.app.ui.OnboardingScreen
import com.breathbud.app.ui.ReportScreen
import com.breathbud.app.ui.SettingsScreen
import com.breathbud.app.ui.components.GhostAction
import com.breathbud.app.ui.components.PrimaryAction
import com.breathbud.app.ui.components.SectionLabel
import com.breathbud.app.ui.theme.Bb
import com.breathbud.app.ui.theme.BreathBudTheme
import com.breathbud.app.ui.theme.ImmersiveNight

private enum class Screen { NIGHT, DASHBOARD, REPORT, SETTINGS }

/**
 * The single activity. It renders [MonitorStore] and calls the service; it never
 * touches audio and never starts the sonar on its own.
 *
 * Android 14/15/16 rules: the monitor is a `microphone|mediaPlayback` foreground
 * service started from the explicit "Start the night" button, and the microphone
 * permission is requested before that button is enabled.
 */
class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setFlags(
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
        )
        val store = SettingsStore(this)
        setContent {
            BreathBudTheme {
                BreathBudRoot(store = store)
            }
        }
        handleIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        if (intent?.getBooleanExtra(EXTRA_SHOW_ALERT, false) == true) {
            // The full-screen alert opens the dashboard so the caregiver context is
            // visible, not just the clock. Compose consumes this flag below: screen
            // state is local to the composition, so a log line alone never routed.
            MonitorStore.requestAlert()
            MonitorStore.log("Alert opened from the notification.")
        }
    }

    companion object {
        const val EXTRA_SHOW_ALERT = "com.breathbud.app.extra.SHOW_ALERT"
    }
}

@Composable
private fun BreathBudRoot(store: SettingsStore) {
    val context = LocalContext.current
    val state by MonitorStore.state.collectAsState()
    var settings by remember { mutableStateOf(store.load()) }
    var screen by rememberSaveable { mutableStateOf(Screen.NIGHT) }

    var micGranted by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }
    var smsGranted by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.SEND_SMS) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }
    val smsAvailable = remember(context) {
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)
    }
    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { result ->
        micGranted = result[Manifest.permission.RECORD_AUDIO] == true || micGranted
        smsGranted = result[Manifest.permission.SEND_SMS] == true || smsGranted
    }
    val smsLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        smsGranted = granted || smsGranted
    }
    var pendingReportOnStop by remember { mutableStateOf(false) }

    LaunchedEffect(state.summary, pendingReportOnStop) {
        if (pendingReportOnStop && state.summary != null) {
            pendingReportOnStop = false
            screen = Screen.REPORT
        }
    }

    LaunchedEffect(state.alertRequested, settings.onboarded, micGranted) {
        if (state.alertRequested) {
            if (settings.onboarded && micGranted) screen = Screen.DASHBOARD
            MonitorStore.consumeAlert()
        }
    }

    LaunchedEffect(Unit) {
        MorningPdfGenerator.housekeeping(context)
    }

    Surface(color = Bb.Bg, modifier = Modifier.fillMaxSize()) {
        when {
            !settings.onboarded -> OnboardingScreen(
                initial = settings,
                onOpenBatterySettings = {
                    if (!BatterySettingsLauncher.open(context)) {
                        MonitorStore.log("Could not open battery settings. Open them from system Settings.")
                    }
                },
                onComplete = { updated ->
                    settings = updated
                    store.save(updated)
                    store.markOnboarded()
                    screen = Screen.NIGHT
                },
                smsAvailable = smsAvailable,
                smsPermissionGranted = smsGranted,
                onRequestSmsPermission = { smsLauncher.launch(Manifest.permission.SEND_SMS) },
            )

            !micGranted -> PermissionScreen(
                hearUploads = settings.hearEndpoint.isNotBlank() && settings.hearConsent,
                onRequest = {
                    val permissions = buildList {
                        add(Manifest.permission.RECORD_AUDIO)
                        if (Build.VERSION.SDK_INT >= 33) {
                            add(Manifest.permission.POST_NOTIFICATIONS)
                        }
                    }.toTypedArray()
                    permissionLauncher.launch(permissions)
                },
                onOpenSettings = {
                    runCatching {
                        context.startActivity(
                            Intent(
                                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                Uri.fromParts("package", context.packageName, null),
                            ),
                        )
                    }
                },
            )

            screen == Screen.SETTINGS -> SettingsScreen(
                initial = settings,
                smsAvailable = smsAvailable,
                smsPermissionGranted = smsGranted,
                onRequestSmsPermission = { smsLauncher.launch(Manifest.permission.SEND_SMS) },
                onRotatePairCode = { current ->
                    val rotated = store.rotatePairCode(current)
                    settings = rotated
                    rotated
                },
                onSave = { updated ->
                    settings = updated
                    store.save(updated)
                },
                onBack = { screen = Screen.DASHBOARD },
            )

            screen == Screen.REPORT && state.summary != null -> ReportScreen(
                summary = state.summary!!,
                pairCode = state.pairCode,
                shareToken = state.shareToken,
                onShare = {
                    state.summary?.let { summary ->
                        runCatching {
                            MorningPdfGenerator.share(
                                context,
                                summary,
                                state.shareToken,
                                state.pairCode,
                                hearUploads = settings.hearEndpoint.isNotBlank() && settings.hearConsent,
                            )
                        }.onFailure {
                            MonitorStore.log("Report could not be shared: ${it.message}")
                        }
                    }
                },
                onBack = { screen = Screen.DASHBOARD },
            )

            screen == Screen.DASHBOARD -> DashboardScreen(
                state = state,
                onBack = { screen = Screen.NIGHT },
                onAcknowledge = {
                    if (state.phase == Phase.IDLE || state.phase == Phase.STOPPED) {
                        MonitorStore.log("Nothing to acknowledge yet.")
                    } else {
                        BreathBudMonitorService.acknowledge(context)
                    }
                },
                onReport = {
                    if (state.summary != null) screen = Screen.REPORT
                    else MonitorStore.log("The morning report appears after the night ends.")
                },
                onRecalibrate = {
                    BreathBudMonitorService.recalibrate(context)
                    screen = Screen.NIGHT
                },
                onSettings = {
                    settings = store.load()
                    screen = Screen.SETTINGS
                },
                onEndNight = {
                    pendingReportOnStop = true
                    BreathBudMonitorService.stop(context)
                },
            )

            state.phase == Phase.CALIBRATING || state.calibration.running -> CalibrationScreen(
                state = state,
                onRecalibrate = { BreathBudMonitorService.recalibrate(context) },
            )

            else -> NightClockScreen(
                state = state,
                onAcknowledge = {
                    if (state.phase == Phase.IDLE || state.phase == Phase.STOPPED) {
                        settings = store.load()
                        BreathBudMonitorService.start(context)
                    } else {
                        BreathBudMonitorService.acknowledge(context)
                    }
                },
                onDashboard = { screen = Screen.DASHBOARD },
                onPauseToggle = {
                    when {
                        state.phase == Phase.IDLE || state.phase == Phase.STOPPED -> {
                            settings = store.load()
                            BreathBudMonitorService.start(context)
                        }
                        state.paused -> BreathBudMonitorService.resume(context)
                        else -> BreathBudMonitorService.pause(context)
                    }
                },
                onEndNight = {
                    pendingReportOnStop = true
                    BreathBudMonitorService.stop(context)
                },
            )
        }
    }

    // Keep the active night clock edge-to-edge true black; restore bars elsewhere.
    ImmersiveNight(
        immersive = settings.onboarded &&
            micGranted &&
            screen == Screen.NIGHT &&
            state.phase != Phase.CALIBRATING &&
            !state.calibration.running &&
            state.phase != Phase.IDLE,
    )

    if (state.phase == Phase.IDLE && settings.onboarded && micGranted && screen == Screen.NIGHT) {
        // One explicit tap starts the night; no autostart from BOOT_COMPLETED or a
        // background event (PRD 7.1).
        StartNightOverlay(
            demo = settings.demo,
            hearUploads = settings.hearEndpoint.isNotBlank() && settings.hearConsent,
            error = state.lastError,
            sensorFault = state.sensorFault,
            statusLine = state.statusLine,
            onStart = {
                settings = store.load()
                BreathBudMonitorService.start(context)
            },
            onSettings = {
                settings = store.load()
                screen = Screen.SETTINGS
            },
        )
    }
}

@Composable
private fun StartNightOverlay(
    demo: Boolean,
    hearUploads: Boolean,
    error: String?,
    sensorFault: Boolean,
    statusLine: String,
    onStart: () -> Unit,
    onSettings: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bb.Bg.copy(alpha = 0.94f))
            .systemBarsPadding()
            .padding(20.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        SectionLabel("Bedside sentinel")
        Spacer(Modifier.height(10.dp))
        Text(
            "Place the phone 40–100 cm from the sleeper, then start the night.",
            style = MaterialTheme.typography.bodyLarge,
            color = Bb.Text,
        )
        Spacer(Modifier.height(8.dp))
        Text(
            when {
                demo -> "Demo ladder: the cascade delays are 10 s."
                hearUploads -> "Audio stays in RAM. With consent, 2 s anomaly clips go to the configured HeAR endpoint; no other audio leaves the phone."
                else -> "Audio stays in RAM. 0 bytes audio saved."
            },
            style = MaterialTheme.typography.bodySmall,
            color = Bb.Muted,
        )
        if (statusLine.isNotBlank() && statusLine != "Idle") {
            Spacer(Modifier.height(8.dp))
            Text(statusLine, style = MaterialTheme.typography.bodySmall, color = Bb.Muted)
        }
        if (sensorFault) {
            Spacer(Modifier.height(8.dp))
            Text(
                "Sensor fault: the audio route is unavailable. Siren and alerts stay armed.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
            )
        }
        error?.let {
            Spacer(Modifier.height(8.dp))
            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        }
        Spacer(Modifier.height(28.dp))
        PrimaryAction("Start the night", onStart, modifier = Modifier.fillMaxWidth())
        Spacer(Modifier.height(10.dp))
        GhostAction("Settings & pairing", onSettings, modifier = Modifier.fillMaxWidth())
    }
}

@Composable
private fun PermissionScreen(
    hearUploads: Boolean,
    onRequest: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bb.Bg)
            .systemBarsPadding()
            .padding(20.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        SectionLabel("Microphone required")
        Spacer(Modifier.height(10.dp))
        Text(
            "BreathBud sends a quiet ultrasonic chirp and listens for its echo. Without microphone access the sonar cannot run.",
            style = MaterialTheme.typography.bodyLarge,
            color = Bb.Text,
        )
        Spacer(Modifier.height(8.dp))
        Text(
            if (hearUploads) {
                "Audio is processed in RAM and never stored. With consent, 2 s anomaly clips go to the configured HeAR endpoint; no other audio leaves the phone."
            } else {
                "Audio is processed in RAM and never stored. Nothing is uploaded."
            },
            style = MaterialTheme.typography.bodySmall,
            color = Bb.Muted,
        )
        Spacer(Modifier.height(24.dp))
        PrimaryAction("Allow microphone", onRequest, modifier = Modifier.fillMaxWidth())
        Spacer(Modifier.height(10.dp))
        GhostAction("Open app settings", onOpenSettings, modifier = Modifier.fillMaxWidth())
    }
}
