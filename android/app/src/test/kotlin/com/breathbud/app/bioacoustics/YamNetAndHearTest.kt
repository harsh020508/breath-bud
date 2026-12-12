package com.breathbud.app.bioacoustics

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for Fixes A.1 (YAMNet rank-1/rank-2 tensor shape adapter)
 * and A.2 (HeAR Stage 4 128,000-byte LE float32 + 2.5 s timeout + breaker).
 */
class YamNetAndHearTest {

    @Test
    fun `yamnet tensor spec adapts rank-1 input 15600 and rank-2 output 1x521`() {
        // Verify bundled yamnet.tflite flatbuffer header & dimensions when running from repo.
        val candidates = listOf(
            java.io.File("../web/public/models/yamnet.tflite"),
            java.io.File("src/main/assets/yamnet.tflite"),
        )
        val modelFile = candidates.firstOrNull { it.exists() }
        assertNotNull("yamnet.tflite asset should exist for verification", modelFile)
        val raw = modelFile!!.readBytes()
        assertEquals("TFL3", String(raw, 4, 4, Charsets.US_ASCII))

        val spec = YamNetTensorSpec.fromShapes(intArrayOf(15_600), intArrayOf(1, 521))
        assertEquals(1, spec.inputRank)
        assertEquals(15_600, spec.requiredSamples)
        assertEquals(2, spec.outputRank)
        assertEquals(1, spec.outputFrames)
        assertEquals(521, spec.classCount)

        val input = spec.allocateInput()
        assertTrue("rank-1 input must be FloatArray", input is FloatArray)
        assertEquals(15_600, (input as FloatArray).size)

        val output = spec.allocateOutput()
        assertTrue("rank-2 output must be Array<FloatArray>", output is Array<*>)
        val rows = output as Array<*>
        assertEquals(1, rows.size)
        assertEquals(521, (rows[0] as FloatArray).size)
    }

    @Test
    fun `yamnet tensor spec also supports rank-2 input and multi-frame max reduction`() {
        val spec = YamNetTensorSpec.fromShapes(intArrayOf(1, 15_600), intArrayOf(2, 521))
        val input = spec.allocateInput()
        assertTrue(input is Array<*>)
        assertEquals(15_600, spec.inputSlice(input).size)

        val out = spec.allocateOutput() as Array<*>
        (out[0] as FloatArray)[37] = 0.25f
        (out[1] as FloatArray)[37] = 0.84f
        (out[0] as FloatArray)[42] = 0.61f

        val scratch = FloatArray(521)
        val reduced = spec.extractProbabilities(out, scratch)
        assertEquals(0.84f, reduced[37], 1e-6f)
        assertEquals(0.61f, reduced[42], 1e-6f)
    }

    @Test
    fun `yamnet tail copy clamps a length beyond the clip instead of overrunning`() {
        val clip = FloatArray(4) { (it + 1).toFloat() }
        val dst = FloatArray(8)
        // length > clip.size used to compute srcStart = length - n and throw AIOOBE.
        val copied = copyTail(clip, 10, dst)
        assertEquals(4, copied)
        assertEquals(listOf(0f, 0f, 0f, 0f, 1f, 2f, 3f, 4f), dst.toList())

        // A request shorter than the clip keeps the most recent samples.
        val tail = FloatArray(4)
        assertEquals(2, copyTail(clip, 2, tail))
        assertEquals(listOf(0f, 0f, 3f, 4f), tail.toList())

        // A destination smaller than the request keeps the newest samples that fit.
        val small = FloatArray(2)
        assertEquals(2, copyTail(clip, 3, small))
        assertEquals(listOf(3f, 4f), small.toList())
        assertEquals(0, copyTail(clip, 0, tail))
        assertEquals(0, copyTail(FloatArray(0), 5, tail))
    }

    @Test
    fun `hear client encodes exact 128000-byte little-endian float32 payload`() {
        assertEquals(2_500, HearClient.TIMEOUT_MS)
        assertEquals(15_000L, HearClient.COOLDOWN_MS)
        assertEquals(60_000L, HearClient.BREAKER_MS)
        assertEquals("application/octet-stream", HearClient.CONTENT_TYPE)
        assertEquals("https://hear.example/verify-audio", HearClient.resolveEndpoint("https://hear.example"))
        assertEquals("https://hear.example/verify-audio", HearClient.resolveEndpoint("https://hear.example/verify-audio"))

        val clip = FloatArray(10) { idx ->
            when (idx) {
                0 -> Float.NaN
                1 -> 99.0f
                else -> idx * 0.05f
            }
        }
        val bytes = HearClient.encodeFloat32Le(clip, clip.size)
        assertEquals(128_000, bytes.size)

        val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        // First 31,990 floats are zero-padded; last 10 match clip.
        for (i in 0 until 32_000 - 10) {
            assertEquals(0f, buf.getFloat(), 0f)
        }
        assertEquals(0f, buf.getFloat(), 0f) // NaN -> 0
        assertEquals(16f, buf.getFloat(), 0f) // clamped to 16
        assertEquals(0.10f, buf.getFloat(), 1e-6f)
    }

    @Test
    fun `hear client verifies payload, zeroes buffer, and enforces cooldown and breaker`() = runTest {
        var now = 100_000L
        var capturedPayload: ByteArray? = null
        var capturedUrl = ""
        var nextStatus = 200
        var nextBody = """{"wheeze_prob":0.87,"cough_prob":0.12,"abnormal_resp_prob":0.9}"""

        val client = HearClient(
            configProvider = { HearClient.HearConfig("https://hear.example", consented = true) },
            clock = { now },
            postBytes = { url, payload ->
                capturedUrl = url
                capturedPayload = payload
                assertEquals(128_000, payload.size)
                HearClient.HttpResult(nextStatus, nextBody)
            },
        )

        val clip = FloatArray(32_000) { 0.25f }
        val prob = client.verify(clip, clip.size)
        assertNotNull(prob)
        assertEquals(0.87f, prob!!, 1e-5f)
        assertEquals("https://hear.example/verify-audio", capturedUrl)
        assertEquals("verified", client.lastState)
        // Buffer must be zeroed in finally after the request returns.
        assertTrue(capturedPayload!!.all { it == 0.toByte() })

        // Cooldown (15 s) blocks immediate second attempt.
        assertFalse(client.canRequest(now + 10_000L))
        assertNull(client.verify(clip, clip.size))

        // After cooldown, 2 consecutive failures open the 60 s circuit breaker.
        nextStatus = 503
        nextBody = "{}"
        now += 15_000L
        assertNull(client.verify(clip, clip.size))
        assertFalse(client.circuitOpen(now))

        now += 15_000L
        assertNull(client.verify(clip, clip.size))
        assertTrue(client.circuitOpen(now + 30_000L))
        assertFalse(client.canRequest(now + 30_000L))
        assertFalse(client.circuitOpen(now + 60_000L))
    }
}
