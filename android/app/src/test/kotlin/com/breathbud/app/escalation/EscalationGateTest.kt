package com.breathbud.app.escalation

import okhttp3.RequestBody
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import okio.Buffer

class EscalationGateTest {
    @Test
    fun `ack during delivery invalidates the arm token`() {
        val gate = EscalationGate()
        val token = gate.token()
        assertTrue(gate.isCurrent(token))
        gate.cancel()
        assertFalse(gate.isCurrent(token))
        // A fresh escalation after the cancel gets a valid token again.
        assertTrue(gate.isCurrent(gate.token()))
    }

    @Test
    fun `telegram photo request is a sendPhoto multipart with png`() {
        val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 1, 2, 3)
        val req = telegramPhotoRequest(
            botToken = "123456:ABCDEF",
            chatId = "-100123",
            caption = "BreathBud: no breathing detected\nline two",
            png = png,
        )
        assertTrue(req.url.toString().endsWith("/bot123456:ABCDEF/sendPhoto"))
        val body: RequestBody? = req.body
        assertNotNull(body)
        assertTrue(body!!.contentType().toString().startsWith("multipart/form-data"))
        val buf = Buffer()
        body.writeTo(buf)
        val text = buf.readUtf8()
        assertTrue(text.contains("name=\"photo\""))
        assertTrue(text.contains("filename=\"breathbud-waveform.png\""))
        assertTrue(text.contains("Content-Type: image/png"))
        assertTrue(text.contains("name=\"chat_id\""))
        assertTrue(text.contains("-100123"))
        assertTrue(text.contains("name=\"caption\""))
    }
}
