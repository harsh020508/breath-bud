package com.breathbud.app.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.res.stringResource
import com.breathbud.app.R
import com.breathbud.app.model.SentinelState
import com.breathbud.app.ui.theme.Bb
import com.breathbud.app.ui.theme.BbShapes
import com.breathbud.app.ui.theme.BbType

@Composable
fun SectionLabel(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text.uppercase(),
        style = MaterialTheme.typography.labelMedium,
        color = Bb.Muted,
        modifier = modifier,
    )
}

@Composable
fun BbCard(
    modifier: Modifier = Modifier,
    accent: Color? = null,
    content: @Composable () -> Unit,
) {
    Box(
        modifier = modifier
            .background(Bb.Surface, BbShapes.Card)
            .border(
                BorderStroke(if (accent != null) 2.dp else 1.dp, accent ?: Bb.Line),
                BbShapes.Card,
            )
            .padding(18.dp),
    ) {
        content()
    }
}

@Composable
fun MetricTile(
    key: String,
    value: String,
    unit: String = "",
    modifier: Modifier = Modifier,
    tint: Color = Bb.Text,
) {
    Column(
        modifier = modifier
            .background(Bb.Surface, BbShapes.Tile)
            .border(1.dp, Bb.Line, BbShapes.Tile)
            .padding(horizontal = 14.dp, vertical = 12.dp),
    ) {
        Text(
            key.uppercase(),
            style = MaterialTheme.typography.labelSmall,
            color = Bb.Muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.height(6.dp))
        Row(verticalAlignment = Alignment.Bottom) {
            Text(
                value,
                style = BbType.Readout,
                color = tint,
                maxLines = 1,
            )
            if (unit.isNotBlank()) {
                Spacer(Modifier.width(4.dp))
                Text(unit, style = BbType.Micro, color = Bb.Muted, modifier = Modifier.padding(bottom = 3.dp))
            }
        }
    }
}

@Composable
fun BadgePill(
    text: String,
    color: Color,
    modifier: Modifier = Modifier,
    filled: Boolean = false,
) {
    Box(
        modifier = modifier
            .background(if (filled) color.copy(alpha = 0.14f) else Color.Transparent, BbShapes.Pill)
            .border(1.dp, color, BbShapes.Pill)
            .padding(horizontal = 10.dp, vertical = 4.dp),
    ) {
        Text(
            text.uppercase(),
            style = MaterialTheme.typography.labelSmall,
            color = color,
            maxLines = 1,
        )
    }
}

@Composable
fun StateBadge(state: SentinelState, tier: Int, modifier: Modifier = Modifier) {
    val (color, label) = when {
        tier >= 1 || state == SentinelState.TIERED_ESCALATION -> Bb.SignalRed to "ESCALATION T$tier"
        state == SentinelState.SENSOR_FAULT -> Bb.SignalRed to "SENSOR FAULT"
        state == SentinelState.MOTION_PAUSE -> Bb.SignalAmber to "MOTION PAUSE"
        state == SentinelState.BED_EMPTY -> Bb.SignalAmber to "BED EMPTY"
        state == SentinelState.CALIBRATING -> Bb.Accent to "CALIBRATING"
        else -> Bb.SignalGreen to "MONITORING"
    }
    BadgePill(label, color, modifier, filled = state == SentinelState.MONITORING)
}

@Composable
fun PrimaryAction(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    Button(
        onClick = onClick,
        enabled = enabled,
        shape = BbShapes.Button,
        colors = ButtonDefaults.buttonColors(
            containerColor = Bb.Accent,
            contentColor = Bb.OnAccent,
            disabledContainerColor = Bb.SurfaceRaised,
            disabledContentColor = Bb.Muted,
        ),
        modifier = modifier.fillMaxWidth().heightIn(min = 56.dp),
    ) {
        Text(text, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Bold)
    }
}

@Composable
fun GhostAction(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tint: Color = Bb.Text,
) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        shape = BbShapes.Button,
        border = BorderStroke(1.dp, Bb.Line),
        colors = ButtonDefaults.outlinedButtonColors(
            containerColor = Color.Transparent,
            contentColor = tint,
            disabledContentColor = Bb.Muted,
        ),
        modifier = modifier.heightIn(min = 48.dp),
    ) {
        Text(text, style = MaterialTheme.typography.labelLarge)
    }
}

/** DESIGN §5: full width, 96 dp, quiet red material until acknowledged. */
@Composable
fun AckButton(
    acknowledged: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val border = if (acknowledged) Bb.SignalGreen else Bb.AckBorder
    val text = if (acknowledged) Bb.SignalGreen else Bb.AckText
    Button(
        onClick = onClick,
        enabled = enabled && !acknowledged,
        shape = BbShapes.Ack,
        colors = ButtonDefaults.buttonColors(
            containerColor = Bb.AckFill,
            contentColor = text,
            disabledContainerColor = Bb.AckFill,
            disabledContentColor = if (acknowledged) Bb.SignalGreen else Bb.Muted,
        ),
        border = BorderStroke(1.dp, border),
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 96.dp)
            .semantics { contentDescription = if (acknowledged) "Acknowledged" else "I am okay" },
    ) {
        Text(
            if (acknowledged) "Acknowledged" else "I am okay",
            fontSize = 22.sp,
            fontWeight = FontWeight.Bold,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
fun PassiveMeter(
    label: String,
    value: Float,
    modifier: Modifier = Modifier,
    hotThreshold: Float = 0.6f,
) {
    val clamped = value.coerceIn(0f, 1f)
    val color = if (clamped >= hotThreshold) Bb.SignalAmber else Bb.Accent
    Column(modifier) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(label.uppercase(), style = MaterialTheme.typography.labelSmall, color = Bb.Muted)
            Text(
                "${(clamped * 100).toInt()}",
                style = BbType.Micro,
                color = if (clamped >= hotThreshold) Bb.SignalAmber else Bb.Text,
            )
        }
        Spacer(Modifier.height(4.dp))
        Box(
            Modifier
                .fillMaxWidth()
                .height(6.dp)
                .background(Bb.SurfaceRaised, RoundedCornerShape(3.dp)),
        ) {
            Box(
                Modifier
                    .fillMaxWidth(clamped)
                    .height(6.dp)
                    .background(color, RoundedCornerShape(3.dp)),
            )
        }
    }
}

@Composable
fun ErrorBanner(
    text: String,
    modifier: Modifier = Modifier,
    accent: Color = Bb.SignalRed,
) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(accent.copy(alpha = 0.10f), BbShapes.Button)
            .border(1.dp, accent.copy(alpha = 0.5f), BbShapes.Button)
            .padding(horizontal = 14.dp, vertical = 12.dp),
    ) {
        Text(text, style = MaterialTheme.typography.bodyMedium, color = Bb.Text)
    }
}

/** Permanent privacy footer, DESIGN §6.4. Never conditional. */
@Composable
fun ZeroBytesFooter(modifier: Modifier = Modifier) {
    Row(
        modifier = modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.width(6.dp).height(6.dp).background(Bb.SignalGreen, RoundedCornerShape(3.dp)))
        Spacer(Modifier.width(8.dp))
        Text(
            stringResource(R.string.privacy_zero_bytes),
            style = BbType.Micro,
            fontFamily = FontFamily.Monospace,
            color = Bb.Muted,
        )
    }
}
