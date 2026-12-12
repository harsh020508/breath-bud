package com.breathbud.app.audio

import com.breathbud.app.model.EmitterMode
import com.breathbud.app.model.MonitorConfig
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * PRD 5.2: 11 sweep centres from 16.5 to 21.5 kHz (about 3.0 s at 272 ms each),
 * a 2.0-2.5 kHz transmitter band, a 500 ms LBT check and a Mode B fallback.
 */
class SonarBandPlannerTest {

    @Test
    fun `sweep has eleven centres spanning the legal band`() {
        val centres = SonarBandPlanner.sweepCentres()
        assertEquals(11, centres.size)
        assertEquals(16_500f, centres.first(), 0.01f)
        assertEquals(21_500f, centres.last(), 0.01f)
        assertEquals(2_992L, 11 * SonarBandPlanner.SLOT_MS)
        assertTrue("sweep is ~3 s", 11 * SonarBandPlanner.SLOT_MS in 2_900L..3_100L)
    }

    @Test
    fun `edge candidates keep a narrower band inside the sweep`() {
        val (low, high) = SonarBandPlanner.bandForCentre(16_500f)
        assertEquals(16_500f, low, 0.01f)
        assertEquals(17_500f, high, 0.01f)

        val (middleLow, middleHigh) = SonarBandPlanner.bandForCentre(19_000f)
        assertEquals(2_000f, middleHigh - middleLow, 0.01f)

        val (endLow, endHigh) = SonarBandPlanner.bandForCentre(21_500f)
        assertEquals(20_500f, endLow, 0.01f)
        assertEquals(21_500f, endHigh, 0.01f)
    }

    @Test
    fun `candidates are all lucky chirp and mode B is white noise 6-16 kHz`() {
        val candidates = SonarBandPlanner.candidates()
        assertEquals(11, candidates.size)
        assertTrue(candidates.all { it.mode == EmitterMode.LUCKY_CHIRP })
        val modeB = SonarBandPlanner.modeB()
        assertEquals(EmitterMode.WHITE_NOISE, modeB.mode)
        assertEquals(6_000f, modeB.lowHz, 0.01f)
        assertEquals(16_000f, modeB.highHz, 0.01f)
    }

    @Test
    fun `maxCarrierHz mirrors the C++ 44_1 kHz clamp`() {
        assertEquals(21_500f, SonarBandPlanner.maxCarrierHz(48_000), 0.01f)
        assertEquals(19_500f, SonarBandPlanner.maxCarrierHz(44_100), 0.01f)
        // OboeEngine::adaptBandForRate takes 0.45 * rate when that is lower.
        assertEquals(18_000f, SonarBandPlanner.maxCarrierHz(40_000), 0.01f)
        assertEquals(21_500f, SonarBandPlanner.maxCarrierHz(0), 0.01f)
    }

    @Test
    fun `a 44_1 kHz plan never repeats a band or exceeds the ceiling`() {
        val candidates = SonarBandPlanner.candidates(44_100)
        assertTrue("the sweep still covers the useful band", candidates.size >= 6)
        assertTrue(candidates.all { it.highHz <= 19_500f + 0.01f })
        assertTrue(candidates.all { it.widthHz >= 1_000f })
        // Several top centres used to clamp onto the identical 17.5-19.5 kHz band,
        // so the sweep "won" with a duplicate and reported a carrier it never emitted.
        assertEquals(candidates.size, candidates.map { it.lowHz to it.highHz }.toSet().size)
    }

    @Test
    fun `a centre above the ceiling slides the window down rather than inverting`() {
        val (low, high) = SonarBandPlanner.bandForCentre(21_500f, 44_100)
        assertEquals(19_500f, high, 0.01f)
        assertEquals(17_500f, low, 0.01f)
        assertTrue(high > low)
    }

    @Test
    fun `controller uses an explicit rate-aware plan`() = runTest {
        val plan = SonarBandPlanner.candidates(44_100)
        val seen = mutableListOf<BandCandidate>()
        val controller = CalibrationController(
            measureSlot = { candidate -> seen += candidate; BandMeasurement(candidate, 30f, 80, 10) },
            measureLbt = { 24f to 70 },
            onProgress = { assertEquals(plan.size, it.total) },
        )
        controller.run(MonitorConfig(), plan)
        assertEquals(plan, seen)
    }

    @Test
    fun `pick requires SNR and SQI and prefers the highest SNR`() {
        val candidates = SonarBandPlanner.candidates()
        val weak = BandMeasurement(candidates[0], snrDb = 9f, sqi = 90, frames = 10)
        val quiet = BandMeasurement(candidates[1], snrDb = 22f, sqi = 40, frames = 10)
        val best = BandMeasurement(candidates[2], snrDb = 18f, sqi = 70, frames = 10)
        val chosen = SonarBandPlanner.pick(listOf(weak, quiet, best))
        assertEquals(best, chosen)
        assertEquals(null, SonarBandPlanner.pick(listOf(weak, quiet)))
    }

    @Test
    fun `LBT needs both 15 dB and SQI 50`() {
        assertTrue(SonarBandPlanner.lbtPassed(15f, 50))
        assertFalse(SonarBandPlanner.lbtPassed(14.9f, 90))
        assertFalse(SonarBandPlanner.lbtPassed(30f, 49))
    }

    @Test
    fun `controller sweeps then falls back to mode B when every slot is unusable`() = runTest {
        val measured = mutableListOf<BandCandidate>()
        val controller = CalibrationController(
            measureSlot = { candidate ->
                measured += candidate
                BandMeasurement(candidate, snrDb = 4f, sqi = 20, frames = 10)
            },
            measureLbt = { 8f to 30 },
        )
        val result = controller.run(MonitorConfig())

        assertEquals(11, measured.size)
        assertTrue(result.modeB)
        assertFalse(result.lbtPassed)
        assertEquals(EmitterMode.WHITE_NOISE, result.config.mode)
        assertEquals(6_000f, result.config.bandLowHz, 0.01f)
        assertEquals(16_000f, result.config.bandHighHz, 0.01f)
        assertEquals(11, result.measurements.size)
    }

    @Test
    fun `controller locks the best usable band and passes LBT`() = runTest {
        var lbtCandidate: BandCandidate? = null
        val controller = CalibrationController(
            measureSlot = { candidate ->
                val snr = if (candidate.centreHz == 18_500f) 28f else 12f
                BandMeasurement(candidate, snrDb = snr, sqi = 80, frames = 12)
            },
            measureLbt = { candidate ->
                lbtCandidate = candidate
                24f to 76
            },
        )
        val result = controller.run(MonitorConfig())

        assertFalse(result.modeB)
        assertTrue(result.lbtPassed)
        assertEquals(18_500f, result.chosen.centreHz, 0.01f)
        assertEquals(18_500f, lbtCandidate!!.centreHz, 0.01f)
        assertEquals(EmitterMode.LUCKY_CHIRP, result.config.mode)
        assertEquals(76, result.lbtSqi)
    }

    @Test
    fun `demo profile shrinks the apnea threshold but stays a real monitor`() {
        val prod = MonitorConfig(apneaSec = 15f)
        val demo = prod.copy(demo = true)
        assertEquals(15f, prod.effectiveApneaSec, 0f)
        assertEquals(12f, demo.effectiveApneaSec, 0f)
    }

    @Test
    fun `controller skips ultrasonic sweep when whiteNoise, hearingAid, or non-adult is set`() = runTest {
        for (cfg in listOf(
            MonitorConfig(whiteNoise = true),
            MonitorConfig(hearingAid = true),
            MonitorConfig(ageProfile = com.breathbud.app.model.AgeProfile.CHILD),
            MonitorConfig(ageProfile = com.breathbud.app.model.AgeProfile.INFANT),
        )) {
            val swept = mutableListOf<BandCandidate>()
            val controller = CalibrationController(
                measureSlot = { c -> swept += c; BandMeasurement(c, 30f, 80, 10) },
                measureLbt = { c ->
                    assertEquals(EmitterMode.WHITE_NOISE, c.mode)
                    22f to 75
                },
            )
            val result = controller.run(cfg)
            assertTrue("ultrasonic sweep should be skipped for $cfg", swept.isEmpty())
            assertTrue(result.modeB)
            assertTrue(result.lbtPassed)
            assertEquals(EmitterMode.WHITE_NOISE, result.config.mode)
        }
    }
}
