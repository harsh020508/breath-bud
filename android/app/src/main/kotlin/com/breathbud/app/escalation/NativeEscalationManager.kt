package com.breathbud.app.escalation

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Base64
import android.util.Log
import androidx.core.app.NotificationCompat
import com.breathbud.app.MainActivity
import com.breathbud.app.R
import com.breathbud.app.cloud.CaregiverUplink
import com.breathbud.app.cloud.CloudConfig
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/**
 * The native three-tier ladder (PRD 9.2):
 *
 *   Tier 1  English + Hindi TTS prompt
 *   Tier 2  STREAM_ALARM siren
 *   Tier 3  waveform PNG + Worker relay, direct ntfy, Telegram, then offline SMS
 *
 * Caregiver 1 is contacted at Tier 3; if nobody acknowledges within 30 s (10 s in
 * demo) the cascade contacts Caregiver 2. A tap, a spoken reply or a remote
 * acknowledgement cancels the ladder and silences the siren.
 *
 * Privacy: the only bytes that ever leave the device are scalar JSON and one
 * rendered PNG. No PCM, no WAV and no microphone feature is sent anywhere.
 */
class NativeEscalationManager(
    private val context: Context,
    private val scope: CoroutineScope,
    private val uplink: CaregiverUplink?,
    private val caregivers: List<CaregiverChannel>,
    private val pairCode: String,
    private val demo: Boolean,
    private val onStatus: (String) -> Unit = {},
    private val onActiveChanged: (Boolean) -> Unit = {},
) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .build()

    private val siren = AudioSiren(context)
    private val vocal = VocalCancelDetector()
    private val tts = TtsAnnouncer(context) { speaking ->
        vocal.setTtsSpeaking(speaking, System.currentTimeMillis())
    }
    private val sms = SmsSender(context)
    private val planner = CascadePlanner(demo = demo)

    private var ticker: Job? = null
    private var alertId: String? = null
    @Volatile private var activeEscalation: Boolean = false
    private val gate = EscalationGate()
    private var lastPng: ByteArray? = null
    private var lastPacket: AlertPacket? = null

    val armed: Boolean get() = planner.armed

    fun warmUp() {
        tts.warmUp()
        ensureAlertChannel()
    }

    /**
     * Tier 1 vocal-energy check (Fix B.3). Outside escalation this updates the
     * quiet-room RMS baseline; during Tier 1/2 (while TTS & siren are silent)
     * sustained vocal energy cancels the escalation and returns true.
     */
    fun observeMicRms(micRms: Float, nowMs: Long = System.currentTimeMillis()): Boolean {
        if (!activeEscalation) {
            vocal.updateBaseline(micRms)
            return false
        }
        return vocal.observe(micRms, nowMs, siren.playing)
    }

    /**
     * Called by the 25 Hz loop when the Rust sentinel enters a new tier.
     * Idempotent per tier: the Rust core emits TIER1/TIER2/TIER3 only on the edge.
     */
    fun onTier(tier: Int, packet: AlertPacket, waveform: FloatArray, p2pMm: Float) {
        lastPacket = packet
        if (tier <= 0) return
        activeEscalation = true
        // Every tier creates the alert id and posts the full-screen notification.
        // An agonal gasp can enter directly at Tier 2/3, skipping Tier 1; the old
        // code only armed the id/notification inside `tier == 1`, so that path had
        // no caregiver row to poll and `deliverPrimary` never armed the cascade.
        if (alertId == null) {
            // Valid UUID for Postgres `caregiver_sessions.active_alert_id` (Fix A.3).
            alertId = UUID.randomUUID().toString()
            uplink?.setActiveAlert(alertId)
        }
        notifyAlert(packet, tier)
        if (tier == 1) {
            tts.announce()
            onStatus("Tier 1: voice prompt.")
        }
        if (tier >= 2) {
            siren.start(scope)
            onStatus("Tier 2: alarm siren.")
        }
        if (tier >= 3) {
            onStatus("Tier 3: contacting caregiver 1.")
            lastPng = WaveformPngRenderer.render(waveform, packet, p2pMm)
            startTicker()
            scope.launch { deliverPrimary(packet, lastPng) }
        }
        onActiveChanged(true)
    }

    /** Send a non-alarming scalar test alert through configured remote channels. */
    suspend fun sendTestAlert(packet: AlertPacket): Boolean {
        val ok1 = deliver(0, packet, null)
        val ok2 = if (!ok1 && caregivers.size > 1) deliver(1, packet, null) else false
        return ok1 || ok2
    }

    /** Bedside tap, notification action, spoken reply or a remote ack. */
    fun acknowledge(source: String) {
        gate.cancel()
        val wasArmed = planner.acknowledge()
        if (!wasArmed && !siren.playing && alertId == null && !activeEscalation) return
        activeEscalation = false
        vocal.reset()
        planner.reset()
        ticker?.cancel()
        ticker = null
        siren.stop()
        tts.stop()
        cancelAlertNotification()
        uplink?.setActiveAlert(null)
        alertId = null
        lastPng = null
        lastPacket = null
        onStatus("Alert acknowledged ($source). Ladder cancelled.")
        onActiveChanged(false)
    }

    fun stop() {
        gate.cancel()
        activeEscalation = false
        vocal.reset()
        ticker?.cancel()
        ticker = null
        siren.stop()
        tts.shutdown()
        cancelAlertNotification()
        uplink?.setActiveAlert(null)
        planner.reset()
        alertId = null
        lastPng = null
        lastPacket = null
        onActiveChanged(false)
    }

    private fun startTicker() {
        if (ticker != null) return
        ticker = scope.launch {
            try {
                while (isActive && activeEscalation) {
                    delay(1_000)
                    if (!activeEscalation) break
                    val packet = lastPacket ?: continue
                    val offline = !CloudConfig.relayConfigured && caregivers.none { it.hasRemote }
                    val actions = planner.tick(System.currentTimeMillis(), offline)
                    for (action in actions) {
                        when (action) {
                            CascadeAction.CONTACT_SECONDARY -> {
                                onStatus("No acknowledgement. Contacting caregiver 2.")
                                deliverSecondary(packet, lastPng)
                            }
                            CascadeAction.SEND_SMS -> {
                                onStatus("Offline: sending SMS fallback.")
                                sendSms(packet)
                            }
                            CascadeAction.CONTACT_PRIMARY -> Unit
                        }
                    }
                }
            } finally {
                ticker = null
            }
        }
    }

    // ------------------------------------------------------------- delivery

    private suspend fun deliverPrimary(packet: AlertPacket, png: ByteArray?) {
        val token = gate.token()
        val first = caregivers.firstOrNull()
        val ok = deliver(0, packet, png)
        if (!gate.isCurrent(token) || !activeEscalation) return
        if (!ok) {
            // The relay and every remote channel failed: the ladder still has to
            // leave the device, so fall back to the offline SMS path immediately.
            onStatus("Remote alert failed. Sending offline SMS.")
            sendSms(packet)
        }
        if (first == null) onStatus("No caregiver configured for the remote alert.")
        // Re-check the ack race after the network await: an acknowledgement that
        // landed while deliver() was in flight must keep the cascade disarmed.
        if (!gate.isCurrent(token) || !activeEscalation) return
        if (planner.armed) return
        // Arm only once, after the primary attempt, so the 30 s clock is honest.
        // The planner is local; gating this on a cloud alert id meant an offline
        // night never escalated to caregiver 2 or the SMS fallback.
        planner.arm(System.currentTimeMillis())
    }

    private suspend fun deliverSecondary(packet: AlertPacket, png: ByteArray?) {
        val ok = deliver(1, packet, png)
        if (!ok) sendSms(packet)
    }

    private suspend fun deliver(index: Int, packet: AlertPacket, png: ByteArray?): Boolean {
        val caregiver = caregivers.getOrNull(index) ?: return false
        if (CloudConfig.relayConfigured) {
            if (postWorker(packet, png, caregiver)) return true
        }
        if (caregiver.ntfyTopic.isNotBlank()) {
            if (putNtfy(caregiver, packet, png)) return true
        }
        if (caregiver.telegramBotToken.isNotBlank() && caregiver.telegramChatId.isNotBlank()) {
            if (postTelegram(caregiver, packet, png)) return true
        }
        return false
    }

    private suspend fun postWorker(
        packet: AlertPacket,
        png: ByteArray?,
        caregiver: CaregiverChannel,
    ): Boolean = withContext(Dispatchers.IO) {
        val pngB64 = png?.let { Base64.encodeToString(it, Base64.NO_WRAP) }
        val payload = escalatePayload(
            pairCode = pairCode,
            packet = packet,
            channels = listOf(caregiver),
            waveformPngBase64 = pngB64,
        )
        val request = Request.Builder()
            .url("${CloudConfig.workerUrl}/api/escalate")
            .post(payload.toString().toRequestBody(JSON))
            .build()
        runCatching {
            http.newCall(request).execute().use { it.isSuccessful }
        }.getOrDefault(false)
    }

    private suspend fun putNtfy(
        caregiver: CaregiverChannel,
        packet: AlertPacket,
        png: ByteArray?,
    ): Boolean = withContext(Dispatchers.IO) {
        val server = caregiver.ntfyServer.ifBlank { CloudConfig.ntfyServer }.trimEnd('/')
        val topic = caregiver.ntfyTopic.replace(Regex("[^A-Za-z0-9_-]"), "")
        if (topic.isBlank()) return@withContext false
        val builder = Request.Builder().url("$server/$topic")
        if (png != null) {
            val b = Request.Builder().url("$server/$topic")
            for ((k, v) in ntfyPutHeaders(packet)) b.header(k, v)
            b.put(png.toRequestBody("image/png".toMediaType()))
            runCatching { http.newCall(b.build()).execute().use { it.isSuccessful } }
                .getOrDefault(false)
        } else {
            builder.post(ntfyJsonBody(topic, packet).toRequestBody(JSON))
            runCatching { http.newCall(builder.build()).execute().use { it.isSuccessful } }
                .getOrDefault(false)
        }
    }

    private suspend fun postTelegram(
        caregiver: CaregiverChannel,
        packet: AlertPacket,
        png: ByteArray?,
    ): Boolean = withContext(Dispatchers.IO) {
        if (png != null && png.isNotEmpty()) {
            val photo = telegramPhotoRequest(
                botToken = caregiver.telegramBotToken,
                chatId = caregiver.telegramChatId,
                caption = AlertText.body(packet),
                png = png,
            )
            val photoOk = runCatching {
                http.newCall(photo).execute().use { it.isSuccessful }
            }.getOrDefault(false)
            if (photoOk) return@withContext true
        }
        val body = kotlinx.serialization.json.buildJsonObject {
            put("chat_id", caregiver.telegramChatId)
            put("text", AlertText.body(packet))
            put("disable_web_page_preview", true)
        }
        val request = Request.Builder()
            .url("https://api.telegram.org/bot${caregiver.telegramBotToken}/sendMessage")
            .post(body.toString().toRequestBody(JSON))
            .build()
        runCatching { http.newCall(request).execute().use { it.isSuccessful } }
            .getOrDefault(false)
    }

    private fun sendSms(packet: AlertPacket) {
        val phones = caregivers.map { it.phone }.filter { it.isNotBlank() }
        if (phones.isEmpty()) {
            onStatus("No caregiver phone for the SMS fallback.")
            return
        }
        val sent = sms.sendAll(phones, AlertText.sms(packet).take(SmsSender.MAX_CHARS))
        onStatus(if (sent > 0) "Offline SMS sent to $sent contact(s)." else "SMS not available.")
    }

    // -------------------------------------------------------------- local UI

    private fun cancelAlertNotification() {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        runCatching { manager.cancel(NOTIFY_ALERT) }
    }

    private fun notifyAlert(packet: AlertPacket, tier: Int) {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        ensureAlertChannel()
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra(MainActivity.EXTRA_SHOW_ALERT, true)
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pending = PendingIntent.getActivity(context, 71, intent, flags)
        val builder = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_breathbud)
            .setContentTitle(context.getString(R.string.notification_alert_title))
            .setContentText("${packet.trigger} · ${packet.bpm.toInt()} bpm · SQI ${packet.sqi}")
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setOngoing(tier < 3)
            .setAutoCancel(false)
            .setContentIntent(pending)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setFullScreenIntent(pending, true)
        runCatching {
            manager.notify(NOTIFY_ALERT, builder.build())
        }.onFailure { Log.w(TAG, "alert notification failed: ${it.message}") }
    }

    private fun ensureAlertChannel() {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ALERTS) != null) return
        val channel = NotificationChannel(
            CHANNEL_ALERTS,
            context.getString(R.string.notification_channel_alerts),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "BreathBud escalation alerts"
            enableVibration(true)
            setSound(null, null)
            lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
        }
        manager.createNotificationChannel(channel)
    }

    companion object {
        private const val TAG = "BreathBudEscalation"
        const val CHANNEL_ALERTS = "breathbud_alerts"
        const val NOTIFY_ALERT = 4102
        private val JSON = "application/json; charset=utf-8".toMediaType()

        /**
         * Sends a non-alarming test packet over the first configured remote channel
         * (Worker relay, direct ntfy.sh, or Telegram) so caregivers can verify delivery.
         */
        suspend fun sendTestNotification(
            pairCode: String,
            caregivers: List<CaregiverChannel>,
            addressText: String,
            patientPhone: String,
        ): String = withContext(Dispatchers.IO) {
            val client = OkHttpClient.Builder()
                .connectTimeout(6, TimeUnit.SECONDS)
                .readTimeout(8, TimeUnit.SECONDS)
                .build()
            val packet = AlertPacket(
                trigger = "BreathBud test alert",
                bpm = 14f,
                sqi = 95,
                apneaS = 0f,
                addressText = addressText,
                patientPhone = patientPhone,
                demo = true,
            )
            val c1 = caregivers.firstOrNull { it.hasRemote } ?: caregivers.firstOrNull()
            if (CloudConfig.relayConfigured && c1 != null) {
                val payload = escalatePayload(pairCode, packet, listOf(c1), null)
                val req = Request.Builder()
                    .url("${CloudConfig.workerUrl}/api/escalate")
                    .post(payload.toString().toRequestBody(JSON))
                    .build()
                val ok = runCatching { client.newCall(req).execute().use { it.isSuccessful } }.getOrDefault(false)
                if (ok) return@withContext "Test alert sent via Worker relay."
            }
            if (c1 != null && c1.ntfyTopic.isNotBlank()) {
                val server = c1.ntfyServer.ifBlank { CloudConfig.ntfyServer }.trimEnd('/')
                val topic = c1.ntfyTopic.replace(Regex("[^A-Za-z0-9_-]"), "")
                if (topic.isNotBlank()) {
                    val req = Request.Builder()
                        .url("$server/$topic")
                        .post(ntfyJsonBody(topic, packet).toRequestBody(JSON))
                        .build()
                    val ok = runCatching { client.newCall(req).execute().use { it.isSuccessful } }.getOrDefault(false)
                    if (ok) return@withContext "Test alert sent via ntfy ($topic)."
                }
            }
            if (c1 != null && c1.telegramBotToken.isNotBlank() && c1.telegramChatId.isNotBlank()) {
                val body = buildJsonObject {
                    put("chat_id", c1.telegramChatId)
                    put("text", AlertText.body(packet))
                    put("disable_web_page_preview", true)
                }
                val req = Request.Builder()
                    .url("https://api.telegram.org/bot${c1.telegramBotToken}/sendMessage")
                    .post(body.toString().toRequestBody(JSON))
                    .build()
                val ok = runCatching { client.newCall(req).execute().use { it.isSuccessful } }.getOrDefault(false)
                if (ok) return@withContext "Test alert sent via Telegram."
            }
            "No remote channel succeeded. Check ntfy topic, Telegram credentials, or network."
        }
    }
}
