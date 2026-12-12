package com.breathbud.app.cloud

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Wire compatibility with locked Stage 5 contracts:
 *  - passive fields are omitted unless present,
 *  - Realtime envelope is `{topic, event:"broadcast", payload:{type,event,payload}, ref}`,
 *  - a new alert clears stale acknowledgement fields,
 *  - `overnight_summaries` upserts on the unique `session_id`, and `share_token`
 *    is deliberately not unique,
 *  - `caregiver_sessions` carries the pair code outside the body (`x-pair-code` is
 *    added by [CaregiverUplink]).
 */
class WireCompatTest {

    private fun telemetry(cough: Boolean? = null, wheeze: Float? = null, gasp: Boolean? = null) =
        WireTelemetry(
            tsMs = 1_770_000_000_000,
            state = "MONITORING",
            fault = "NONE",
            bpm = 14.2f,
            sqi = 82,
            apneaS = 0f,
            lockedRangeCm = 72.5f,
            bodyPresent = true,
            displacementMm = 3.4f,
            paradoxCorr = 0.71f,
            hilbert = 0.12f,
            coughEvent = cough,
            wheezeProb = wheeze,
            gaspEvent = gasp,
        )

    @Test
    fun `passive fields are omitted when the runner has no value`() {
        val json = telemetry().toJson().toString()
        assertFalse(json.contains("coughEvent"))
        assertFalse(json.contains("wheezeProb"))
        assertFalse(json.contains("gaspEvent"))
        assertTrue(json.contains("\"state\":\"MONITORING\""))
        assertTrue(json.contains("\"paradoxCorr\""))
        assertTrue(json.contains("\"hilbert\""))
    }

    @Test
    fun `passive fields appear only when present`() {
        val json = telemetry(cough = false, wheeze = 0.42f, gasp = true).toJson().toString()
        assertTrue(json.contains("\"coughEvent\":false"))
        assertTrue(json.contains("\"wheezeProb\":0.42"))
        assertTrue(json.contains("\"gaspEvent\":true"))
    }

    @Test
    fun `broadcast envelope matches the web realtime shape`() {
        val text = BroadcastEnvelope.encode(
            pairCode = "PAIRCODE0123456789abcdef",
            telemetry = telemetry(cough = true),
            ref = "7",
        )
        val root = BreathJson.parse.parseToJsonElement(text).toString()
        assertTrue(root.contains("\"topic\":\"realtime:breathbud:PAIRCODE0123456789abcdef\""))
        assertTrue(root.contains("\"event\":\"broadcast\""))
        assertTrue(root.contains("\"payload\":{"))
        assertTrue(root.contains("\"type\":\"broadcast\""))
        assertTrue(root.contains("\"event\":\"telemetry\""))
        assertTrue(root.contains("\"ref\":\"7\""))
    }

    @Test
    fun `join and heartbeat use the phoenix topic`() {
        val join = BroadcastEnvelope.join("CODE0123456789abcdefghij", "1")
        assertTrue(join.contains("\"event\":\"phx_join\""))
        assertTrue(join.contains("\"topic\":\"realtime:breathbud:CODE0123456789abcdefghij\""))
        assertTrue(join.contains("\"broadcast\":{\"self\":false}"))

        val heartbeat = BroadcastEnvelope.heartbeat("2")
        assertTrue(heartbeat.contains("\"topic\":\"phoenix\""))
        assertTrue(heartbeat.contains("\"event\":\"heartbeat\""))
    }

    @Test
    fun `a new alert clears stale acknowledgement fields`() {
        val json = SessionPatch.alert("alert-1", "2026-12-11T22:00:00.000Z", alsoClearAck = true)
            .toString()
        assertTrue(json.contains("\"active_alert_id\":\"alert-1\""))
        assertTrue(json.contains("\"alert_acked_at\":null"))
        assertTrue(json.contains("\"alert_acked_by\":null"))

        val cancel = SessionPatch.alert(null, "2026-12-11T22:01:00.000Z", alsoClearAck = true)
            .toString()
        assertTrue(cancel.contains("\"active_alert_id\":null"))
        assertFalse(cancel.contains("alert_acked_at"))
    }

    @Test
    fun `new night row clears alerts and carries the profile`() {
        val row = SessionUpsert(
            pairCode = "CODE0123456789abcdefghij",
            sessionId = "11111111-2222-3333-4444-555555555555",
            status = "CALIBRATING",
            profile = PatientProfileWire(age = 0, cpap = true, demo = false, label = "BreathBud Android"),
            addressText = "12 Nightingale Road",
            patientPhone = "+15551234567",
            heartbeatIso = "2026-12-11T22:00:00.000Z",
            latestTelemetry = telemetry(),
        )
        val json = row.toJson().toString()
        assertTrue(json.contains("\"pair_code\""))
        assertTrue(json.contains("\"session_id\""))
        assertTrue(json.contains("\"status\":\"CALIBRATING\""))
        assertTrue(json.contains("\"patient_profile\""))
        assertTrue(json.contains("\"active_alert_id\":null"))
        assertTrue(json.contains("\"alert_acked_at\":null"))
    }

    @Test
    fun `summary row keys on session id while the share token may repeat`() {
        val row = SummaryRow(
            sessionId = "11111111-2222-3333-4444-555555555555",
            pairCode = "CODE0123456789abcdefghij",
            shareToken = "SHARETOKEN0123456789abcdefghijkl",
            startIso = "2026-12-11T22:00:00.000Z",
            endIso = "2026-12-12T06:00:00.000Z",
            minBpm = 9f,
            avgBpm = 14f,
            maxBpm = 19f,
            apneaCount = 2,
            osaCount = 1,
            coughCount = 3,
            wheezeCount = 0,
            bedExits = 1,
            avgSqi = 78f,
        )
        val json = row.toJson().toString()
        assertTrue(json.contains("\"session_id\""))
        assertTrue(json.contains("\"share_token\""))
        assertTrue(json.contains("\"bed_exits\":1"))
        assertFalse(json.contains("\"id\":"))

        val sameToken = row.copy(sessionId = "different-session")
        assertEquals(row.shareToken, sameToken.shareToken)
    }

    @Test
    fun `calibration row is anonymous`() {
        val row = CalibrationRow(
            deviceModel = "Pixel 8",
            userAgentHash = "a1b2c3d4",
            sampleRate = 48_000,
            optimalMode = "lucky_chirp",
            peakLowKhz = 18.5f,
            peakHighKhz = 20.5f,
            snrDb = 22.4f,
        )
        val json = row.toJson().toString()
        assertTrue(json.contains("\"client_type\":\"android_oboe\""))
        assertTrue(json.contains("\"os\":\"android\""))
        assertFalse(json.contains("pair"))
        assertFalse(json.contains("session"))
    }

    @Test
    fun `iso timestamps are UTC with milliseconds`() {
        assertEquals("1970-01-01T00:00:00.000Z", CaregiverUplink.iso(0L))
        assertEquals("2026-12-11T22:00:00.000Z", CaregiverUplink.iso(1_797_026_400_000L))
    }

    @Test
    fun `alert uuid and sha256 user agent hash satisfy postgres constraints`() {
        // Fix A.3: active_alert_id column is Postgres `uuid`
        assertTrue(SupabaseWireGuards.isValidUuid(java.util.UUID.randomUUID().toString()))
        assertFalse(SupabaseWireGuards.isValidUuid("alert-1234567"))

        // Fix A.4: user_agent_hash ~ '^[0-9a-f]{64}$'
        val hash = SupabaseWireGuards.sha256Hex("Pixel 8|Google")
        assertTrue(SupabaseWireGuards.isValidSha256Hex(hash))
        assertFalse(SupabaseWireGuards.isValidSha256Hex("a1b2c3d4"))
    }

    @Test
    fun `patient phone sanitization and structured ack parsing match postgres rules`() {
        assertEquals("+1 (555) 234-5678", SupabaseWireGuards.sanitizePhone("  +1 (555) 234-5678  "))
        assertEquals(null, SupabaseWireGuards.sanitizePhone("call-mom"))
        assertEquals(null, SupabaseWireGuards.sanitizePhone(""))

        assertEquals(null, CaregiverUplink.parseAlertAckedAt("""[{"alert_acked_at":null,"active_alert_id":null}]"""))
        assertEquals(
            "2026-12-11T22:05:00.000Z",
            CaregiverUplink.parseAlertAckedAt("""[{"alert_acked_at":"2026-12-11T22:05:00.000Z","active_alert_id":"11111111-2222-3333-4444-555555555555"}]"""),
        )
        assertEquals(null, CaregiverUplink.parseAlertAckedAt("not json"))
    }

    @Test
    fun `ack parser keeps the active alert id so a stale ack cannot cancel a new alert`() {
        val stale = CaregiverUplink.parseAck(
            """[{"alert_acked_at":"2026-12-10T22:05:00.000Z","active_alert_id":"11111111-2222-3333-4444-555555555555"}]""",
        )
        assertEquals("11111111-2222-3333-4444-555555555555", stale?.activeAlertId)
        assertEquals("2026-12-10T22:05:00.000Z", stale?.ackedAt)

        val cleared = CaregiverUplink.parseAck("""[{"alert_acked_at":null,"active_alert_id":null}]""")
        assertEquals(null, cleared?.activeAlertId)
        assertEquals(null, cleared?.ackedAt)

        assertEquals(null, CaregiverUplink.parseAck(""))
    }
}
