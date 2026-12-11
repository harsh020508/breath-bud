package com.breathbud.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.breathbud.app.cloud.OvernightSummary
import com.breathbud.app.ui.components.BbCard
import com.breathbud.app.ui.components.GhostAction
import com.breathbud.app.ui.components.MetricTile
import com.breathbud.app.ui.components.PrimaryAction
import com.breathbud.app.ui.components.SectionLabel
import com.breathbud.app.ui.components.ZeroBytesFooter
import com.breathbud.app.ui.theme.Bb
import com.breathbud.app.ui.theme.BbType

/**
 * DESIGN §6.5. The morning report preview. The PDF itself is generated only on
 * Share, so no file exists on disk unless the family asks for one.
 */
@Composable
fun ReportScreen(
    summary: OvernightSummary,
    pairCode: String,
    shareToken: String,
    onShare: () -> Unit,
    onBack: () -> Unit,
) {
    val fmt = remember { java.text.SimpleDateFormat("d MMM · HH:mm", java.util.Locale.US) }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bb.Surface)
            .systemBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 18.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            SectionLabel("Morning report")
            GhostAction("Back", onBack)
        }
        Spacer(Modifier.height(12.dp))
        Text(
            "Overnight summary",
            style = MaterialTheme.typography.headlineSmall,
            color = Bb.Text,
        )
        Text(
            "${fmt.format(java.util.Date(summary.startedAtMs))} → ${fmt.format(java.util.Date(summary.endedAtMs))}",
            style = BbType.Micro,
            color = Bb.Muted,
        )
        Spacer(Modifier.height(18.dp))

        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            MetricTile("Min", "${summary.bpmMin.toInt()}", "bpm", Modifier.weight(1f))
            MetricTile("Avg", "${summary.bpmAvg.toInt()}", "bpm", Modifier.weight(1f), Bb.Accent)
            MetricTile("Max", "${summary.bpmMax.toInt()}", "bpm", Modifier.weight(1f))
        }
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            MetricTile("Avg SQI", "${summary.avgSqi.toInt()}", "/100", Modifier.weight(1f))
            MetricTile("Apnea", "${summary.apneaCount}", "events", Modifier.weight(1f))
            MetricTile("OSA", "${summary.osaCount}", "events", Modifier.weight(1f))
        }
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            MetricTile("Cough", "${summary.coughCount}", "", Modifier.weight(1f))
            MetricTile("Wheeze", "${summary.wheezeCount}", "", Modifier.weight(1f))
            MetricTile("Bed exits", "${summary.bedExits}", "", Modifier.weight(1f))
        }

        Spacer(Modifier.height(18.dp))
        BbCard {
            Column {
                SectionLabel("Sharing")
                Spacer(Modifier.height(8.dp))
                Text("Pair code", style = BbType.Micro, color = Bb.Muted)
                Text(pairCode, style = BbType.Readout, color = Bb.Accent)
                Spacer(Modifier.height(10.dp))
                Text("Summary share token", style = BbType.Micro, color = Bb.Muted)
                Text(shareToken, style = BbType.Micro, color = Bb.Text)
                Spacer(Modifier.height(10.dp))
                Text(
                    "The share token grants read access to this night only. It never carries audio.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Bb.Muted,
                )
            }
        }

        Spacer(Modifier.height(18.dp))
        Text(
            "BreathBud is a safety aid, not a diagnostic device. It does not diagnose or treat any condition and does not call emergency services.",
            style = MaterialTheme.typography.bodySmall,
            color = Bb.Muted,
        )
        Spacer(Modifier.height(20.dp))
        PrimaryAction("Share PDF report", onShare)
        Spacer(Modifier.height(14.dp))
        ZeroBytesFooter()
        Spacer(Modifier.height(10.dp))
    }
}
