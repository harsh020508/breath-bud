package com.breathbud.app.escalation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** PRD 9.2 cascade: caregiver 1, then caregiver 2 after 30 s (10 s in demo). */
class CascadePlannerTest {

    private fun packet(demo: Boolean = false) = AlertPacket(
        trigger = "APNEA 22 s (Tier 3)",
        bpm = 4f,
        sqi = 71,
        apneaS = 22f,
        addressText = "12 Nightingale Road",
        patientPhone = "+15551234567",
        demo = demo,
    )

    @Test
    fun `prod cascade waits thirty seconds and fires the secondary once`() {
        val planner = CascadePlanner(demo = false)
        assertEquals(listOf(CascadeAction.CONTACT_PRIMARY), planner.arm(1_000))
        assertTrue(planner.armed)
        assertTrue(planner.tick(30_999, offline = false).isEmpty())

        val due = planner.tick(31_000, offline = false)
        assertEquals(listOf(CascadeAction.CONTACT_SECONDARY), due)
        assertTrue(planner.tick(61_000, offline = false).isEmpty())
        assertTrue(planner.tick(90_000, offline = false).isEmpty())
    }

    @Test
    fun `demo cascade fires after ten seconds`() {
        val planner = CascadePlanner(demo = true)
        assertEquals(10_000L, planner.delayMs)
        planner.arm(0)
        assertTrue(planner.tick(9_999, offline = false).isEmpty())
        assertEquals(listOf(CascadeAction.CONTACT_SECONDARY), planner.tick(10_000, offline = false))
    }

    @Test
    fun `offline night mirrors the secondary with an SMS`() {
        val planner = CascadePlanner(demo = true)
        planner.arm(5_000)
        val due = planner.tick(15_000, offline = true)
        assertEquals(
            listOf(CascadeAction.CONTACT_SECONDARY, CascadeAction.SEND_SMS),
            due,
        )
        // Each action fires once per armed alert.
        assertTrue(planner.tick(25_000, offline = true).isEmpty())
    }

    @Test
    fun `an acknowledgement cancels the ladder`() {
        val planner = CascadePlanner(demo = false)
        planner.arm(0)
        assertTrue(planner.acknowledge())
        assertFalse(planner.armed)
        assertTrue(planner.tick(60_000, offline = true).isEmpty())
        assertFalse(planner.acknowledge())
    }

    @Test
    fun `a new tier re-arms a fresh cascade`() {
        val planner = CascadePlanner(demo = true)
        planner.arm(0)
        planner.acknowledge()
        val actions = planner.rearm(100_000)
        assertEquals(listOf(CascadeAction.CONTACT_PRIMARY), actions)
        assertTrue(planner.armed)
        assertEquals(listOf(CascadeAction.CONTACT_SECONDARY), planner.tick(110_000, offline = false))
    }

    @Test
    fun `ntfy title and message are folded to one line`() {
        val text = AlertText.body(packet())
        assertTrue(text.contains("\n"))
        val folded = singleLine(text)
        assertFalse(folded.contains('\n'))
        assertFalse(folded.contains('\r'))
        assertTrue(folded.contains(" · "))
        assertTrue(folded.length <= 4_000)

        val headers = ntfyPutHeaders(packet())
        headers.forEach { (name, value) ->
            assertFalse("$name leaked a newline", value.contains('\n') || value.contains('\r'))
        }
        assertEquals("image/png", headers["Content-Type"])
        assertTrue(headers["Priority"] == "5")
        assertTrue(headers["Message"]!!.contains("APNEA 22 s"))
    }

    @Test
    fun `singleLine strips control characters and caps length`() {
        val dirty = "a\u0000b\u0007c\r\nd\u2028e"
        assertEquals("abc · d · e", singleLine(dirty))
        assertEquals(4_000, singleLine("x".repeat(5_000)).length)
    }

    @Test
    fun `escalate payload keeps the Stage 5 field names and scalar-only body`() {
        val channel = CaregiverChannel(
            label = "Caregiver 1",
            phone = "+15551234567",
            ntfyTopic = "breathbud-abc",
            telegramBotToken = "123456:ABCdefGHIjklMNOpqrsTUVwxyz",
            telegramChatId = "-1001234567890",
        )
        val payload = escalatePayload(
            pairCode = "PAIRCODE0123456789abcdef",
            packet = packet(),
            channels = listOf(channel),
            waveformPngBase64 = "iVBORw0KGgo=",
        )
        val json = payload.toString()
        assertTrue(json.contains("\"pair_code\""))
        assertTrue(json.contains("\"trigger\""))
        assertTrue(json.contains("\"state\":\"TIERED_ESCALATION\""))
        assertTrue(json.contains("\"waveform_png_b64\""))
        assertTrue(json.contains("\"ntfy\""))
        assertTrue(json.contains("\"telegram\""))
        assertTrue(json.contains("\"demo\":false"))
        // No raw sample ever enters the payload.
        assertFalse(json.contains("pcm"))
        assertFalse(json.contains("audio_b64"))

        // Malformed phone/telegram must be omitted rather than causing Worker 400.
        val bad = escalatePayload(
            pairCode = "PAIRCODE0123456789abcdef",
            packet = packet().copy(patientPhone = "bad#phone"),
            channels = listOf(CaregiverChannel("C1", ntfyTopic = "good_topic", telegramBotToken = "bad", telegramChatId = "bad")),
            waveformPngBase64 = null,
        ).toString()
        assertFalse(bad.contains("patient_phone"))
        assertFalse(bad.contains("telegram"))
        assertTrue(bad.contains("good_topic"))
    }

    @Test
    fun `offline SMS is scalar and fits one multipart message`() {
        val sms = AlertText.sms(packet())
        assertTrue(sms.contains("APNEA 22 s"))
        assertTrue(sms.contains("BreathBud ALERT"))
        assertTrue(sms.length <= SmsSender.MAX_CHARS)
        assertFalse(sms.contains("wav"))
        assertFalse(sms.contains("pcm"))
    }

    @Test
    fun `vocal cancel triggers after 300ms above threshold and suppresses during TTS and siren`() {
        val detector = VocalCancelDetector()
        repeat(20) { detector.updateBaseline(0.001f) }
        assertTrue(detector.currentBaseline < 0.002f)

        // Short <300ms spike must not cancel.
        assertFalse(detector.observe(0.02f, nowMs = 1_000L, sirenPlaying = false))
        assertFalse(detector.observe(0.02f, nowMs = 1_200L, sirenPlaying = false))
        assertFalse(detector.observe(0.001f, nowMs = 1_250L, sirenPlaying = false))

        // TTS speaking + 250ms tail suppresses vocal auto-cancel.
        detector.setTtsSpeaking(true, nowMs = 2_000L)
        assertFalse(detector.observe(0.05f, nowMs = 2_100L, sirenPlaying = false))
        assertFalse(detector.observe(0.05f, nowMs = 2_500L, sirenPlaying = false))
        detector.setTtsSpeaking(false, nowMs = 2_600L)
        // Inside 250ms tail (2600..2849)
        assertFalse(detector.observe(0.05f, nowMs = 2_700L, sirenPlaying = false))
        assertFalse(detector.observe(0.05f, nowMs = 2_840L, sirenPlaying = false))

        // Siren active suppresses self-cancellation.
        assertFalse(detector.observe(0.08f, nowMs = 3_000L, sirenPlaying = true))
        assertFalse(detector.observe(0.08f, nowMs = 3_400L, sirenPlaying = true))

        // Quiet listening window after TTS tail: 300ms sustained speech cancels.
        assertFalse(detector.observe(0.02f, nowMs = 4_000L, sirenPlaying = false))
        assertFalse(detector.observe(0.02f, nowMs = 4_250L, sirenPlaying = false))
        assertTrue(detector.observe(0.02f, nowMs = 4_300L, sirenPlaying = false))
    }

    @Test
    fun `ntfyPutHeaders sanitizes patientPhone against CRLF header injection`() {
        val dirty = packet().copy(patientPhone = "+15551234567\r\nX-Injected: evil")
        val headers = ntfyPutHeaders(dirty)
        assertFalse(headers.containsKey("Actions"))
        headers.forEach { (k, v) ->
            assertFalse("$k contains newline", v.contains('\r') || v.contains('\n'))
        }
    }
}
