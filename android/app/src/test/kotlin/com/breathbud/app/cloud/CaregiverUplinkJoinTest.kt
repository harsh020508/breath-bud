package com.breathbud.app.cloud

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CaregiverUplinkJoinTest {
    @Test
    fun `only the join ref with status ok marks the channel live`() {
        val ok = """{"topic":"realtime:breathbud:ABCD23","event":"phx_reply","payload":{"status":"ok","response":{}},"ref":"1"}"""
        val heartbeat = """{"topic":"phoenix","event":"phx_reply","payload":{"status":"ok","response":{}},"ref":"2"}"""
        val err = """{"topic":"realtime:breathbud:ABCD23","event":"phx_reply","payload":{"status":"error","response":{}},"ref":"1"}"""
        assertTrue(CaregiverUplink.isJoinOk(ok, "1"))
        assertFalse(CaregiverUplink.isJoinOk(heartbeat, "1"))
        assertFalse(CaregiverUplink.isJoinOk(ok, "2"))
        assertTrue(CaregiverUplink.isJoinError(err, "1"))
        assertFalse(CaregiverUplink.isJoinOk(err, "1"))
        assertFalse(CaregiverUplink.isJoinOk("{}", "1"))
        assertFalse(CaregiverUplink.isJoinOk("not json", "1"))
    }
}
