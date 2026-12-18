package com.breathbud.app.report

import com.breathbud.app.cloud.OvernightSummary
import com.breathbud.app.model.AgeProfile
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MorningPdfAssessmentTest {
    private fun summary(bpmAvg: Float) = OvernightSummary(
        startedAtMs = 0L,
        endedAtMs = 0L,
        bpmMin = bpmAvg,
        bpmAvg = bpmAvg,
        bpmMax = bpmAvg,
        apneaCount = 0,
        osaCount = 0,
        coughCount = 0,
        wheezeCount = 0,
        bedExits = 0,
        avgSqi = 80f,
    )

    @Test
    fun `infant rate 35 to 40 bpm is inside the infant range`() {
        val lines = MorningPdfGenerator.assessment(AgeProfile.INFANT, summary(37f))
        assertTrue(lines.first().contains("within the infant range"))
        assertFalse(lines.first().contains("above"))
    }

    @Test
    fun `adult rate 37 bpm is flagged above the adult range`() {
        val lines = MorningPdfGenerator.assessment(AgeProfile.ADULT, summary(37f))
        assertTrue(lines.first().contains("above the adult range"))
    }

    @Test
    fun `child range uses child limits`() {
        val lines = MorningPdfGenerator.assessment(AgeProfile.CHILD, summary(30f))
        assertTrue(lines.first().contains("within the child range"))
    }
}
