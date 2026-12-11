package com.breathbud.app.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.dp
import com.breathbud.app.ui.theme.Bb
import com.breathbud.app.ui.theme.BbShapes
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Range-Time Waterfall across the 35–150 cm corridor (DESIGN §5).
 * Crops the 512-bin CIR to 35–150 cm for the active sample rate, normalizes signed
 * dB magnitudes cleanly against the local floor, scrolls 40 time rows newest at
 * bottom, and marks the active locked chest bin with a 1 dp cyan hairline.
 */
@Composable
fun WaterfallChart(
    bins: FloatArray,
    modifier: Modifier = Modifier,
    lowCm: Float = 35f,
    highCm: Float = 150f,
    lockedRangeCm: Float = 0f,
    sampleRate: Int = 48_000,
) {
    val history = remember { ArrayDeque<FloatArray>(WATERFALL_HISTORY_ROWS) }
    val columns = 64
    if (bins.isNotEmpty()) {
        val sr = if (sampleRate > 0) sampleRate.toFloat() else 48_000f
        val loBin = ((lowCm / 100f) * 2f * sr / 343f).roundToInt().coerceIn(0, bins.size - 2)
        val hiBin = ((highCm / 100f) * 2f * sr / 343f).roundToInt().coerceIn(loBin + 2, bins.size)
        var peakDb = -120f
        for (i in loBin until hiBin) {
            val v = bins[i]
            if (v.isFinite() && v > peakDb) peakDb = v
        }
        val floorDb = max(-120f, peakDb - 45f)
        val spanDb = (peakDb - floorDb).coerceAtLeast(1f)
        val row = FloatArray(columns)
        val spanBins = (hiBin - loBin).toFloat()
        for (c in 0 until columns) {
            val from = loBin + ((c / columns.toFloat()) * spanBins).toInt().coerceIn(0, hiBin - loBin - 1)
            val to = loBin + (((c + 1) / columns.toFloat()) * spanBins).toInt().coerceIn(from - loBin + 1, hiBin - loBin)
            var best = -120f
            for (i in from until to) {
                val v = bins[i]
                if (v.isFinite() && v > best) best = v
            }
            row[c] = ((best - floorDb) / spanDb).coerceIn(0f, 1f)
        }
        val prev = history.lastOrNull()
        val same = prev != null && row.indices.all { prev[it] == row[it] }
        if (!same) {
            if (history.size >= WATERFALL_HISTORY_ROWS) history.removeFirst()
            history.addLast(row)
        }
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(150.dp)
            .background(Bb.Bg, BbShapes.Chart)
            .border(1.dp, Bb.Line, BbShapes.Chart),
    ) {
        Canvas(Modifier.fillMaxSize()) {
            val h = size.height
            if (history.isNotEmpty()) {
                val rows = history.size
                val cellW = size.width / columns
                val cellH = h / WATERFALL_HISTORY_ROWS
                val startY = h - rows * cellH
                history.forEachIndexed { rowIdx, row ->
                    val y = startY + rowIdx * cellH
                    for (c in 0 until columns) {
                        val t = row[c]
                        if (t <= 0.05f) continue
                        drawRect(
                            color = ramp(t),
                            topLeft = Offset(c * cellW, y),
                            size = Size(cellW + 0.5f, cellH + 0.5f),
                        )
                    }
                }
            }
            if (lockedRangeCm in lowCm..highCm) {
                val frac = ((lockedRangeCm - lowCm) / (highCm - lowCm)).coerceIn(0f, 1f)
                val x = size.width * frac
                drawLine(Bb.Accent.copy(alpha = 0.85f), Offset(x, 0f), Offset(x, h), 1.5f)
            }
            drawLine(Bb.Line, Offset(0f, h - 1f), Offset(size.width, h - 1f), 1f)
            val tick = size.width / 4f
            for (i in 1..3) {
                drawLine(Bb.Line, Offset(tick * i, h), Offset(tick * i, h - 10f), 1f)
            }
        }
    }
}

private const val WATERFALL_HISTORY_ROWS = 36

/** Band-passed displacement trace, mm waveform, red 1.5 dp on black. */
@Composable
fun WaveformChart(
    values: FloatArray,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(110.dp)
            .background(Bb.Bg, BbShapes.Chart)
            .border(1.dp, Bb.Line, BbShapes.Chart),
    ) {
        Canvas(Modifier.fillMaxSize()) {
            val mid = size.height * 0.5f
            val amp = size.height * 0.40f
            val grid = Bb.Line
            for (i in 1..3) {
                val y = size.height * i / 4f
                drawLine(grid, Offset(0f, y), Offset(size.width, y), 1f)
            }
            if (values.size < 2) return@Canvas
            var peak = 1e-6f
            for (v in values) peak = max(peak, abs(v))
            val path = Path()
            val last = values.size - 1
            for (i in 0..last) {
                val x = size.width * i / last.toFloat()
                val y = mid - (values[i] / peak) * amp
                if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
            }
            drawPath(path, Bb.SignalRed, style = Stroke(width = 1.5f))
        }
    }
}

private fun ramp(t: Float): Color = when {
    t < 0.5f -> lerp(Bb.Accent, Bb.SignalAmber, t / 0.5f)
    else -> lerp(Bb.SignalAmber, Bb.SignalRed, (t - 0.5f) / 0.5f)
}

private fun lerp(a: Color, b: Color, t: Float): Color {
    val f = t.coerceIn(0f, 1f)
    return Color(
        red = a.red + (b.red - a.red) * f,
        green = a.green + (b.green - a.green) * f,
        blue = a.blue + (b.blue - a.blue) * f,
        alpha = 1f,
    )
}
