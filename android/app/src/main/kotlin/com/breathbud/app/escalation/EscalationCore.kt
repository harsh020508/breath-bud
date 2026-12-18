package com.breathbud.app.escalation

import com.breathbud.app.cloud.BreathJson
import com.breathbud.app.cloud.SupabaseWireGuards
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/**
 * Pure escalation logic: no Android imports, so the ladder, the ntfy header
 * folding and the offline SMS decision are unit tested on the JVM.
 */

/** One escalation snapshot. Scalar only; the PNG is the only binary allowed. */
data class AlertPacket(
    val trigger: String,
    val bpm: Float,
    val sqi: Int,
    val apneaS: Float,
    val addressText: String = "",
    val patientPhone: String = "",
    val demo: Boolean = false,
    val gps: GpsPoint? = null,
) {
    data class GpsPoint(val lat: Double, val lng: Double)
}

object AlertText {
    const val DISCLAIMER =
        "BreathBud is a safety aid, not a diagnostic device. Call emergency services if unsure."

    fun title(packet: AlertPacket): String =
        if (packet.demo) "BreathBud DEMO escalation" else "BreathBud: no breathing detected"

    fun body(packet: AlertPacket): String {
        val lines = mutableListOf(
            packet.trigger,
            "State: TIERED_ESCALATION",
            "Breathing: ${packet.bpm.toInt()} bpm · SQI ${packet.sqi}",
            "Apnea: ${packet.apneaS.toInt()} s",
        )
        if (packet.patientPhone.isNotBlank()) lines += "Patient phone: ${packet.patientPhone}"
        if (packet.addressText.isNotBlank()) lines += "Address: ${packet.addressText}"
        packet.gps?.let { lines += "Map: https://maps.google.com/?q=${it.lat},${it.lng}" }
        lines += DISCLAIMER
        return lines.joinToString("\n")
    }

    /** Short SMS body; never carries audio, only scalars and a location link. */
    fun sms(packet: AlertPacket): String {
        val map = packet.gps?.let { " https://maps.google.com/?q=${it.lat},${it.lng}" } ?: ""
        return "BreathBud ALERT: ${packet.trigger}. Breathing ${packet.bpm.toInt()} bpm, " +
            "SQI ${packet.sqi}, apnea ${packet.apneaS.toInt()} s.${map} Please check now."
    }
}

/**
 * HTTP header values cannot contain CR or LF. ntfy returns 400 for a raw newline
 * in `Title`/`Message`, and the fetch runtimes in Stage 5 reject it outright, so
 * both title and body are folded to exactly one line here.
 */
fun singleLine(text: String): String =
    text
        .replace(Regex("[\\r\\n\\u000B\\u000C\\u2028\\u2029]+"), " · ")
        .replace(Regex("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]"), "")
        .replace(Regex("[ \\t]{2,}"), " ")
        .trim()
        .take(4000)

/** ntfy binary publish headers (PNG as the request body). */
fun ntfyPutHeaders(packet: AlertPacket): Map<String, String> {
    val headers = linkedMapOf(
        "Content-Type" to "image/png",
        "Filename" to "breathbud-waveform.png",
        "Title" to singleLine(AlertText.title(packet)),
        "Message" to singleLine(AlertText.body(packet)),
        "Priority" to if (packet.demo) "4" else "5",
        "Tags" to "rotating_light,breathbud",
    )
    SupabaseWireGuards.sanitizePhone(packet.patientPhone)?.let { cleanPhone ->
        headers["Actions"] = singleLine("view, Call patient, tel:$cleanPhone")
    }
    return headers
}

/** ntfy JSON publish body (text only). */
fun ntfyJsonBody(topic: String, packet: AlertPacket): String = buildJsonObject {
    put("topic", topic.replace(Regex("[^A-Za-z0-9_-]"), ""))
    put("title", AlertText.title(packet))
    put("message", AlertText.body(packet))
    put("priority", if (packet.demo) 4 else 5)
    putJsonArray("tags") {
        add(kotlinx.serialization.json.JsonPrimitive("rotating_light"))
        add(kotlinx.serialization.json.JsonPrimitive("breathbud"))
    }
    SupabaseWireGuards.sanitizePhone(packet.patientPhone)?.let { cleanPhone ->
        putJsonArray("actions") {
            add(
                buildJsonObject {
                    put("action", "view")
                    put("label", "Call patient")
                    put("url", "tel:$cleanPhone")
                },
            )
        }
    }
}.toString()

/** Caregiver contact used locally, independent of the Worker. */
data class CaregiverChannel(
    val label: String,
    val phone: String = "",
    val ntfyTopic: String = "",
    val ntfyServer: String = "",
    val telegramBotToken: String = "",
    val telegramChatId: String = "",
) {
    val hasRemote: Boolean
        get() = ntfyTopic.isNotBlank() || (telegramBotToken.isNotBlank() && telegramChatId.isNotBlank())
}

/** Worker `/api/escalate` payload, field-for-field with Stage 5. */
fun escalatePayload(
    pairCode: String,
    packet: AlertPacket,
    channels: List<CaregiverChannel>,
    waveformPngBase64: String?,
): JsonObject = buildJsonObject {
    put("pair_code", pairCode)
    put("trigger", packet.trigger)
    put("state", "TIERED_ESCALATION")
    put("bpm", packet.bpm.coerceIn(0f, 200f))
    put("sqi", packet.sqi.coerceIn(0, 100))
    put("apnea_s", packet.apneaS.coerceIn(0f, 600f))
    if (packet.addressText.isNotBlank()) put("address_text", packet.addressText.trim().take(240))
    SupabaseWireGuards.sanitizePhone(packet.patientPhone)?.let { put("patient_phone", it) }
    packet.gps?.let { gps ->
        putJsonObject("gps") {
            put("lat", gps.lat)
            put("lng", gps.lng)
        }
    }
    if (waveformPngBase64 != null) put("waveform_png_b64", waveformPngBase64)
    putJsonObject("channels") {
        val ntfy = channels.firstOrNull { SupabaseWireGuards.sanitizeNtfyTopic(it.ntfyTopic) != null }
        if (ntfy != null) {
            val cleanTopic = SupabaseWireGuards.sanitizeNtfyTopic(ntfy.ntfyTopic)!!
            putJsonObject("ntfy") {
                put("topic", cleanTopic)
                if (ntfy.ntfyServer.trim().startsWith("https://")) put("server", ntfy.ntfyServer.trim())
            }
        }
        val telegram = channels.firstOrNull {
            SupabaseWireGuards.isValidTelegram(it.telegramBotToken, it.telegramChatId)
        }
        if (telegram != null) {
            putJsonObject("telegram") {
                put("bot_token", telegram.telegramBotToken.trim())
                put("chat_id", telegram.telegramChatId.trim())
            }
        }
    }
    put("demo", packet.demo)
}

// ---------------------------------------------------------------------------
// Cascade
// ---------------------------------------------------------------------------

enum class CascadeAction {
    CONTACT_PRIMARY,
    CONTACT_SECONDARY,
    SEND_SMS,
}

/**
 * Guards the async Tier 3 delivery against the acknowledge race: if the bedside
 * tap, spoken reply or remote ack lands while `deliver()` is suspended on the
 * network, `cancel()` invalidates the captured token so `planner.arm()` is
 * never called and the 30 s cascade cannot restart after an ack.
 */
class EscalationGate {
    @Volatile private var epoch: Long = 0L

    fun token(): Long = epoch

    fun cancel() {
        epoch += 1
    }

    fun isCurrent(token: Long): Boolean = token == epoch
}

/** Telegram Bot API `sendPhoto` multipart request (PNG plus caption). */
fun telegramPhotoRequest(
    botToken: String,
    chatId: String,
    caption: String,
    png: ByteArray,
): Request = Request.Builder()
    .url("https://api.telegram.org/bot$botToken/sendPhoto")
    .post(
        MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("chat_id", chatId)
            .addFormDataPart("caption", caption.take(1000))
            .addFormDataPart(
                "photo",
                "breathbud-waveform.png",
                png.toRequestBody("image/png".toMediaType()),
            )
            .build(),
    )
    .build()

/**
 * PRD 9.2: contact Caregiver 1, then Caregiver 2 after 30 s (10 s in demo).
 * A bedside tap, a spoken "yes" or a remote acknowledgement cancels everything.
 *
 * On an offline night the phone has no Worker and no ntfy: the secondary step is
 * mirrored by an `SmsManager` message so the ladder still leaves the device.
 */
class CascadePlanner(
    private val demo: Boolean = false,
    private val cascadeDelayMs: Long = if (demo) DEMO_MS else PROD_MS,
) {
    private var armedAtMs: Long = -1L
    private var acknowledged = false
    private var primarySent = false
    private var secondarySent = false
    private var smsSent = false

    val armed: Boolean get() = armedAtMs >= 0L && !acknowledged
    val delayMs: Long get() = cascadeDelayMs

    fun arm(nowMs: Long): List<CascadeAction> {
        armedAtMs = nowMs
        acknowledged = false
        primarySent = false
        secondarySent = false
        smsSent = false
        return listOf(CascadeAction.CONTACT_PRIMARY).also { primarySent = true }
    }

    /** Back to the top of the ladder for a new tier (Tier 3 supersedes Tier 2). */
    fun rearm(nowMs: Long): List<CascadeAction> = arm(nowMs)

    fun acknowledge(): Boolean {
        if (!armed) return false
        acknowledged = true
        return true
    }

    fun reset() {
        armedAtMs = -1L
        acknowledged = false
        primarySent = false
        secondarySent = false
        smsSent = false
    }

    /**
     * Called ~1 Hz while armed. Returns the actions due now; each action fires at
     * most once per armed alert and never after an acknowledgement.
     */
    fun tick(nowMs: Long, offline: Boolean): List<CascadeAction> {
        if (!armed || !primarySent) return emptyList()
        if (nowMs - armedAtMs < cascadeDelayMs) return emptyList()
        val actions = mutableListOf<CascadeAction>()
        if (!secondarySent) {
            secondarySent = true
            actions += CascadeAction.CONTACT_SECONDARY
        }
        if (offline && !smsSent) {
            smsSent = true
            actions += CascadeAction.SEND_SMS
        }
        return actions
    }

    companion object {
        const val PROD_MS = 30_000L
        const val DEMO_MS = 10_000L
    }
}

/** Escalation JSON is also the on-device audit line: scalars only. */
fun AlertPacket.toAuditJson(): JsonObject = buildJsonObject {
    put("trigger", trigger)
    put("bpm", bpm)
    put("sqi", sqi)
    put("apnea_s", apneaS)
    put("demo", demo)
}

fun AlertPacket.toAuditLine(): String = BreathJson.rows.encodeToString(
    JsonObject.serializer(),
    toAuditJson(),
)

/**
 * Tier 1 vocal-energy auto-cancel detector (mirrors `localEscalation.ts`).
 *
 * Tracks a rolling quiet-room RMS baseline outside escalation, and triggers a
 * cancellation when `micRms > max(3 * baseline, 0.0045)` holds for `>= 300 ms`.
 * Suppressed while TTS is speaking (+ 250 ms acoustic tail) and while the
 * Tier 2 siren is playing so the phone never self-cancels on its own speaker.
 */
class VocalCancelDetector(
    private val holdMs: Long = VOCAL_HOLD_MS,
    private val ttsTailMs: Long = TTS_TAIL_MS,
    private val floorRms: Float = VOCAL_FLOOR_RMS,
    private val factor: Float = VOCAL_FACTOR,
) {
    private var baseline: Float = 0f
    private var loudSinceMs: Long = -1L
    private var ttsSpeaking: Boolean = false
    private var ttsEndedAtMs: Long = Long.MIN_VALUE / 2

    val currentBaseline: Float get() = baseline

    fun updateBaseline(micRms: Float) {
        if (!micRms.isFinite() || micRms < 0f) return
        baseline = 0.9f * baseline + 0.1f * micRms
        loudSinceMs = -1L
    }

    fun setTtsSpeaking(speaking: Boolean, nowMs: Long) {
        if (ttsSpeaking && !speaking) {
            ttsEndedAtMs = nowMs
        }
        ttsSpeaking = speaking
        if (speaking) loudSinceMs = -1L
    }

    fun observe(micRms: Float, nowMs: Long, sirenPlaying: Boolean): Boolean {
        if (!micRms.isFinite() || micRms < 0f) return false
        if (sirenPlaying || ttsSpeaking || (nowMs - ttsEndedAtMs) < ttsTailMs) {
            loudSinceMs = -1L
            return false
        }
        val threshold = maxOf(factor * baseline, floorRms)
        if (micRms > threshold) {
            if (loudSinceMs < 0L) {
                loudSinceMs = nowMs
                return false
            }
            if (nowMs - loudSinceMs >= holdMs) {
                loudSinceMs = -1L
                return true
            }
        } else {
            loudSinceMs = -1L
        }
        return false
    }

    fun reset() {
        loudSinceMs = -1L
        ttsSpeaking = false
        ttsEndedAtMs = Long.MIN_VALUE / 2
    }

    companion object {
        const val VOCAL_FLOOR_RMS = 0.0045f
        const val VOCAL_FACTOR = 3.0f
        const val VOCAL_HOLD_MS = 300L
        const val TTS_TAIL_MS = 250L
    }
}
