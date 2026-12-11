package com.breathbud.app.escalation

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.telephony.SmsManager
import android.util.Log

/**
 * Offline Tier 3: an `SmsManager` message to the caregiver phone(s) when the
 * Worker and ntfy are unreachable. `SEND_SMS` is an optional permission, so the
 * sender is a no-op (and reports why) instead of throwing when it is missing.
 */
class SmsSender(private val context: Context) {

    fun available(): Boolean =
        context.checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED &&
            context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)

    /** Returns the number of recipients that accepted the message. */
    fun sendAll(phones: List<String>, text: String): Int {
        if (!available()) {
            Log.i(TAG, "SMS unavailable (permission or telephony); local siren continues.")
            return 0
        }
        val manager = context.getSystemService(SmsManager::class.java) ?: return 0
        val parts = manager.divideMessage(text)
        var sent = 0
        for (phone in phones.map { it.trim() }.filter { it.isNotBlank() }.distinct()) {
            runCatching {
                manager.sendMultipartTextMessage(phone, null, parts, null, null)
                sent += 1
            }.onFailure { Log.w(TAG, "SMS to $phone failed: ${it.message}") }
        }
        return sent
    }

    companion object {
        private const val TAG = "BreathBudSms"
        const val MAX_CHARS = 480
    }
}
