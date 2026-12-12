package com.breathbud.app.state

import com.breathbud.app.cloud.OvernightSummary
import com.breathbud.app.model.LogLine
import com.breathbud.app.model.MonitorConfig
import com.breathbud.app.model.PassiveSnapshot
import com.breathbud.app.model.TelemetrySnapshot
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

enum class Phase { IDLE, CALIBRATING, MONITORING, PAUSED, STOPPED }

data class CalibrationUi(
    val running: Boolean = false,
    val slot: Int = 0,
    val total: Int = 11,
    val centreHz: Float = 0f,
    val phase: String = "",
    val bestSnrDb: Float = 0f,
    val verdict: String? = null,
    val done: Boolean = false,
    val modeB: Boolean = false,
)

/**
 * One immutable UI snapshot. Compose only ever reads this; the audio thread never
 * touches it. Fields are scalars, plus the three preallocated chart arrays that
 * are copied out of the native seqlock at ~25 Hz.
 */
data class MonitorUiState(
    val phase: Phase = Phase.IDLE,
    val config: MonitorConfig = MonitorConfig(),
    val telemetry: TelemetrySnapshot = TelemetrySnapshot(),
    val passive: PassiveSnapshot = PassiveSnapshot(),
    val calibration: CalibrationUi = CalibrationUi(),
    val preset: String = "UNPROCESSED",
    val sampleRate: Int = 0,
    val underruns: Int = 0,
    val droppedPassive: Int = 0,
    val framesProcessed: Double = 0.0,
    val imuRms: Float = 0f,
    val imuRateHz: Float = 0f,
    val sensorFault: Boolean = false,
    val escalationActive: Boolean = false,
    val acknowledged: Boolean = false,
    val statusLine: String = "Idle",
    val eventLog: List<LogLine> = emptyList(),
    val pairCode: String = "",
    val sessionId: String = "",
    val shareToken: String = "",
    val nightStartedAtMs: Long = 0L,
    val summary: OvernightSummary? = null,
    val cloudState: String = "local",
    val nativeAvailable: Boolean = true,
    val lastError: String? = null,
    /** Set by a notification tap; Compose routes it to the dashboard once. */
    val alertRequested: Boolean = false,
    val waterfall: FloatArray = FloatArray(0),
    val waveform: FloatArray = FloatArray(0),
    val paused: Boolean = false,
) {
    val isAlarming: Boolean get() = escalationActive || telemetry.tier > 0
    val sqi: Int get() = telemetry.sqi
}

/**
 * Process-wide UI store. The foreground service owns the truth; Compose collects
 * this flow. A singleton avoids a binder and keeps the night clock alive while the
 * activity is recreated (rotation, lock screen).
 */
object MonitorStore {
    private val _state = MutableStateFlow(MonitorUiState())
    val state: StateFlow<MonitorUiState> = _state.asStateFlow()

    fun update(block: (MonitorUiState) -> MonitorUiState) = _state.update(block)

    fun log(text: String, atMs: Long = System.currentTimeMillis()) {
        _state.update { current ->
            val line = LogLine(atMs, text)
            val next = (current.eventLog + line).takeLast(200)
            current.copy(eventLog = next)
        }
    }

    fun requestAlert() {
        _state.update { it.copy(alertRequested = true) }
    }

    fun consumeAlert() {
        _state.update { it.copy(alertRequested = false) }
    }

    fun reset() {
        _state.value = MonitorUiState()
    }

    /** Keeps the largest |value| of a chart row for a stable scale. */
    fun peak(values: FloatArray): Float {
        var peak = 1e-9f
        for (v in values) {
            val a = if (v < 0f) -v else v
            if (a > peak) peak = a
        }
        return peak
    }
}
