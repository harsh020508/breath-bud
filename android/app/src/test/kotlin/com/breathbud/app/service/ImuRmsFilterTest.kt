package com.breathbud.app.service

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.sqrt

/**
 * The Kotlin guard must trip at exactly the same threshold as the Rust sentinel:
 * `imu_rms > 0.20` m/s² in `crates/breathbud-core`.
 */
class ImuRmsFilterTest {

    @Test
    fun `a resting phone is not vibrating`() {
        val filter = ImuRmsFilter(16)
        repeat(16) { filter.add(0f, 0f, 0f) }
        assertEquals(0f, filter.rms, 1e-6f)
        assertFalse(filter.active)
    }

    @Test
    fun `rms is the magnitude of the vibration vector`() {
        val filter = ImuRmsFilter(16)
        filter.add(0.2f, 0f, 0f)
        assertEquals(0.2f, filter.rms, 1e-5f)
        assertFalse("0.20 is not greater than the 0.20 threshold", filter.active)

        filter.add(0.4f, 0f, 0f)
        assertEquals(sqrt((0.04 + 0.16) / 2).toFloat(), filter.rms, 1e-5f)
        assertTrue(filter.active)
    }

    @Test
    fun `gravity removal leaves a stationary phone quiet`() {
        // Simulate the raw accelerometer path: 9.81 on Z plus a 1 % ripple.
        val raw = FloatArray(3) { 0f }
        raw[2] = 9.81f
        val filter = ImuRmsFilter(8)
        var gravity = raw[2]
        var rms = 0f
        repeat(120) { i ->
            val sample = 9.81f + (if (i % 2 == 0) 0.01f else -0.01f)
            gravity = gravity * 0.9f + sample * 0.1f
            rms = filter.add(0f, 0f, sample - gravity)
        }
        assertTrue(rms < 0.20f)
        assertFalse(filter.active)
    }

    @Test
    fun `old samples are evicted from the ring`() {
        val filter = ImuRmsFilter(4)
        repeat(4) { filter.add(1f, 0f, 0f) }
        assertEquals(1f, filter.rms, 1e-5f)
        repeat(4) { filter.add(0f, 0f, 0f) }
        assertEquals(0f, filter.rms, 1e-5f)
        assertFalse(filter.active)
    }
}
