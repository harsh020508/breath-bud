@file:OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)

package com.breathbud.app.cloud

import com.breathbud.app.BuildConfig
import java.security.MessageDigest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Compile-time endpoints. A blank Supabase URL/key means the app is a local
 * sentinel exactly like Stage 5 when `VITE_SUPABASE_*` is unset: Tier 1/2 run
 * locally and the direct ntfy fallback is still available.
 */
object CloudConfig {
    val supabaseUrl: String = BuildConfig.SUPABASE_URL.trimEnd('/')
    val supabaseAnonKey: String = BuildConfig.SUPABASE_ANON_KEY.trim()
    val workerUrl: String = BuildConfig.WORKER_URL.trimEnd('/')
    val ntfyServer: String = BuildConfig.NTFY_SERVER.trimEnd('/').ifBlank { "https://ntfy.sh" }

    val cloudConfigured: Boolean get() = supabaseUrl.isNotBlank() && supabaseAnonKey.isNotBlank()
    val relayConfigured: Boolean get() = workerUrl.isNotBlank()

    /** `https://x.supabase.co` -> `wss://x.supabase.co/realtime/v1/websocket?...` */
    fun realtimeUrl(): String {
        val base = supabaseUrl.replaceFirst("http", "ws").trimEnd('/')
        return "$base/realtime/v1/websocket?apikey=${java.net.URLEncoder.encode(supabaseAnonKey, "UTF-8")}&vsn=1.0.0"
    }
}

object BreathJson {
    /** Wire telemetry: optional passive fields are omitted, never sent as null. */
    val telemetry: Json = Json {
        encodeDefaults = true
        explicitNulls = false
        ignoreUnknownKeys = true
    }

    /** REST rows: explicit nulls are meaningful (they clear a column). */
    val rows: Json = Json {
        encodeDefaults = true
        explicitNulls = true
        ignoreUnknownKeys = true
    }

    /** Incoming Realtime frames are untrusted scalar JSON. */
    val parse: Json = Json { ignoreUnknownKeys = true }
}

/**
 * The 1 Hz scalar payload from Stage 5 (`Telemetry1Hz` in `web/src/hooks.ts`).
 *
 * `coughEvent`, `wheezeProb`, `gaspEvent` are deliberately nullable: the Stage 5
 * contract sends them **only when the passive runner has a value**, and older
 * rows do not carry them at all. `explicitNulls = false` makes that omission
 * automatic, and [BroadcastEnvelope] therefore matches the web wire exactly.
 */
data class WireTelemetry(
    val tsMs: Long,
    val state: String,
    val fault: String,
    val bpm: Float,
    val sqi: Int,
    val apneaS: Float,
    val lockedRangeCm: Float,
    val bodyPresent: Boolean,
    val displacementMm: Float,
    val paradoxCorr: Float,
    val hilbert: Float,
    val coughEvent: Boolean? = null,
    val wheezeProb: Float? = null,
    val gaspEvent: Boolean? = null,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("tsMs", tsMs)
        put("state", state)
        put("fault", fault)
        put("bpm", bpm)
        put("sqi", sqi)
        put("apneaS", apneaS)
        put("lockedRangeCm", lockedRangeCm)
        put("bodyPresent", bodyPresent)
        put("displacementMm", displacementMm)
        put("paradoxCorr", paradoxCorr)
        put("hilbert", hilbert)
        // Only present fields: mirrors parseBroadcastMessage() in Stage 5.
        coughEvent?.let { put("coughEvent", it) }
        wheezeProb?.let { put("wheezeProb", it) }
        gaspEvent?.let { put("gaspEvent", it) }
    }

    companion object {
        const val EVENT = "telemetry"
        fun topicFor(pairCode: String): String = "realtime:breathbud:$pairCode"
    }
}

/**
 * One Realtime frame: `{topic, event, payload:{type, event, payload}}`.
 * Split from [CaregiverUplink] so the exact Stage 5 shape is unit tested.
 */
object BroadcastEnvelope {
    fun topic(pairCode: String): String = WireTelemetry.topicFor(pairCode)

    fun encode(pairCode: String, telemetry: WireTelemetry, ref: String): String =
        buildJsonObject {
            put("topic", topic(pairCode))
            put("event", "broadcast")
            put(
                "payload",
                buildJsonObject {
                    put("type", "broadcast")
                    put("event", WireTelemetry.EVENT)
                    put("payload", telemetry.toJson())
                },
            )
            put("ref", ref)
        }.toString()

    fun join(pairCode: String, ref: String): String = buildJsonObject {
        put("topic", topic(pairCode))
        put("event", "phx_join")
        put(
            "payload",
            buildJsonObject {
                put(
                    "config",
                    buildJsonObject {
                        put("broadcast", buildJsonObject { put("self", false) })
                        put("presence", buildJsonObject { put("key", "") })
                    },
                )
            },
        )
        put("ref", ref)
    }.toString()

    fun heartbeat(ref: String): String = buildJsonObject {
        put("topic", "phoenix")
        put("event", "heartbeat")
        put("payload", buildJsonObject { })
        put("ref", ref)
    }.toString()
}

// ---------------------------------------------------------------------------
// REST rows (mirror web/src/cloud/supabase.ts field-for-field)
// ---------------------------------------------------------------------------

data class PatientProfileWire(
    val age: Int? = null,
    val cpap: Boolean? = null,
    val hearingAid: Boolean? = null,
    val whiteNoise: Boolean? = null,
    val demo: Boolean? = null,
    val label: String? = null,
) {
    fun toJson(): JsonObject = buildJsonObject {
        age?.let { put("age", it) }
        cpap?.let { put("cpap", it) }
        hearingAid?.let { put("hearingAid", it) }
        whiteNoise?.let { put("whiteNoise", it) }
        demo?.let { put("demo", it) }
        label?.let { put("label", it) }
    }
}

/**
 * `caregiver_sessions` upsert. `session_id` is unique; the upsert path uses
 * `on_conflict=pair_code` exactly like Stage 5 (one live row per family).
 */
data class SessionUpsert(
    val pairCode: String,
    val sessionId: String,
    val status: String,
    val profile: PatientProfileWire,
    val addressText: String?,
    val patientPhone: String?,
    val heartbeatIso: String,
    val latestTelemetry: WireTelemetry?,
    val activeAlertId: String? = null,
    val alertAckedAt: String? = null,
    val alertAckedBy: String? = null,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("pair_code", pairCode)
        put("session_id", sessionId)
        put("status", status)
        put("patient_profile", profile.toJson())
        put("address_text", addressText)
        put("patient_phone", patientPhone)
        put("last_heartbeat_ts", heartbeatIso)
        put("latest_telemetry_json", latestTelemetry?.toJson() ?: JsonNull)
        put("active_alert_id", activeAlertId)
        put("alert_acked_at", alertAckedAt)
        put("alert_acked_by", alertAckedBy)
    }
}

/** Partial `PATCH caregiver_sessions`. Nulls clear a column on purpose. */
object SessionPatch {
    fun heartbeat(
        status: String,
        heartbeatIso: String,
        telemetry: WireTelemetry?,
        activeAlertId: String?,
    ): JsonObject = buildJsonObject {
        put("status", status)
        put("last_heartbeat_ts", heartbeatIso)
        put("latest_telemetry_json", telemetry?.toJson() ?: JsonNull)
        put("active_alert_id", activeAlertId)
    }

    fun alert(alertId: String?, heartbeatIso: String, alsoClearAck: Boolean): JsonObject =
        buildJsonObject {
            put("last_heartbeat_ts", heartbeatIso)
            put("active_alert_id", alertId)
            if (alertId != null && alsoClearAck) {
                // A fresh alert must not show a previous night's "Acknowledged".
                put("alert_acked_at", null)
                put("alert_acked_by", null)
            }
        }

    fun offline(heartbeatIso: String): JsonObject = buildJsonObject {
        put("status", "OFFLINE")
        put("last_heartbeat_ts", heartbeatIso)
        put("active_alert_id", null)
    }
}

/** `overnight_summaries` upsert: unique `session_id`, share_token not unique. */
data class SummaryRow(
    val sessionId: String,
    val pairCode: String,
    val shareToken: String,
    val startIso: String,
    val endIso: String,
    val minBpm: Float,
    val avgBpm: Float,
    val maxBpm: Float,
    val apneaCount: Int,
    val osaCount: Int,
    val coughCount: Int,
    val wheezeCount: Int,
    val bedExits: Int,
    val avgSqi: Float,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("session_id", sessionId)
        put("pair_code", pairCode)
        put("share_token", shareToken)
        put("start_ts", startIso)
        put("end_ts", endIso)
        put("min_bpm", minBpm)
        put("avg_bpm", avgBpm)
        put("max_bpm", maxBpm)
        put("apnea_count", apneaCount)
        put("osa_count", osaCount)
        put("cough_count", coughCount)
        put("wheeze_count", wheezeCount)
        put("bed_exits", bedExits)
        put("avg_sqi", avgSqi)
    }
}

/** Anonymous calibration row. `client_type` is the Android discriminator. */
data class CalibrationRow(
    val deviceModel: String,
    val userAgentHash: String,
    val sampleRate: Int,
    val optimalMode: String,
    val peakLowKhz: Float,
    val peakHighKhz: Float,
    val snrDb: Float,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("device_model", deviceModel)
        put("user_agent_hash", userAgentHash)
        put("os", "android")
        put("client_type", "android_oboe")
        put("sample_rate", sampleRate)
        put("optimal_mode", optimalMode)
        put("peak_low_khz", peakLowKhz)
        put("peak_high_khz", peakHighKhz)
        put("snr_db", snrDb)
    }
}

/** `OvernightSummary` equivalent used by the report and the cloud row. */
data class OvernightSummary(
    val startedAtMs: Long,
    val endedAtMs: Long,
    val bpmMin: Float,
    val bpmAvg: Float,
    val bpmMax: Float,
    val apneaCount: Int,
    val osaCount: Int,
    val coughCount: Int,
    val wheezeCount: Int,
    val bedExits: Int,
    val avgSqi: Float,
    val ageProfile: com.breathbud.app.model.AgeProfile = com.breathbud.app.model.AgeProfile.ADULT,
)

/** Wire validators matching `supabase/migrations/001_init.sql` & Worker constraints. */
object SupabaseWireGuards {
    private val PHONE_REGEX = Regex("^[0-9+() -]{3,32}$")
    private val UUID_REGEX = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE)
    private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")
    private val NTFY_TOPIC_CLEAN = Regex("[^A-Za-z0-9_-]")
    private val TELEGRAM_TOKEN_REGEX = Regex("^\\d{5,}:[A-Za-z0-9_-]{20,}$")
    private val CHAT_ID_REGEX = Regex("^-?\\d{1,20}$")

    /** Returns trimmed phone when valid for Postgres `patient_phone` check, else null. */
    fun sanitizePhone(phone: String?): String? {
        val trimmed = phone?.trim().orEmpty()
        return if (PHONE_REGEX.matches(trimmed)) trimmed else null
    }

    fun sanitizeNtfyTopic(topic: String?): String? {
        val cleaned = topic?.trim().orEmpty().replace(NTFY_TOPIC_CLEAN, "").take(64)
        return cleaned.ifEmpty { null }
    }

    fun isValidTelegram(botToken: String?, chatId: String?): Boolean =
        botToken != null && chatId != null &&
            TELEGRAM_TOKEN_REGEX.matches(botToken.trim()) &&
            CHAT_ID_REGEX.matches(chatId.trim())

    /** Returns lowercase 64-char SHA-256 hex matching `user_agent_hash ~ '^[0-9a-f]{64}$'`. */
    fun sha256Hex(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun isValidUuid(value: String?): Boolean = value != null && UUID_REGEX.matches(value)
    fun isValidSha256Hex(value: String?): Boolean = value != null && SHA256_REGEX.matches(value)
}
