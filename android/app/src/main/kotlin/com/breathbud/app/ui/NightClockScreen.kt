package com.breathbud.app.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.res.stringResource
import com.breathbud.app.R
import com.breathbud.app.model.FaultCode
import com.breathbud.app.model.SentinelState
import com.breathbud.app.state.MonitorUiState
import com.breathbud.app.state.Phase
import com.breathbud.app.ui.components.AckButton
import com.breathbud.app.ui.components.GhostAction
import com.breathbud.app.ui.components.ZeroBytesFooter
import com.breathbud.app.ui.theme.Bb
import com.breathbud.app.ui.theme.BbType
import com.breathbud.app.ui.theme.LocalReduceMotion
import kotlinx.coroutines.delay
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * DESIGN §6.3: the only true-black screen. One clock, one status line, one ack
 * button a half-asleep person can find without looking. No scrolling, no cards,
 * no charts, no accent other than status colour.
 */
@Composable
fun NightClockScreen(
    state: MonitorUiState,
    onAcknowledge: () -> Unit,
    onDashboard: () -> Unit,
    onPauseToggle: () -> Unit,
    onEndNight: () -> Unit = {},
) {
    val clock = remember { SimpleDateFormat("HH:mm", Locale.US) }
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    var confirmEnd by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        while (true) {
            nowMs = System.currentTimeMillis()
            delay(1_000)
        }
    }
    val reduceMotion = LocalReduceMotion.current

    val alarming = state.isAlarming
    val dotColor = when {
        alarming -> Bb.SignalRed
        state.sensorFault || state.telemetry.fault != FaultCode.NONE -> Bb.SignalRed
        state.telemetry.sqi >= 60 -> Bb.SignalGreen
        state.telemetry.sqi >= 30 -> Bb.SignalAmber
        else -> Bb.SignalRed
    }
    val statusLine = when {
        alarming -> "NO BREATHING DETECTED · CAREGIVERS ALERTED"
        state.sensorFault -> "SENSOR FAULT · CHECK THE PHONE"
        state.phase == com.breathbud.app.state.Phase.CALIBRATING -> "Calibrating the sonar band"
        !state.paused -> "Watching your breathing"
        else -> "Paused · alarms stay armed"
    }

    val pulse = if (!reduceMotion && (alarming || state.sensorFault || state.telemetry.fault != FaultCode.NONE)) {
        val transition = rememberInfiniteTransition(label = "sqi")
        transition.animateFloat(
            initialValue = 0.45f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(tween(1_000), RepeatMode.Reverse),
            label = "sqiAlpha",
        ).value
    } else {
        1f
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .background(Bb.Bg)
            .systemBarsPadding(),
    ) {
        val clockSize = if (maxWidth < 420.dp) 64.sp else 112.sp
        Column(
            modifier = Modifier.fillMaxSize().padding(horizontal = 20.dp, vertical = 18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(
                clock.format(Date(nowMs)),
                color = Bb.SignalRed,
                fontSize = clockSize,
                fontWeight = FontWeight.Light,
                letterSpacing = (-1.5).sp,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
            Spacer(Modifier.height(6.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier
                        .size(12.dp)
                        .alpha(pulse)
                        .background(dotColor, CircleShape),
                )
                Spacer(Modifier.width(10.dp))
                val weak = state.telemetry.state == SentinelState.MONITORING &&
                    state.telemetry.bpm <= 0f && state.telemetry.sqi < 35
                Text(
                    if (weak) "Weak signal · SQI ${state.telemetry.sqi}"
                    else "${state.telemetry.bpm.toInt()} breaths/min · SQI ${state.telemetry.sqi}",
                    style = BbType.Readout,
                    color = Bb.Text,
                )
            }
            Spacer(Modifier.height(14.dp))
            Text(
                statusLine,
                style = MaterialTheme.typography.bodyMedium,
                color = if (alarming) Bb.SignalRed else Bb.Muted,
                textAlign = TextAlign.Center,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
            if (state.telemetry.locked && state.telemetry.lockedRangeCm > 0f && state.telemetry.lockedRangeCm < 25f) {
                Spacer(Modifier.height(10.dp))
                Text(
                    "Target locked under 25 cm. Move phone to 40–100 cm for pacemaker/ICD safety.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Bb.SignalAmber,
                    textAlign = TextAlign.Center,
                )
            }

            if (alarming) {
                Spacer(Modifier.height(18.dp))
                Box(
                    Modifier
                        .fillMaxWidth()
                        .border(2.dp, Bb.SignalRed.copy(alpha = pulse), MaterialTheme.shapes.large)
                        .padding(14.dp),
                ) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(
                            "TIER ${state.telemetry.tier.coerceAtLeast(1)}",
                            style = MaterialTheme.typography.labelMedium,
                            color = Bb.SignalRed,
                        )
                        Text(
                            state.statusLine,
                            style = MaterialTheme.typography.bodyMedium,
                            color = Bb.Text,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }

            Spacer(Modifier.weight(1f))

            AckButton(
                acknowledged = state.acknowledged,
                onClick = onAcknowledge,
            )

            Spacer(Modifier.height(14.dp))
            val pauseLabel = when {
                state.phase == Phase.IDLE || state.phase == Phase.STOPPED -> stringResource(R.string.action_start_night)
                state.paused -> stringResource(R.string.action_resume)
                else -> stringResource(R.string.action_pause)
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                GhostAction(
                    text = pauseLabel,
                    onClick = onPauseToggle,
                    modifier = Modifier.weight(1f),
                )
                GhostAction(
                    text = "Dashboard",
                    onClick = onDashboard,
                    modifier = Modifier.weight(1f),
                )
                if (state.phase == Phase.MONITORING || state.phase == Phase.PAUSED || state.phase == Phase.CALIBRATING) {
                    GhostAction(
                        text = stringResource(R.string.action_end_night),
                        onClick = { confirmEnd = true },
                        tint = Bb.SignalAmber,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
            Spacer(Modifier.height(10.dp))
            ZeroBytesFooter()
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
                        Text("Keep watching", color = Bb.Accent)
                    }
                },
            )
        }
    }
}
