package com.breathbud.app.report

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.pdf.PdfDocument
import androidx.core.content.FileProvider
import com.breathbud.app.BuildConfig
import com.breathbud.app.cloud.OvernightSummary
import com.breathbud.app.model.AgeProfile
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * The morning report (PRD 9.4): a one-page PDF of the night's scalars plus the
 * share token, written to the app cache and shared through [FileProvider].
 *
 * The PDF intentionally contains numbers, timestamps and the summary assessment,
 * never a waveform recording, a spectrogram of raw audio or a WAV attachment. The
 * cache file is deleted after 24 h by the activity's housekeeping so a stale report
 * never lives on disk longer than the user expects.
 */
object MorningPdfGenerator {
    private const val PAGE_W = 595
    private const val PAGE_H = 842
    private const val BG = 0xFFFFFFFF.toInt()
    private const val INK = 0xFF111114.toInt()
    private const val MUTED = 0xFF5C5C66.toInt()
    private const val ACCENT = 0xFFB3251F.toInt()

    fun generate(
        context: Context,
        summary: OvernightSummary,
        shareToken: String,
        pairCode: String,
        hearUploads: Boolean = false,
    ): File {
        val dir = File(context.cacheDir, "reports").apply { mkdirs() }
        val stamp = SimpleDateFormat("yyyyMMdd-HHmm", Locale.US)
            .format(Date(if (summary.startedAtMs > 0) summary.startedAtMs else System.currentTimeMillis()))
        val file = File(dir, "breathbud-$stamp.pdf")

        val document = PdfDocument()
        val page = document.startPage(PdfDocument.PageInfo.Builder(PAGE_W, PAGE_H, 1).create())
        val canvas = page.canvas
        canvas.drawColor(BG)

        val title = Paint().apply {
            color = INK
            textSize = 24f
            typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            isAntiAlias = true
        }
        val heading = Paint().apply {
            color = INK
            textSize = 13f
            typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            isAntiAlias = true
        }
        val body = Paint().apply {
            color = INK
            textSize = 12f
            isAntiAlias = true
        }
        val note = Paint().apply {
            color = MUTED
            textSize = 10f
            isAntiAlias = true
        }
        val rule = Paint().apply {
            color = 0xFFE1E1E6.toInt()
            strokeWidth = 1f
        }

        var y = 64f
        canvas.drawText("BreathBud overnight report", 48f, y, title)
        y += 22f
        canvas.drawText(window(summary), 48f, y, body)
        y += 16f
        canvas.drawLine(48f, y, PAGE_W - 48f, y, rule)
        y += 34f

        canvas.drawText("Breathing", 48f, y, heading)
        y += 22f
        val stats = listOf(
            "Breaths per minute" to "${summary.bpmMin.toInt()} min · ${summary.bpmAvg.toInt()} avg · ${summary.bpmMax.toInt()} max",
            "Average signal quality" to "${summary.avgSqi.toInt()} / 100",
            "Apnea events (>= threshold)" to summary.apneaCount.toString(),
            "OSA / snore-dropout events" to summary.osaCount.toString(),
            "Cough events" to summary.coughCount.toString(),
            "Wheeze alerts" to summary.wheezeCount.toString(),
            "Bed exits" to summary.bedExits.toString(),
        )
        for ((label, value) in stats) {
            canvas.drawText(label, 48f, y, body)
            canvas.drawText(value, 300f, y, body)
            y += 20f
        }

        y += 18f
        canvas.drawLine(48f, y, PAGE_W - 48f, y, rule)
        y += 30f
        canvas.drawText("Assessment", 48f, y, heading)
        y += 22f
        for (line in assessment(summary.ageProfile, summary)) {
            canvas.drawText(line, 48f, y, body)
            y += 18f
        }

        y += 18f
        canvas.drawText("Sharing", 48f, y, heading)
        y += 22f
        canvas.drawText("Pair code: $pairCode", 48f, y, body.apply { color = ACCENT })
        y += 18f
        canvas.drawText("Summary share token: $shareToken", 48f, y, body)
        y += 18f
        canvas.drawText("The share token grants read access to this night only.", 48f, y, note)

        y = PAGE_H - 96f
        canvas.drawLine(48f, y, PAGE_W - 48f, y, rule)
        y += 18f
        canvas.drawText(
            "BreathBud is a safety aid, not a diagnostic device. It does not diagnose or treat any condition.",
            48f,
            y,
            note,
        )
        y += 14f
        canvas.drawText(
            if (hearUploads) {
                "Privacy: no audio stored. With consent, 2 s clips went to the configured HeAR endpoint."
            } else {
                "Privacy: 0 bytes of audio were recorded, stored or attached. This report contains scalars only."
            },
            48f,
            y,
            note,
        )

        document.finishPage(page)
        file.outputStream().use { document.writeTo(it) }
        document.close()
        return file
    }

    fun shareIntent(context: Context, file: File): Intent {
        val uri = FileProvider.getUriForFile(
            context,
            "${BuildConfig.APPLICATION_ID}.fileprovider",
            file,
        )
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "application/pdf"
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, "BreathBud overnight report")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        return Intent.createChooser(send, "Share overnight report").apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    fun share(
        context: Context,
        summary: OvernightSummary,
        shareToken: String,
        pairCode: String,
        hearUploads: Boolean = false,
    ): File {
        val file = generate(context, summary, shareToken, pairCode, hearUploads)
        context.startActivity(shareIntent(context, file))
        return file
    }

    /** Removes report PDFs older than 24 h; called when the dashboard opens. */
    fun housekeeping(context: Context) {
        val dir = File(context.cacheDir, "reports")
        if (!dir.isDirectory) return
        val cutoff = System.currentTimeMillis() - 24L * 60L * 60L * 1000L
        dir.listFiles()?.forEach { candidate ->
            if (candidate.isFile && candidate.lastModified() < cutoff) {
                runCatching { candidate.delete() }
            }
        }
    }

    private fun window(summary: OvernightSummary): String {
        val fmt = SimpleDateFormat("EEE d MMM, HH:mm", Locale.US)
        val start = if (summary.startedAtMs > 0) fmt.format(Date(summary.startedAtMs)) else "unknown"
        val end = fmt.format(Date(if (summary.endedAtMs > 0) summary.endedAtMs else System.currentTimeMillis()))
        return "$start -> $end"
    }

    private fun profileRange(profile: AgeProfile): Triple<Float, Float, String> = when (profile) {
        AgeProfile.ADULT -> Triple(8f, 24f, "adult")
        AgeProfile.CHILD -> Triple(12f, 38f, "child")
        AgeProfile.INFANT -> Triple(25f, 65f, "infant")
    }

    internal fun assessment(profile: AgeProfile, summary: OvernightSummary): List<String> {
        val lines = mutableListOf<String>()
        val bpmAvg = summary.bpmAvg
        if (bpmAvg <= 0f) {
            lines += "No reliable breathing rate was measured. Check microphone placement and recalibrate."
            return lines
        }
        val (low, high, label) = profileRange(profile)
        lines += when {
            bpmAvg < low -> "Average rate is below the $label range; review the night with a clinician."
            bpmAvg > high -> "Average rate is above the $label range; confirm the room and sensor setup."
            else -> "Average resting rate is within the $label range."
        }
        if (summary.apneaCount > 0 || summary.osaCount > 0) {
            lines += "Repeated pauses were logged. BreathBud is not a sleep study; discuss with a clinician."
        }
        if (summary.wheezeCount > 0) {
            lines += "Wheeze alerts were corroborated. Keep the rescue plan close and follow the care plan."
        }
        if (summary.bedExits > 0) {
            lines += "Bed exits were detected; the fall-check window stayed armed during the night."
        }
        if (lines.size == 1) lines += "No escalation was needed during this night."
        return lines
    }
}
