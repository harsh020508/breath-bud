package com.breathbud.app.state

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class StaleFrameGuardTest {
    @Test
    fun `changing frames are live`() {
        val g = StaleFrameGuard(500L)
        assertFalse(g.observe(1, 1000))
        assertFalse(g.observe(2, 1100))
        assertFalse(g.observe(3, 1700))
    }

    @Test
    fun `unchanged frame past 500 ms triggers once and re-arms`() {
        val g = StaleFrameGuard(500L)
        assertFalse(g.observe(10, 1000))
        assertFalse(g.observe(10, 1400))
        assertTrue(g.observe(10, 1501))
        assertFalse(g.observe(10, 1800))
        assertTrue(g.observe(10, 2100))
        // A new frame clears the stall.
        assertFalse(g.observe(11, 2200))
        assertFalse(g.observe(11, 2700))
        assertTrue(g.observe(11, 2800))
    }

    @Test
    fun `reset clears the previous frame`() {
        val g = StaleFrameGuard(500L)
        assertFalse(g.observe(10, 1000))
        g.reset()
        assertFalse(g.observe(10, 5000))
    }
}
