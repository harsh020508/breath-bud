package com.breathbud.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.breathbud.app.state.MonitorUiState
import com.breathbud.app.ui.components.BbCard
import com.breathbud.app.ui.components.BadgePill
import com.breathbud.app.ui.components.GhostAction
import com.breathbud.app.ui.components.SectionLabel
import com.breathbud.app.ui.theme.Bb
import com.breathbud.app.ui.theme.BbType
import com.breathbud.app.ui.theme.LocalReduceMotion

/** DESIGN §6.2: live SNR, the listen-before-talk band and the Oboe preset badge. */
@Composable
fun CalibrationScreen(
    state: MonitorUiState,
    onRecalibrate: () -> Unit,
) {
    val c = state.calibration
    val progress = if (c.total <= 0) 0f else (c.slot.toFloat() / c.total).coerceIn(0f, 1f)
    val reduceMotion = LocalReduceMotion.current

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bb.Surface)
            .systemBarsPadding()
            .padding(horizontal = 20.dp, vertical = 18.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        SectionLabel("Startup calibration")
        Spacer(Modifier.height(10.dp))
        Text(
            if (c.done) "Calibration complete" else "Sweeping the sonar band",
            style = MaterialTheme.typography.headlineSmall,
            color = Bb.Text,
        )
        Spacer(Modifier.height(6.dp))
        Text(
            when {
                c.phase == "MODE_B" || state.config.mode == com.breathbud.app.model.EmitterMode.WHITE_NOISE ->
                    "6.0–16.0 kHz white noise mode"
                c.phase == "LBT" -> "Listen-before-talk check"
                else -> "16.5–21.5 kHz in 500 Hz steps"
            },
            style = MaterialTheme.typography.bodySmall,
            color = Bb.Muted,
        )

        Spacer(Modifier.height(28.dp))
        Text(
            // 0 Hz means "no band yet", not a 0.0 kHz carrier. Printing it as a
            // number made a dead engine look like a real sweep stuck at zero.
            if (c.centreHz > 0f) {
                "${"%.1f".format(java.util.Locale.US, c.centreHz / 1000f)} kHz"
            } else {
                "—"
            },
            style = BbType.ReadoutLarge,
            color = Bb.Accent,
        )
        Spacer(Modifier.height(14.dp))
        Box(
            Modifier
                .fillMaxWidth()
                .height(8.dp)
                .background(Bb.SurfaceRaised, RoundedCornerShape(4.dp)),
        ) {
            Box(
                Modifier
                    .fillMaxWidth(progress)
                    .height(8.dp)
                    .background(if (c.modeB) Bb.SignalAmber else Bb.Accent, RoundedCornerShape(4.dp)),
            )
        }
        Spacer(Modifier.height(8.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("slot ${c.slot} / ${c.total}", style = BbType.Micro, color = Bb.Muted)
            Text("SNR ${"%.1f".format(java.util.Locale.US, c.bestSnrDb)} dB", style = BbType.Micro, color = Bb.Muted)
        }

        Spacer(Modifier.height(28.dp))
        BbCard(Modifier.fillMaxWidth()) {
            Column {
                SectionLabel("Hardware")
                Spacer(Modifier.height(10.dp))
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Oboe input preset", style = MaterialTheme.typography.bodyMedium, color = Bb.Text)
                    BadgePill(state.preset, if (state.preset == "UNPROCESSED") Bb.SignalGreen else Bb.SignalAmber)
                }
                Spacer(Modifier.height(8.dp))
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("Sample rate", style = MaterialTheme.typography.bodyMedium, color = Bb.Text)
                    Text(
                        // Integer division printed "0 kHz" before the first poll and
                        // rounded 44100 down to "44 kHz".
                        if (state.sampleRate > 0) {
                            "${"%.1f".format(java.util.Locale.US, state.sampleRate / 1000f)} kHz"
                        } else {
                            "—"
                        },
                        style = BbType.Readout,
                        color = Bb.Text,
                    )
                }
                Spacer(Modifier.height(8.dp))
                Text(
                    if (reduceMotion) "Reduced motion is on."
                    else "Single-stream full-duplex sweep with zero disk writes.",
                    style = BbType.Micro,
                    color = Bb.Muted,
                )
            }
        }

        Spacer(Modifier.height(22.dp))
        if (c.verdict != null) {
            BbCard(
                Modifier.fillMaxWidth(),
                accent = if (c.modeB) Bb.SignalAmber else Bb.Accent,
            ) {
                Column {
                    SectionLabel("Verdict")
                    Spacer(Modifier.height(6.dp))
                    Text(c.verdict, style = MaterialTheme.typography.bodyMedium, color = Bb.Text)
                }
            }
        }

        Spacer(Modifier.weight(1f))
        Text(
            "Microphone audio stays in RAM. 0 bytes audio saved.",
            style = BbType.Micro,
            color = Bb.Muted,
        )
        Spacer(Modifier.height(14.dp))
        GhostAction(
            "Recalibrate",
            onRecalibrate,
            enabled = !c.running,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(10.dp))
    }
}
