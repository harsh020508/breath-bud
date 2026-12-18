package com.breathbud.app.audio

import android.media.AudioDeviceInfo
import android.media.AudioManager

/**
 * Output-route check mirroring the web guard: browsers/Android do not expose a
 * reliable "active sink" for a plain media stream, so we list connected outputs
 * and warn when a Bluetooth or headset device is present. Android also has no
 * per-app "force speaker" for USAGE_MEDIA; the runtime requests the built-in
 * speaker via `setSpeakerphoneOn(true)` and logs this warning.
 */
object AudioRoutePolicy {
    const val BLUETOOTH_WARNING =
        "A Bluetooth audio device is connected. Disconnect it for speaker output."
    const val HEADSET_WARNING =
        "A headset is connected. Disconnect it for speaker output."

    /** Returns a warning for connected external outputs, or null when only the speaker is listed. */
    fun externalWarning(types: IntArray): String? {
        val bluetooth = setOf(
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_BLE_SPEAKER,
            AudioDeviceInfo.TYPE_BLE_BROADCAST,
        )
        val wired = setOf(
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_USB_DEVICE,
        )
        if (types.any { it in bluetooth }) return BLUETOOTH_WARNING
        if (types.any { it in wired }) return HEADSET_WARNING
        return null
    }

    fun connectedWarning(audioManager: AudioManager): String? {
        val types = runCatching {
            audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }.toIntArray()
        }.getOrDefault(IntArray(0))
        return externalWarning(types)
    }
}
