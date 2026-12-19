package com.breathbud.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.breathbud.app.R
import com.breathbud.app.model.TelemetrySnapshot
import com.breathbud.app.state.MonitorUiState
import com.breathbud.app.state.Phase
import com.breathbud.app.ui.components.BbCard
import com.breathbud.app.ui.components.BadgePill
import com.breathbud.app.ui.components.ErrorBanner
import com.breathbud.app.ui.components.GhostAction
import com.breathbud.app.ui.components.MetricTile
import com.breathbud.app.ui.components.PassiveMeter
import com.breathbud.app.ui.components.SectionLabel
import com.breathbud.app.ui.components.StateBadge
import com.breathbud.app.ui.components.WaterfallChart
import com.breathbud.app.ui.components.WaveformChart
import com.breathbud.app.ui.components.ZeroBytesFooter
import com.breathbud.app.ui.theme.Bb
import com.breathbud.app.ui.theme.BbType
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * DESIGN §6.4: the engineering dashboard. Dense, monospaced, honest. Only scalars
 * from the Rust FFI and the passive runner are shown; no audio is rendered, saved
 * or sent anywhere from this screen.
 */
@Composable
fun DashboardScreen(
    state: MonitorUiState,
    onBack: () -> Unit,
    onAcknowledge: () -> Unit,
    onReport: () -> Unit,
    onRecalibrate: () -> Unit,
    onSettings: () -> Unit = {},
    onEndNight: () -> Unit = {},
) {
    val t = state.telemetry
    var confirmEnd by remember { mutableStateOf(false) }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bb.Surface)
            .systemBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 18.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column {
                SectionLabel("BreathBud · engineering")
                Spacer(Modifier.height(6.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (state.phase == Phase.IDLE || state.phase == Phase.STOPPED) {
                        BadgePill(state.phase.name, Bb.Muted)
                    } else {
                        StateBadge(t.state, t.tier)
                    }
                    Spacer(Modifier.width(8.dp))
                    if (state.config.demo) BadgePill("DEMO", Bb.SignalAmber)
                    if (!state.nativeAvailable) {
                        Spacer(Modifier.width(8.dp))
                        BadgePill("NO NATIVE", Bb.SignalRed)
                    }
                }
                Spacer(Modifier.height(4.dp))
                Text(
                    "session ${state.sessionId.take(8)} · ${state.cloudState}",
                    style = BbType.Micro,
                    color = Bb.Muted,
                )
            }
            GhostAction("Back", onBack)
        }

        Spacer(Modifier.height(14.dp))
        if (state.lastError != null) {
            ErrorBanner("Native engine: ${state.lastError}")
            Spacer(Modifier.height(12.dp))
        }
        if (state.sensorFault) {
            ErrorBanner("SENSOR_FAULT: check the phone and audio route. Siren stays armed.", accent = Bb.SignalAmber)
            Spacer(Modifier.height(12.dp))
        }
        if (state.isAlarming) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Bb.SignalRed.copy(alpha = 0.10f), RoundedCornerShape(12.dp))
                    .border(1.dp, Bb.SignalRed.copy(alpha = 0.6f), RoundedCornerShape(12.dp))
                    .padding(14.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("ESCALATION ACTIVE", style = MaterialTheme.typography.labelMedium, color = Bb.SignalRed)
                    Text(state.statusLine, style = MaterialTheme.typography.bodyMedium, color = Bb.Text)
                }
                GhostAction("I'm okay", onAcknowledge, tint = Bb.AckText)
            }
            Spacer(Modifier.height(12.dp))
        }

        // Metric row
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            MetricTile("BPM", if (t.bpm > 0f) "${t.bpm.toInt()}" else "—", if (t.sqi < 35 && t.bpm <= 0f) "weak signal" else "bpm", Modifier.weight(1f), if (t.bpm < 6f && t.bpm > 0f) Bb.SignalRed else Bb.Text)
            MetricTile("SQI", "${t.sqi}", "/100", Modifier.weight(1f), sqiColor(t.sqi))
            MetricTile("Apnea", "${t.apneaS.toInt()}", "s", Modifier.weight(1f), if (t.apneaS >= 10f) Bb.SignalRed else Bb.Text)
        }
        Spacer(Modifier.height(16.dp))

        BbCard {
            Column {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    SectionLabel("Range waterfall")
                    Text(
                        "35–150 cm · locked ${t.lockedRangeCm.toInt()} cm",
                        style = BbType.Micro,
                        color = Bb.Muted,
                    )
                }
                Spacer(Modifier.height(10.dp))
                WaterfallChart(
                    bins = state.waterfall,
                    lockedRangeCm = t.lockedRangeCm,
                    sampleRate = if (state.sampleRate > 0) state.sampleRate else 48_000,
                )
                Spacer(Modifier.height(6.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    for (label in listOf("35 cm", "75 cm", "110 cm", "150 cm")) {
                        Text(label, style = BbType.Micro, color = Bb.Muted)
                    }
                }
            }
        }
        Spacer(Modifier.height(16.dp))

        BbCard {
            Column {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    SectionLabel("Displacement · mm")
                    Text(
                        "Hilbert ΔΦ ${fmt(t.hilbertInstability)}",
                        style = BbType.Micro,
                        color = if (t.hilbertInstability > 0.6f) Bb.SignalAmber else Bb.Muted,
                    )
                }
                Spacer(Modifier.height(10.dp))
                WaveformChart(state.waveform)
                Spacer(Modifier.height(8.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("P2P ${fmt(t.p2pMm)} mm", style = BbType.Micro, color = Bb.Muted)
                    Text("body ${if (t.bodyPresent) "present" else "absent"}", style = BbType.Micro, color = Bb.Muted)
                    Text("Hardware ${state.preset} · ${state.sampleRate / 1000} kHz", style = BbType.Micro, color = Bb.Muted)
                }
            }
        }
        Spacer(Modifier.height(16.dp))

        SectionLabel("Diagnostics")
        Spacer(Modifier.height(8.dp))
        val diagnostics = listOf(
            "Paradox r" to fmt(t.paradoxCorr),
            "k0 level" to "${fmt(t.k0CalDb)} dB",
            "k0 jitter" to fmt(t.k0Jitter),
            "Locked bin" to "${t.lockedBin} · ${fmt(t.lockedRangeCm)} cm",
            "Near / far" to "${fmt(t.nearDb)} / ${fmt(t.farDb)} dB",
            "SNR" to "${fmt(t.snrDb)} dB",
            "Tier" to "${t.tier}",
            "Frames" to "${state.framesProcessed.toLong()}",
            "Underruns" to "${state.underruns}",
            "Passive drop" to "${state.droppedPassive}",
            "IMU" to "${fmt(state.imuRms)} m/s²",
            "IMU rate" to "${fmt(state.imuRateHz)} Hz",
        )
        diagnostics.chunked(2).forEach { pair ->
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                pair.forEach { (key, value) ->
                    MetricTile(key, value, modifier = Modifier.weight(1f))
                }
                if (pair.size == 1) Spacer(Modifier.weight(1f))
            }
            Spacer(Modifier.height(8.dp))
        }

        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            GhostAction("Recalibrate", onRecalibrate, modifier = Modifier.weight(1f))
            GhostAction("Settings", onSettings, modifier = Modifier.weight(1f))
            GhostAction("Report", onReport, modifier = Modifier.weight(1f))
        }
        if (state.phase == Phase.MONITORING || state.phase == Phase.PAUSED || state.phase == Phase.CALIBRATING) {
            Spacer(Modifier.height(10.dp))
            GhostAction(
                text = stringResource(R.string.action_end_night),
                onClick = { confirmEnd = true },
                tint = Bb.SignalAmber,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        Spacer(Modifier.height(18.dp))

        BbCard {
            Column {
                SectionLabel("Passive bioacoustics")
                Spacer(Modifier.height(4.dp))
                Text(
                    if (state.passive.yamnetReady) "YAMNet ${state.passive.yamnetTop}"
                    else "YAMNet not loaded · deterministic filters only",
                    style = BbType.Micro,
                    color = Bb.Muted,
                )
                Spacer(Modifier.height(12.dp))
                PassiveMeter("Gasp", state.passive.gaspProb)
                Spacer(Modifier.height(10.dp))
                PassiveMeter("Cough", state.passive.coughProb)
                Spacer(Modifier.height(10.dp))
                PassiveMeter("Wheeze", state.passive.wheezeProb)
                Spacer(Modifier.height(10.dp))
                PassiveMeter("Snore", state.passive.snoreProb)
                Spacer(Modifier.height(12.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    PassiveFlagChip("CPAP leak", state.passive.cpapLeak)
                    PassiveFlagChip("OSA dropout", state.passive.osaEvent)
                    PassiveFlagChip("O2 masked", state.passive.o2Masked != 0)
                    PassiveFlagChip("Speech/music", state.passive.speechMusicGate)
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    "HeAR ${state.passive.hearState} · snore dropout ${fmt(state.passive.snoreDropoutS)} s",
                    style = BbType.Micro,
                    color = Bb.Muted,
                )
            }
        }
        Spacer(Modifier.height(16.dp))

        SectionLabel("Event log")
        Spacer(Modifier.height(8.dp))
        BbCard {
            Column {
                if (state.eventLog.isEmpty()) {
                    Text("No events yet. Scalars only.", style = MaterialTheme.typography.bodySmall, color = Bb.Muted)
                } else {
                    val fmt = SimpleDateFormat("HH:mm:ss", Locale.US)
                    state.eventLog.takeLast(10).forEach { line ->
                        Row(Modifier.fillMaxWidth()) {
                            Text(fmt.format(Date(line.atMs)), style = BbType.Micro, color = Bb.Muted)
                            Spacer(Modifier.width(10.dp))
                            Text(line.text, style = MaterialTheme.typography.bodySmall, color = Bb.Text)
                        }
                        Spacer(Modifier.height(4.dp))
                    }
                }
            }
        }
        Spacer(Modifier.height(16.dp))
        ZeroBytesFooter()
        Spacer(Modifier.height(8.dp))
        Text(
            stringResource(R.string.disclaimer),
            style = BbType.Micro,
            color = Bb.Muted,
            modifier = Modifier.fillMaxWidth(),
        )
    }

    if (confirmEnd) {
        AlertDialog(
            onDismissRequest = { confirmEnd = false },
            containerColor = Bb.Surface,
            title = { Text("End overnight monitoring?", color = Bb.Text) },
            text = {
                Text(
                    "This stops the sonar sentinel and builds your Morning Respiratory Summary.",
                    color = Bb.Muted,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    confirmEnd = false
                    onEndNight()
                }) {
                    Text(stringResource(R.string.action_end_night), color = Bb.SignalRed)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmEnd = false }) {
                    Text("Cancel", color = Bb.Accent)
                }
            },
        )
    }
}

@Composable
private fun PassiveFlagChip(label: String, on: Boolean) {
    val color = if (on) Bb.SignalAmber else Bb.Muted
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Text(if (on) "●" else "○", color = color, style = MaterialTheme.typography.bodySmall)
        Text(label, style = BbType.Micro, color = color)
    }
}

private fun sqiColor(sqi: Int): Color = when {
    sqi >= 60 -> Bb.SignalGreen
    sqi >= 30 -> Bb.SignalAmber
    else -> Bb.SignalRed
}

private fun fmt(value: Float): String =
    if (!value.isFinite()) "—" else String.format(Locale.US, "%.1f", value)
