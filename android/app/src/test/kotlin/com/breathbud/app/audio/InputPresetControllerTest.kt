package com.breathbud.app.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * PRD 7.2 / Oboe issue #1006: Unprocessed -> VoiceRecognition -> Generic, then
 * give up. Pure ladder, so no device is needed.
 */
class InputPresetControllerTest {

    private class Fake {
        var preset = NativeAudioBridge.INPUT_UNPROCESSED
        var silent = 0
        var opens = 0
        var failNext = false

        fun controller(threshold: Int = InputPresetController.SILENT_FRAME_THRESHOLD) =
            InputPresetController(
                reopen = { requested ->
                    opens += 1
                    if (failNext) {
                        NativeAudioBridge.INPUT_FAILED
                    } else {
                        preset = requested
                        requested
                    }
                },
                silentFrames = { silent },
                resetSilence = { silent = 0 },
                thresholdFrames = threshold,
            )
    }

    @Test
    fun `silence below the threshold does nothing`() {
        val fake = Fake()
        val controller = fake.controller()
        controller.reset(NativeAudioBridge.INPUT_UNPROCESSED)
        fake.silent = 24
        assertEquals(InputPresetController.Action.NONE, controller.poll())
        assertEquals(0, fake.opens)
    }

    @Test
    fun `unprocessed silence falls back to voice recognition then generic`() {
        val fake = Fake()
        val controller = fake.controller()
        controller.reset(NativeAudioBridge.INPUT_UNPROCESSED)

        fake.silent = 25
        assertEquals(InputPresetController.Action.REOPENED, controller.poll())
        assertEquals(NativeAudioBridge.INPUT_VOICE_RECOGNITION, controller.currentPreset)
        assertEquals(NativeAudioBridge.INPUT_VOICE_RECOGNITION, fake.preset)
        assertEquals(1, controller.reopenCount)

        fake.silent = 25
        assertEquals(InputPresetController.Action.REOPENED, controller.poll())
        assertEquals(NativeAudioBridge.INPUT_GENERIC, controller.currentPreset)
        assertEquals(2, controller.reopenCount)

        fake.silent = 25
        assertEquals(InputPresetController.Action.EXHAUSTED, controller.poll())
        assertTrue(controller.exhausted)
        assertEquals(2, fake.opens)
    }

    @Test
    fun `a refused preset walks down the ladder immediately`() {
        val fake = Fake()
        fake.failNext = true
        val controller = fake.controller()
        controller.reset(NativeAudioBridge.INPUT_UNPROCESSED)
        fake.silent = 25
        // The requested VoiceRecognition failed to open, so the controller retries
        // Generic in the same poll rather than waiting another 500 ms.
        assertEquals(InputPresetController.Action.EXHAUSTED, controller.poll())
        assertEquals(2, fake.opens)
        assertTrue(controller.exhausted)
    }

    @Test
    fun `label matches the preset actually opened`() {
        val fake = Fake()
        fake.preset = NativeAudioBridge.INPUT_GENERIC
        val controller = fake.controller()
        controller.reset(NativeAudioBridge.INPUT_GENERIC)
        assertEquals("GENERIC", controller.label)
    }
}
