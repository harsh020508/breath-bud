package com.breathbud.app.state

import android.content.Context
import com.breathbud.app.alerts.PairCode
import com.breathbud.app.escalation.CaregiverChannel
import com.breathbud.app.model.AgeProfile
import java.util.UUID

/**
 * The only persisted state. Scalars and pairing secrets, never audio.
 *
 * There is deliberately no key here that can hold a sample, a WAV, a clip or a
 * feature vector: `AudioStorageGuard` in the privacy audit greps this file and
 * the app for any audio write, and the dashboard displays "0 bytes audio saved".
 */
data class AppSettings(
    val pairCode: String,
    val sessionId: String,
    val shareToken: String,
    val ageProfile: AgeProfile,
    val cpap: Boolean,
    val hearingAid: Boolean,
    val whiteNoise: Boolean,
    val demo: Boolean,
    val caregiver1: CaregiverChannel,
    val caregiver2: CaregiverChannel,
    val addressText: String,
    val patientPhone: String,
    val hearEndpoint: String,
    val hearConsent: Boolean,
    val hearToken: String = "",
    val calibratedOnce: Boolean,
    val onboarded: Boolean,
    val disclaimerAccepted: Boolean = false,
)

class SettingsStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun load(): AppSettings {
        var pairCode = prefs.getString(KEY_PAIR, null).orEmpty()
        if (!PairCode.isValid(pairCode)) {
            pairCode = PairCode.generate()
            prefs.edit().putString(KEY_PAIR, pairCode).apply()
        }
        var shareToken = prefs.getString(KEY_SHARE, null).orEmpty()
        if (shareToken.length < 32) {
            shareToken = PairCode.generateShareToken()
            prefs.edit().putString(KEY_SHARE, shareToken).apply()
        }
        val derivedTopic = PairCode.ntfyTopicFor(pairCode)
        val onboarded = prefs.getBoolean(KEY_ONBOARDED, false)
        val disclaimerAccepted = if (prefs.contains(KEY_DISCLAIMER)) {
            prefs.getBoolean(KEY_DISCLAIMER, false)
        } else {
            onboarded
        }
        return AppSettings(
            pairCode = pairCode,
            sessionId = prefs.getString(KEY_SESSION, null) ?: UUID.randomUUID().toString().also {
                prefs.edit().putString(KEY_SESSION, it).apply()
            },
            shareToken = shareToken,
            ageProfile = runCatching {
                AgeProfile.valueOf(prefs.getString(KEY_AGE, null) ?: AgeProfile.ADULT.name)
            }.getOrDefault(AgeProfile.ADULT),
            cpap = prefs.getBoolean(KEY_CPAP, false),
            hearingAid = prefs.getBoolean(KEY_HEARING, false),
            whiteNoise = prefs.getBoolean(KEY_WHITE, false),
            demo = prefs.getBoolean(KEY_DEMO, false),
            caregiver1 = CaregiverChannel(
                label = "Caregiver 1",
                phone = prefs.getString(KEY_C1_PHONE, "").orEmpty(),
                ntfyTopic = prefs.getString(KEY_C1_NTFY, derivedTopic).orEmpty(),
                telegramBotToken = prefs.getString(KEY_C1_TG_TOKEN, "").orEmpty(),
                telegramChatId = prefs.getString(KEY_C1_TG_CHAT, "").orEmpty(),
            ),
            caregiver2 = CaregiverChannel(
                label = "Caregiver 2",
                phone = prefs.getString(KEY_C2_PHONE, "").orEmpty(),
                ntfyTopic = prefs.getString(KEY_C2_NTFY, "").orEmpty(),
                telegramBotToken = prefs.getString(KEY_C2_TG_TOKEN, "").orEmpty(),
                telegramChatId = prefs.getString(KEY_C2_TG_CHAT, "").orEmpty(),
            ),
            addressText = prefs.getString(KEY_ADDRESS, "").orEmpty(),
            patientPhone = prefs.getString(KEY_PATIENT_PHONE, "").orEmpty(),
            hearEndpoint = prefs.getString(KEY_HEAR_ENDPOINT, "").orEmpty(),
            hearConsent = prefs.getBoolean(KEY_HEAR_CONSENT, false),
            hearToken = prefs.getString(KEY_HEAR_TOKEN, "").orEmpty(),
            calibratedOnce = prefs.getBoolean(KEY_CALIBRATED, false),
            onboarded = onboarded,
            disclaimerAccepted = disclaimerAccepted,
        )
    }

    fun save(settings: AppSettings) {
        prefs.edit()
            .putString(KEY_PAIR, settings.pairCode)
            .putString(KEY_SESSION, settings.sessionId)
            .putString(KEY_SHARE, settings.shareToken)
            .putString(KEY_AGE, settings.ageProfile.name)
            .putBoolean(KEY_CPAP, settings.cpap)
            .putBoolean(KEY_HEARING, settings.hearingAid)
            .putBoolean(KEY_WHITE, settings.whiteNoise)
            .putBoolean(KEY_DEMO, settings.demo)
            .putString(KEY_C1_PHONE, settings.caregiver1.phone)
            .putString(KEY_C1_NTFY, settings.caregiver1.ntfyTopic)
            .putString(KEY_C1_TG_TOKEN, settings.caregiver1.telegramBotToken)
            .putString(KEY_C1_TG_CHAT, settings.caregiver1.telegramChatId)
            .putString(KEY_C2_PHONE, settings.caregiver2.phone)
            .putString(KEY_C2_NTFY, settings.caregiver2.ntfyTopic)
            .putString(KEY_C2_TG_TOKEN, settings.caregiver2.telegramBotToken)
            .putString(KEY_C2_TG_CHAT, settings.caregiver2.telegramChatId)
            .putString(KEY_ADDRESS, settings.addressText)
            .putString(KEY_PATIENT_PHONE, settings.patientPhone)
            .putString(KEY_HEAR_ENDPOINT, settings.hearEndpoint)
            .putBoolean(KEY_HEAR_CONSENT, settings.hearConsent)
            .putString(KEY_HEAR_TOKEN, settings.hearToken)
            .putBoolean(KEY_CALIBRATED, settings.calibratedOnce)
            .putBoolean(KEY_ONBOARDED, settings.onboarded)
            .putBoolean(KEY_DISCLAIMER, settings.disclaimerAccepted)
            .apply()
    }

    /** Every night gets a new session id but keeps the family pair code. */
    fun newNight(settings: AppSettings): AppSettings {
        val next = settings.copy(sessionId = UUID.randomUUID().toString())
        prefs.edit().putString(KEY_SESSION, next.sessionId).apply()
        return next
    }

    fun markCalibrated() = prefs.edit().putBoolean(KEY_CALIBRATED, true).apply()

    fun markOnboarded() = prefs.edit().putBoolean(KEY_ONBOARDED, true).apply()

    /** Rotation helper; a rotated code also rotates the derived ntfy topic. */
    fun rotatePairCode(settings: AppSettings): AppSettings {
        val code = PairCode.generate()
        val topic = PairCode.ntfyTopicFor(code)
        val c1Topic = if (settings.caregiver1.ntfyTopic.isBlank() ||
            settings.caregiver1.ntfyTopic == PairCode.ntfyTopicFor(settings.pairCode)
        ) {
            topic
        } else {
            settings.caregiver1.ntfyTopic
        }
        val next = settings.copy(
            pairCode = code,
            caregiver1 = settings.caregiver1.copy(ntfyTopic = c1Topic),
        )
        save(next)
        return next
    }

    companion object {
        private const val FILE = "breathbud_settings"
        private const val KEY_PAIR = "pair_code"
        private const val KEY_SESSION = "session_id"
        private const val KEY_SHARE = "share_token"
        private const val KEY_AGE = "age_profile"
        private const val KEY_CPAP = "cpap"
        private const val KEY_HEARING = "hearing_aid"
        private const val KEY_WHITE = "white_noise"
        private const val KEY_DEMO = "demo"
        private const val KEY_C1_PHONE = "c1_phone"
        private const val KEY_C1_NTFY = "c1_ntfy"
        private const val KEY_C1_TG_TOKEN = "c1_telegram_token"
        private const val KEY_C1_TG_CHAT = "c1_telegram_chat"
        private const val KEY_C2_PHONE = "c2_phone"
        private const val KEY_C2_NTFY = "c2_ntfy"
        private const val KEY_C2_TG_TOKEN = "c2_telegram_token"
        private const val KEY_C2_TG_CHAT = "c2_telegram_chat"
        private const val KEY_ADDRESS = "address_text"
        private const val KEY_PATIENT_PHONE = "patient_phone"
        private const val KEY_HEAR_ENDPOINT = "hear_endpoint"
        private const val KEY_HEAR_CONSENT = "hear_consent"
        private const val KEY_HEAR_TOKEN = "hear_token"
        private const val KEY_CALIBRATED = "calibrated_once"
        private const val KEY_ONBOARDED = "onboarded"
        private const val KEY_DISCLAIMER = "disclaimer_accepted"
    }
}
