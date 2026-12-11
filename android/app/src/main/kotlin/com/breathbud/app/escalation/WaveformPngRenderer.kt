package com.breathbud.app.escalation

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import java.io.ByteArrayOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max

/**
 * Tier 3 waveform image: one PNG of the last 30 s band-passed displacement and the
 * scalar alarm context. The PNG lives in memory until it is attached to the
 * Worker payload (or the ntfy PUT); it is never written to storage by this class.
 */
object WaveformPngRenderer {
    const val WIDTH = 900
    const val HEIGHT = 480

    private const val BG = 0xFF000000.toInt()
    private const val GRID = 0xFF1D1D22.toInt()
    private const val TRACE = 0xFFFF3524.toInt()
    private const val TEXT = 0xFFECECEF.toInt()
    private const val MUTED = 0xFF8B8B94.toInt()

    /**
     * @param waveform band-passed displacement, oldest first; any length, scaled.
     * @param p2pMm peak-to-peak displacement for the scale label.
     */
    fun render(
        waveform: FloatArray,
        packet: AlertPacket,
        p2pMm: Float,
        nowMs: Long = System.currentTimeMillis(),
    ): ByteArray {
        val bitmap = Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        canvas.drawColor(BG)

        val grid = Paint().apply {
            color = GRID
            strokeWidth = 1f
            style = Paint.Style.STROKE
        }
        for (i in 1 until 8) {
            val y = HEIGHT * i / 8f
            canvas.drawLine(0f, y, WIDTH.toFloat(), y, grid)
        }
        for (i in 1 until 12) {
            val x = WIDTH * i / 12f
            canvas.drawLine(x, 0f, x, HEIGHT.toFloat(), grid)
        }

        val trace = Paint().apply {
            color = TRACE
            strokeWidth = 2.5f
            style = Paint.Style.STROKE
            isAntiAlias = true
        }
        val mid = HEIGHT * 0.52f
        val amp = HEIGHT * 0.34f
        val n = waveform.size
        if (n >= 2) {
            var peak = 1e-6f
            for (v in waveform) peak = max(peak, abs(v))
            var prevX = 0f
            var prevY = mid
            for (i in 0 until n) {
                val x = WIDTH * i / (n - 1).toFloat()
                val y = mid - (waveform[i] / peak) * amp
                if (i > 0) canvas.drawLine(prevX, prevY, x, y, trace)
                prevX = x
                prevY = y
            }
        }

        val title = Paint().apply {
            color = TEXT
            textSize = 34f
            typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            isAntiAlias = true
        }
        val label = Paint().apply {
            color = MUTED
            textSize = 24f
            typeface = Typeface.MONOSPACE
            isAntiAlias = true
        }
        val small = Paint().apply {
            color = MUTED
            textSize = 20f
            isAntiAlias = true
        }

        canvas.drawText(
            if (packet.demo) "BreathBud DEMO escalation" else "BreathBud escalation",
            32f,
            48f,
            title,
        )
        val stamp = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date(nowMs))
        canvas.drawText(stamp, 32f, 82f, label)

        val stats = buildString {
            append("Breathing ${packet.bpm.toInt()} bpm")
            append("   SQI ${packet.sqi}")
            append("   Apnea ${packet.apneaS.toInt()} s")
            append("   P2P ${"%.1f".format(Locale.US, p2pMm)} mm")
        }
        canvas.drawText(stats, 32f, HEIGHT - 62f, label)
        canvas.drawText(packet.trigger, 32f, HEIGHT - 92f, trace.let {
            Paint(it).apply { textSize = 24f; typeface = Typeface.MONOSPACE }
        })
        canvas.drawText(
            if (packet.patientPhone.isNotBlank()) "Patient phone ${packet.patientPhone}" else
                "Scalar alert. No audio was recorded or stored.",
            32f,
            HEIGHT - 26f,
            small,
        )

        val out = ByteArrayOutputStream(64 * 1024)
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        bitmap.recycle()
        return out.toByteArray()
    }

    private fun Paint(base: Paint): Paint = Paint(base)
}
