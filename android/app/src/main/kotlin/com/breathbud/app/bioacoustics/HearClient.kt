package com.breathbud.app.bioacoustics

import android.util.Log
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Optional HeAR wheeze verification (PRD 6.3, Stage 4 `hear-service/app.py` &
 * `web/src/bioacoustics/hearClient.ts`).
 *
 * Wire contract:
 *   POST /verify-audio
 *   Content-Type: application/octet-stream
 *   x-sample-rate: 16000
 *   x-samples: 32000
 *   body: exact 128,000-byte little-endian float32 (32,000 samples @ 16 kHz)
 *
 * Circuit breaker: 2.5 s timeout, 15 s anomaly cooldown, opens for 60 s after
 * 2 consecutive failures. Payload bytes are zeroed in a `finally` block.
 */
class HearClient(
    private val configProvider: () -> HearConfig?,
    private val clock: () -> Long = System::currentTimeMillis,
    private val postBytes: ((url: String, payload: ByteArray) -> HttpResult)? = null,
) {
    constructor(configProvider: () -> HearConfig?) : this(configProvider, System::currentTimeMillis, null)

    data class HearConfig(val endpoint: String, val consented: Boolean, val token: String = "")

    data class HttpResult(val statusCode: Int, val body: String)

    private val inFlight = AtomicBoolean(false)
    private var lastAttemptMs = Long.MIN_VALUE / 2
    private var failures = 0
    private var openUntilMs = 0L

    @Volatile
    var lastState: String = "off"
        private set

    @Volatile
    var lastError: String = ""
        private set

    fun circuitOpen(nowMs: Long = clock()): Boolean = nowMs < openUntilMs

    fun canRequest(nowMs: Long = clock()): Boolean {
        val config = configProvider() ?: return false
        if (!config.consented || config.endpoint.isBlank()) return false
        if (circuitOpen(nowMs)) return false
        return nowMs - lastAttemptMs >= COOLDOWN_MS
    }

    /** Returns the verified wheeze probability, or null when unavailable/blocked. */
    suspend fun verify(clip: FloatArray, length: Int = SAMPLES): Float? {
        val config = configProvider()
        if (config == null || !config.consented || config.endpoint.isBlank()) {
            lastState = "off"
            return null
        }
        val now = clock()
        if (!canRequest(now)) return null
        if (!inFlight.compareAndSet(false, true)) return null

        lastAttemptMs = now
        lastState = "verifying"
        val payload = encodeFloat32Le(clip, length)
        val targetUrl = resolveEndpoint(config.endpoint)

        return try {
            val result = withContext(Dispatchers.IO) {
                if (postBytes != null) {
                    postBytes.invoke(targetUrl, payload)
                } else {
                    httpPost(targetUrl, payload, config.token)
                }
            }
            if (result.statusCode !in 200..299) {
                recordFailure(now, "HTTP ${result.statusCode}")
                return null
            }
            val parsed = parseWheezeProb(result.body)
            if (parsed == null) {
                recordFailure(now, "invalid HeAR JSON")
                return null
            }
            failures = 0
            lastError = ""
            lastState = "verified"
            parsed
        } catch (t: Throwable) {
            recordFailure(now, t.message ?: t::class.java.simpleName)
            Log.w(TAG, "HeAR verification failed: $lastError")
            null
        } finally {
            payload.fill(0)
            inFlight.set(false)
        }
    }

    fun reset() {
        lastAttemptMs = Long.MIN_VALUE / 2
        failures = 0
        openUntilMs = 0L
        lastError = ""
        val cfg = configProvider()
        lastState = if (cfg != null && cfg.consented && cfg.endpoint.isNotBlank()) "idle" else "off"
    }

    private fun recordFailure(nowMs: Long, message: String) {
        failures += 1
        lastError = message
        lastState = "error"
        if (failures >= MAX_FAILURES) {
            openUntilMs = nowMs + BREAKER_MS
            failures = 0
        }
    }

    private fun httpPost(targetUrl: String, payload: ByteArray, token: String): HttpResult {
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(targetUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = TIMEOUT_MS
                readTimeout = TIMEOUT_MS
                useCaches = false
                doOutput = true
                setRequestProperty("Content-Type", CONTENT_TYPE)
                setRequestProperty("x-sample-rate", SAMPLE_RATE.toString())
                setRequestProperty("x-samples", SAMPLES.toString())
                setRequestProperty("x-breathbud-stage", "6")
                if (token.isNotBlank()) setRequestProperty("X-Hear-Token", token.trim())
                setFixedLengthStreamingMode(payload.size)
            }
            connection.outputStream.use { it.write(payload) }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val body = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            HttpResult(code, body)
        } finally {
            connection?.disconnect()
        }
    }

    companion object {
        private const val TAG = "BreathBudHeAR"
        const val SAMPLE_RATE = 16_000
        const val SAMPLES = 32_000
        const val PAYLOAD_BYTES = SAMPLES * 4 // 128,000 bytes
        const val TIMEOUT_MS = 2_500
        const val COOLDOWN_MS = 15_000L
        const val BREAKER_MS = 60_000L
        const val MAX_FAILURES = 2
        const val CONTENT_TYPE = "application/octet-stream"

        fun resolveEndpoint(endpoint: String): String {
            val trimmed = endpoint.trim()
            if (trimmed.isEmpty()) return ""
            return runCatching {
                val uri = URI(trimmed)
                if (uri.path.isNullOrBlank() || uri.path == "/") {
                    trimmed.trimEnd('/') + "/verify-audio"
                } else {
                    trimmed
                }
            }.getOrDefault(trimmed)
        }

        /**
         * Encode exactly 32,000 samples (128,000 bytes) as little-endian float32.
         * Shorter inputs are front-zero-padded (oldest-first); longer inputs take
         * the trailing 32,000 samples. Non-finite samples become 0.
         */
        fun encodeFloat32Le(samples: FloatArray, length: Int = samples.size): ByteArray {
            val buf = ByteBuffer.allocate(PAYLOAD_BYTES).order(ByteOrder.LITTLE_ENDIAN)
            val valid = length.coerceIn(0, samples.size)
            val take = minOf(valid, SAMPLES)
            val pad = SAMPLES - take
            for (i in 0 until pad) {
                buf.putFloat(0f)
            }
            val start = valid - take
            for (i in 0 until take) {
                val v = samples[start + i]
                val safe = if (v.isFinite()) v.coerceIn(-16f, 16f) else 0f
                buf.putFloat(safe)
            }
            return buf.array()
        }

        fun parseWheezeProb(body: String): Float? {
            val match = Regex("\"wheeze_prob\"\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)").find(body) ?: return null
            return match.groupValues[1].toFloatOrNull()?.coerceIn(0f, 1f)
        }
    }
}
