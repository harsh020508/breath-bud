package com.breathbud.app.audio

import android.media.AudioDeviceInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AudioRoutePolicyTest {
    @Test
    fun `bluetooth and headset outputs produce a disconnect warning`() {
        assertEquals(
            AudioRoutePolicy.BLUETOOTH_WARNING,
            AudioRoutePolicy.externalWarning(
                intArrayOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP),
            ),
        )
        assertEquals(
            AudioRoutePolicy.HEADSET_WARNING,
            AudioRoutePolicy.externalWarning(
                intArrayOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_WIRED_HEADPHONES),
            ),
        )
        assertNull(
            AudioRoutePolicy.externalWarning(
                intArrayOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE),
            ),
        )
    }
}
