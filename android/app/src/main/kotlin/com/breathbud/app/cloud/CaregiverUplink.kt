package com.breathbud.app.cloud

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * The patient side of the Stage 5 cloud contract (mirrors
 * `web/src/cloud/uplink.ts`).
 *
 * Everything is best effort. A phone with no signal keeps Tier 1 and Tier 2
 * locally; the REST calls simply fail until coverage returns. No audio, no
 * waveform samples and no microphone features ever reach this class: the only
 * payload is [WireTelemetry] plus a rendered PNG for the Worker path.
 */
class CaregiverUplink(
    private val scope: CoroutineScope,
    private val onStatus: (String) -> Unit = {},
    private val onRemoteAck: () -> Unit = {},
    private val clock: () -> Long = System::currentTimeMillis,
) {
    data class Options(
        val pairCode: String,
        val sessionId: String,
        val profile: PatientProfileWire,
        val addressText: String?,
        val patientPhone: String?,
        val demo: Boolean,
    )

    private val http: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .build()

    private var options: Options? = null
    private var socket: WebSocket? = null
    @Volatile private var joined = false
    private var ref = 0
    private var socketGeneration = 0
    private var socketAttempts = 0
    private var reconnectJob: Job? = null
    private var lastHeartbeatMs = 0L
    private var lastTelemetry: WireTelemetry? = null
    private var status: String = "CALIBRATING"
    private var activeAlertId: String? = null
    private var heartbeatJob: Job? = null
    private var ackJob: Job? = null
    private var stopped = true
    @Volatile private var sessionUpserted = false

    val live: Boolean get() = joined && socket != null

    fun start(options: Options) {
        this.options = options
        stopped = false
        reconnectJob?.cancel()
        reconnectJob = null
        socketAttempts = 0
        sessionUpserted = false
        status = "CALIBRATING"
        lastHeartbeatMs = 0L
        // A new night must not inherit last night's alert or last frame.
        activeAlertId = null
        lastTelemetry = null

        if (!CloudConfig.cloudConfigured) {
            onStatus("Local only: cloud relay not configured. Alarms still work.")
            return
        }

        scope.launch {
            val ok = upsertSession(options)
            if (ok) {
                lastHeartbeatMs = clock()
                onStatus("Cloud session published. Caregivers can pair.")
            } else {
                onStatus("Cloud session unavailable. Local alarms still work.")
            }
        }
        connectSocket(options.pairCode)
    }

    private suspend fun upsertSession(options: Options): Boolean {
        val row = SessionUpsert(
            pairCode = options.pairCode,
            sessionId = options.sessionId,
            status = status,
            profile = options.profile,
            addressText = options.addressText?.trim()?.take(240)?.ifBlank { null },
            patientPhone = SupabaseWireGuards.sanitizePhone(options.patientPhone),
            heartbeatIso = iso(clock()),
            latestTelemetry = lastTelemetry,
            activeAlertId = activeAlertId,
            alertAckedAt = null,
            alertAckedBy = null,
        )
        val ok = rest(
            path = "caregiver_sessions?on_conflict=pair_code",
            method = "POST",
            body = row.toJson().toString(),
            pairCode = options.pairCode,
            prefer = "resolution=merge-duplicates,return=minimal",
        )
        if (ok) sessionUpserted = true
        return ok
    }

    fun onTelemetry(telemetry: WireTelemetry) {
        val opts = options ?: return
        if (stopped) return
        lastTelemetry = telemetry
        if (joined) {
            socket?.send(BroadcastEnvelope.encode(opts.pairCode, telemetry, nextRef()))
        }
        val now = clock()
        if (now - lastHeartbeatMs >= HEARTBEAT_MS) {
            lastHeartbeatMs = now
            sendHeartbeat(telemetry)
        }
    }

    fun setStatus(state: String) {
        if (stopped || options == null || state == status) return
        status = state
        sendHeartbeat(lastTelemetry)
    }

    fun setActiveAlert(alertId: String?) {
        val opts = options ?: return
        // A late escalation coroutine can fire after finish()/stop(). Writing an
        // alert id then would resurrect a cleared row and keep ack polling alive.
        if (stopped) return
        activeAlertId = alertId
        stopAckPolling()
        if (!CloudConfig.cloudConfigured) return
        scope.launch {
            rest(
                path = "caregiver_sessions?pair_code=eq.${encode(opts.pairCode)}",
                method = "PATCH",
                body = SessionPatch.alert(alertId, iso(clock()), alsoClearAck = true).toString(),
                pairCode = opts.pairCode,
                prefer = "return=minimal",
            )
            if (alertId != null && activeAlertId == alertId && !stopped) {
                startAckPolling()
            }
        }
    }

    fun submitCalibration(row: CalibrationRow) {
        scope.launch {
            val ok = rest("device_calibrations", "POST", row.toJson().toString(), null, "return=minimal")
            onStatus(if (ok) "Anonymous calibration statistics shared." else "Calibration statistics not shared.")
        }
    }

    /** Persist the night's scalars, then mark the session OFFLINE. */
    fun finish(summary: OvernightSummary, shareToken: String) {
        val opts = options ?: return
        stopped = true
        activeAlertId = null
        closeSocket()
        stopAckPolling()
        scope.launch {
            if (opts.sessionId.isBlank() || summary.startedAtMs <= 0L) {
                markOffline(opts.pairCode)
                return@launch
            }
            val row = SummaryRow(
                sessionId = opts.sessionId,
                pairCode = opts.pairCode,
                shareToken = shareToken,
                startIso = iso(summary.startedAtMs),
                endIso = iso(if (summary.endedAtMs > 0) summary.endedAtMs else clock()),
                minBpm = summary.bpmMin,
                avgBpm = summary.bpmAvg,
                maxBpm = summary.bpmMax,
                apneaCount = summary.apneaCount,
                osaCount = summary.osaCount,
                coughCount = summary.coughCount,
                wheezeCount = summary.wheezeCount,
                bedExits = summary.bedExits,
                avgSqi = summary.avgSqi,
            )
            val ok = rest(
                path = "overnight_summaries?on_conflict=session_id",
                method = "POST",
                body = row.toJson().toString(),
                pairCode = opts.pairCode,
                prefer = "resolution=merge-duplicates,return=minimal",
            )
            onStatus(
                if (ok) "Overnight summary saved." else "Overnight summary kept on this device only.",
            )
            markOffline(opts.pairCode)
        }
    }

    fun stop() {
        val opts = options
        stopped = true
        activeAlertId = null
        closeSocket()
        stopAckPolling()
        if (opts != null) scope.launch { markOffline(opts.pairCode) }
    }

    // ------------------------------------------------------------------ REST

    private suspend fun markOffline(pairCode: String) = runCatching {
        rest(
            path = "caregiver_sessions?pair_code=eq.${encode(pairCode)}",
            method = "PATCH",
            body = SessionPatch.offline(iso(clock())).toString(),
            pairCode = pairCode,
            prefer = "return=minimal",
        )
    }.getOrDefault(false)

    private fun sendHeartbeat(telemetry: WireTelemetry?) {
        val opts = options ?: return
        val body = SessionPatch.heartbeat(
            status = status,
            heartbeatIso = iso(clock()),
            telemetry = telemetry,
            activeAlertId = activeAlertId,
        )
        scope.launch {
            if (!sessionUpserted && upsertSession(opts)) return@launch
            rest(
                path = "caregiver_sessions?pair_code=eq.${encode(opts.pairCode)}",
                method = "PATCH",
                body = body.toString(),
                pairCode = opts.pairCode,
                prefer = "return=minimal",
            )
        }
    }

    /** Suspending on an IO dispatcher at the caller; OkHttp already does its own IO. */
    private suspend fun rest(
        path: String,
        method: String,
        body: String?,
        pairCode: String?,
        prefer: String?,
    ): Boolean = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
        if (!CloudConfig.cloudConfigured) return@withContext false
        val json = "application/json; charset=utf-8".toMediaType()
        val builder = Request.Builder()
            .url("${CloudConfig.supabaseUrl}/rest/v1/$path")
            .header("apikey", CloudConfig.supabaseAnonKey)
            .header("Authorization", "Bearer ${CloudConfig.supabaseAnonKey}")
            .header("Content-Type", "application/json")
        if (pairCode != null) builder.header("x-pair-code", pairCode)
        if (prefer != null) builder.header("Prefer", prefer)
        when (method) {
            "POST" -> builder.post((body ?: "{}").toRequestBody(json))
            "PATCH" -> builder.patch((body ?: "{}").toRequestBody(json))
            else -> builder.get()
        }
        runCatching {
            http.newCall(builder.build()).execute().use { response: Response ->
                response.isSuccessful || response.code == 204
            }
        }.getOrDefault(false)
    }

    /** Reads `alert_acked_at` and the id it belongs to; used to cancel remotely. */
    private suspend fun fetchAck(pairCode: String): RemoteAck? {
        return kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            if (!CloudConfig.cloudConfigured) return@withContext null
            val request = Request.Builder()
                .url(
                    "${CloudConfig.supabaseUrl}/rest/v1/caregiver_sessions" +
                        "?pair_code=eq.${encode(pairCode)}&select=alert_acked_at,active_alert_id",
                )
                .header("apikey", CloudConfig.supabaseAnonKey)
                .header("Authorization", "Bearer ${CloudConfig.supabaseAnonKey}")
                .header("x-pair-code", pairCode)
                .get()
                .build()
            runCatching {
                http.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) return@withContext null
                    val body = response.body?.string().orEmpty()
                    if (body.isBlank()) return@withContext null
                    parseAck(body)
                }
            }.getOrNull()
        }
    }

    private fun startAckPolling() {
        stopAckPolling()
        val opts = options ?: return
        // Without a configured Supabase URL every poll is a guaranteed no-op.
        if (!CloudConfig.cloudConfigured || stopped || activeAlertId == null) return
        ackJob = scope.launch {
            while (isActive && !stopped) {
                delay(ACK_POLL_MS)
                val expected = activeAlertId ?: break
                val acked = fetchAck(opts.pairCode) ?: continue
                if (acked.ackedAt == null) continue
                // The row can still carry last night's ack timestamp while the
                // fresh active id is ours. Only an ack for *this* alert counts.
                if (acked.activeAlertId != null && acked.activeAlertId != expected) continue
                activeAlertId = null
                onRemoteAck()
                break
            }
        }
    }

    private fun stopAckPolling() {
        ackJob?.cancel()
        ackJob = null
    }

    // ------------------------------------------------------------- realtime

    private fun connectSocket(pairCode: String) {
        if (!CloudConfig.cloudConfigured || stopped) return
        onStatus("Connecting caregiver channel.")
        val generation = ++socketGeneration
        var joinRef: String? = null
        val request = Request.Builder().url(CloudConfig.realtimeUrl()).build()
        socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (generation != socketGeneration) return
                val r = nextRef()
                joinRef = r
                webSocket.send(BroadcastEnvelope.join(pairCode, r))
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (generation != socketGeneration) return
                val expected = joinRef
                if (!joined && expected != null) {
                    if (isJoinOk(text, expected)) {
                        joined = true
                        socketAttempts = 0
                        onStatus("Live caregiver channel connected.")
                        return
                    }
                    if (isJoinError(text, expected)) {
                        joined = false
                        scheduleSocketReconnect(pairCode)
                        return
                    }
                }
                if (text == "{}") {
                    // Server-side phx_close: drop the dead channel and rejoin.
                    joined = false
                    scheduleSocketReconnect(pairCode)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (generation != socketGeneration) return
                joined = false
                if (!stopped) {
                    onStatus("Caregiver channel closed. Reconnecting.")
                    scheduleSocketReconnect(pairCode)
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (generation != socketGeneration) return
                joined = false
                if (!stopped) {
                    onStatus("Caregiver channel offline. Local alarms still work.")
                    scheduleSocketReconnect(pairCode)
                }
            }
        })
        heartbeatJob?.cancel()
        heartbeatJob = scope.launch {
            while (isActive && !stopped && generation == socketGeneration) {
                delay(SOCKET_HEARTBEAT_MS)
                socket?.send(BroadcastEnvelope.heartbeat(nextRef()))
            }
        }
    }

    /** Reconnect with capped 1-30 s backoff until stopped or joined again. */
    private fun scheduleSocketReconnect(pairCode: String) {
        if (stopped || !CloudConfig.cloudConfigured) return
        if (reconnectJob?.isActive == true) return
        val shift = minOf(socketAttempts, 5)
        socketAttempts += 1
        val delayMs = minOf(30_000L, 1_000L shl shift)
        onStatus("Caregiver channel reconnecting in ${delayMs / 1000}s.")
        reconnectJob = scope.launch {
            delay(delayMs)
            reconnectJob = null
            if (stopped || joined) return@launch
            val opts = options ?: return@launch
            runCatching { socket?.close(1000, "reconnect") }
            socket = null
            connectSocket(opts.pairCode)
        }
    }

    private fun closeSocket() {
        reconnectJob?.cancel()
        reconnectJob = null
        socketGeneration += 1
        heartbeatJob?.cancel()
        heartbeatJob = null
        runCatching { socket?.close(1000, "monitor stopped") }
        socket = null
        joined = false
    }

    private fun nextRef(): String = (++ref).toString()

    companion object {
        const val HEARTBEAT_MS = 10_000L
        const val ACK_POLL_MS = 3_000L
        const val SOCKET_HEARTBEAT_MS = 25_000L

        private fun encode(value: String): String =
            java.net.URLEncoder.encode(value, "UTF-8")

        fun iso(epochMs: Long): String {
            val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
            fmt.timeZone = TimeZone.getTimeZone("UTC")
            return fmt.format(Date(epochMs))
        }

        data class RemoteAck(val activeAlertId: String?, val ackedAt: String?)

        /**
         * Structured JSON parser for PostgREST `caregiver_sessions` ack responses.
         * Returns both fields so a stale `alert_acked_at` from a previous night can
         * be rejected when the row's `active_alert_id` does not match ours.
         */
        fun parseAck(body: String): RemoteAck? {
            if (body.isBlank()) return null
            return runCatching {
                val arr = BreathJson.parse.parseToJsonElement(body) as? kotlinx.serialization.json.JsonArray
                    ?: return null
                val row = arr.firstOrNull() as? JsonObject ?: return null
                val acked = (row["alert_acked_at"] as? kotlinx.serialization.json.JsonPrimitive)
                    ?.takeIf { it.isString }
                    ?.content
                    ?.takeIf { it.isNotBlank() }
                val active = (row["active_alert_id"] as? kotlinx.serialization.json.JsonPrimitive)
                    ?.takeIf { it.isString }
                    ?.content
                    ?.takeIf { it.isNotBlank() }
                RemoteAck(activeAlertId = active, ackedAt = acked)
            }.getOrNull()
        }

        fun parseAlertAckedAt(body: String): String? = parseAck(body)?.ackedAt

        private fun joinReplyStatus(text: String, joinRef: String): String? {
            return runCatching {
                val obj = BreathJson.parse.parseToJsonElement(text) as? JsonObject ?: return null
                val ref = (obj["ref"] as? kotlinx.serialization.json.JsonPrimitive)?.content
                if (ref != joinRef) return null
                val payload = obj["payload"] as? JsonObject ?: return null
                (payload["status"] as? kotlinx.serialization.json.JsonPrimitive)?.content
            }.getOrNull()
        }

        /** True only for the phx_reply that matches the join ref with status ok. */
        fun isJoinOk(text: String, joinRef: String): Boolean = joinReplyStatus(text, joinRef) == "ok"

        /** True only for the phx_reply that matches the join ref with status error. */
        fun isJoinError(text: String, joinRef: String): Boolean = joinReplyStatus(text, joinRef) == "error"
    }
}
