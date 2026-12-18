package com.breathbud.app.audio

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.sin
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Mirrors the C++ polyphase windowed-sinc FIR in `oboe_engine.cpp` (63 taps,
 * 32 phases, 7 kHz cutoff) and checks the alias rejection that the old
 * one-pole IIR could not give: 18-20 kHz energy must fold below -60 dB.
 */
class ResamplerSpecTest {
    private val taps = 63
    private val phases = 32
    private val cutoffHz = 7000.0

    private fun design(rate: Int): Array<FloatArray> {
        val fc = cutoffHz / rate
        return Array(phases) { p ->
            val frac = p.toDouble() / phases
            val row = FloatArray(taps)
            var sum = 0.0
            for (j in 0 until taps) {
                val x = (j - taps / 2) - frac
                val arg = 2.0 * fc * x
                val sinc = if (abs(arg) < 1e-6) 1.0 else sin(PI * arg) / (PI * arg)
                val window = 0.5 - 0.5 * cos(2.0 * PI * j / (taps - 1))
                val h = 2.0 * fc * sinc * window
                row[j] = h.toFloat()
                sum += h
            }
            for (j in 0 until taps) row[j] = (row[j] / sum).toFloat()
            row
        }
    }

    /** Runs the same streaming polyphase loop on a block of input samples. */
    private fun resample(input: FloatArray, rate: Int, table: Array<FloatArray>): FloatArray {
        val hist = FloatArray(64)
        var head = 0
        var samples = 0L
        var nextOut = 0.0
        val step = 16000.0 / rate
        val out = ArrayList<Float>()
        for (v in input) {
            hist[head and 63] = v
            head = (head + 1) and 63
            samples += 1
            while (nextOut < samples.toDouble()) {
                val m = floor(nextOut)
                val frac = nextOut - m
                val phase = ((frac * phases + 0.5).toInt()) and (phases - 1)
                val latest = (m.toLong() and 63).toInt()
                var acc = 0.0f
                for (j in 0 until taps) acc += table[phase][j] * hist[(latest - j) and 63]
                out += acc
                nextOut += step
            }
        }
        return out.toFloatArray()
    }

    private fun toneDb(freqHz: Double, rate: Int): Double {
        val n = 4096
        val input = FloatArray(n) { sin(2.0 * PI * freqHz * it / rate).toFloat() }
        val out = resample(input, rate, design(rate))
        // Skip the filter warm-up, then measure RMS against a full-scale sine.
        val tail = out.drop(200)
        var energy = 0.0
        for (v in tail) energy += v.toDouble() * v
        val rms = kotlin.math.sqrt(energy / tail.size)
        val fullScaleRms = 1.0 / kotlin.math.sqrt(2.0)
        return 20.0 * kotlin.math.log10((rms / fullScaleRms).coerceAtLeast(1e-12))
    }

    @Test
    fun `18 to 20 kHz aliases are suppressed below minus 60 dB`() {
        for (rate in intArrayOf(48000, 44100)) {
            for (freq in doubleArrayOf(18000.0, 19000.0, 20000.0)) {
                if (freq >= rate / 2.0) continue
                val db = toneDb(freq, rate)
                assertTrue("alias $freq Hz at $rate = $db dB", db < -60.0)
            }
        }
    }

    @Test
    fun `passband breath frequencies pass near unity gain`() {
        val db = toneDb(1000.0, 48000)
        assertEquals(0.0, db, 3.0)
    }
}
