package com.breathbud.app.bioacoustics

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.sin

/**
 * The deterministic Stage 4 pre-filters, ported from `web/src/bioacoustics/prefilter.ts`.
 * These rules are what keep an O2 concentrator click from becoming a cough and a
 * CPAP mask leak from becoming an OSA event.
 */
class BioacousticFiltersTest {

    private fun sine(freq: Double, amp: Double, seconds: Double, rate: Int = 16_000): FloatArray {
        val n = (seconds * rate).toInt()
        return FloatArray(n) { i -> (amp * sin(2.0 * PI * freq * i / rate)).toFloat() }
    }

    @Test
    fun `O2 impulse is masked only after a quiet baseline`() {
        val masker = O2ImpulseMasker()
        val block = FloatArray(2_000) { 0.002f }
        block[1_000] = 0.6f
        val masked = masker.process(block, block.size)
        assertTrue("the impulse and the rest of its 80 ms pulse are zeroed", masked >= 1_000)
        assertEquals(0f, block[1_000], 0f)
        assertEquals(1, masker.maskedCount)
        assertTrue(masker.lastMaskAtS > 0.0)
    }

    @Test
    fun `a loud steady signal is not treated as an O2 click`() {
        val masker = O2ImpulseMasker()
        // One block raises the 120 ms envelope; the click it contains is masked once,
        // exactly as the PWA's masker does on the first loud block of a session.
        val prime = sine(440.0, 0.4, 0.25)
        masker.process(prime, prime.size)
        val block = sine(440.0, 0.4, 0.25)
        val masked = masker.process(block, block.size)
        assertEquals(0, masked)
        assertEquals(1, masker.maskedCount)
    }

    @Test
    fun `CPAP mask leak is detected after the hold window`() {
        val detector = CpapHissDetector()
        val hiss = sine(5_500.0, 0.45, 0.5)
        repeat(5) { detector.process(hiss.copyOf(), 0.5, hiss.size) }
        assertTrue(detector.leak)
        assertTrue(detector.lastRatio > CpapHissDetector.CPAP_LEAK_RATIO)
    }

    @Test
    fun `quiet room clears a CPAP leak after one second`() {
        val detector = CpapHissDetector()
        val hiss = sine(5_500.0, 0.45, 0.5)
        repeat(5) { detector.process(hiss.copyOf(), 0.5, hiss.size) }
        assertTrue(detector.leak)
        val quiet = FloatArray(8_000) { 0f }
        repeat(4) { detector.process(quiet, 0.5, quiet.size) }
        assertFalse(detector.leak)
    }

    @Test
    fun `wheeze band needs sustained energy`() {
        val corroborator = WheezeCorroborator()
        val band = sine(600.0, 0.3, 0.25)
        val first = corroborator.process(band.copyOf(), 0.25, band.size)
        assertFalse(first)
        val second = corroborator.process(band.copyOf(), 0.25, band.size)
        val third = corroborator.process(band.copyOf(), 0.25, band.size)
        assertTrue(second || third)
        assertTrue(corroborator.lastRatio > WheezeCorroborator.WHEEZE_BAND_RATIO)
    }

    @Test
    fun `OSA needs snoring then a ten second silence then a recovery gasp`() {
        val tracker = SnoreDropoutTracker()
        var state = tracker.update(0.6, false, 1.0)
        assertTrue(state.snoring)
        repeat(11) {
            state = tracker.update(0.05, false, 1.0)
            assertFalse(state.recoveryGasp)
        }
        assertTrue(state.inDropout)
        assertTrue(state.dropoutS >= SnoreDropoutTracker.OSA_DROPOUT_S)

        state = tracker.update(0.10, true, 1.0)
        assertTrue(state.recoveryGasp)
        assertEquals(0.0, state.dropoutS, 1e-9)
    }

    @Test
    fun `quiet sleeper can never manufacture an OSA event`() {
        val tracker = SnoreDropoutTracker()
        var state = tracker.update(0.0, false, 1.0)
        repeat(20) { state = tracker.update(0.0, false, 1.0) }
        assertFalse(state.inDropout)
        state = tracker.update(0.0, true, 1.0)
        assertFalse(state.recoveryGasp)
    }

    @Test
    fun `edge detector emits once per crossing`() {
        val edge = EdgeDetector(onThreshold = 0.5, offThreshold = 0.2)
        assertTrue(edge.update(0.6))
        assertFalse(edge.update(0.7))
        assertFalse(edge.update(0.4))
        assertFalse(edge.update(0.1))
        assertTrue(edge.update(0.55))
    }

    @Test
    fun `biquad band-pass is stable at the 16 kHz Nyquist edge`() {
        val filter = Biquad()
        filter.setBand(16_000.0, 20_000.0, 16_000.0)
        var last = 0.0
        repeat(1_000) { last = filter.process(0.1) }
        assertTrue(last.isFinite())
        assertTrue(last < 1.0)
    }
}
