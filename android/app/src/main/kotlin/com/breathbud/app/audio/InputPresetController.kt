package com.breathbud.app.audio

/**
 * OEM `InputPreset::Unprocessed` silence fallback (PRD 7.2, Oboe issue #1006).
 *
 * Some Samsung/Xiaomi/Motorola HALs hand back all-zero frames when the hotword
 * detector owns the unprocessed source. The shim counts consecutive audio frames
 * whose RMS is below 1e-6. After 25 of them (25 * 21.3 ms ~= 0.53 s, matching the
 * PRD's 500 ms window) this controller asks the native engine to tear the input
 * stream down and reopen it with the next preset:
 *
 *   Unprocessed -> VoiceRecognition -> Generic -> give up (SENSOR_FAULT)
 *
 * It is a plain state machine so the ladder is unit tested on the JVM; the
 * native side only performs the stream reopen and reports the preset it got.
 */
class InputPresetController(
    private val reopen: (Int) -> Int,
    private val silentFrames: () -> Int,
    private val resetSilence: () -> Unit,
    private val thresholdFrames: Int = SILENT_FRAME_THRESHOLD,
) {
    enum class Action { NONE, REOPENED, EXHAUSTED }

    var currentPreset: Int = NativeAudioBridge.INPUT_UNPROCESSED
        private set

    var reopenCount: Int = 0
        private set

    var exhausted: Boolean = false
        private set

    /** Label of the preset the shim actually opened, for the dashboard badge. */
    val label: String get() = NativeAudioBridge.presetLabel(currentPreset)

    fun reset(startPreset: Int = NativeAudioBridge.INPUT_UNPROCESSED) {
        currentPreset = startPreset
        reopenCount = 0
        exhausted = false
    }

    /** Called at the 25 Hz telemetry poll. */
    fun poll(): Action {
        if (exhausted) return Action.EXHAUSTED
        if (silentFrames() < thresholdFrames) return Action.NONE

        // Walk the ladder in one poll. A refused preset must not cost another
        // 500 ms of silence, so keep descending until one opens or we run out.
        while (true) {
            val next = when (currentPreset) {
                NativeAudioBridge.INPUT_UNPROCESSED -> NativeAudioBridge.INPUT_VOICE_RECOGNITION
                NativeAudioBridge.INPUT_VOICE_RECOGNITION -> NativeAudioBridge.INPUT_GENERIC
                else -> NativeAudioBridge.INPUT_FAILED
            }
            if (next == NativeAudioBridge.INPUT_FAILED) {
                exhausted = true
                return Action.EXHAUSTED
            }

            // The reopen call blocks for a stream teardown; it happens on the poll
            // coroutine, never on the audio thread.
            val opened = reopen(next)
            reopenCount += 1
            if (opened >= 0 && opened != NativeAudioBridge.INPUT_FAILED) {
                currentPreset = opened
                exhausted = false
                resetSilence()
                return Action.REOPENED
            }
            // The requested preset itself failed to open; try the next rung now.
            currentPreset = next
        }
    }

    companion object {
        const val SILENT_FRAME_THRESHOLD = 25
        const val SILENCE_RMS = 1e-6f
    }
}
