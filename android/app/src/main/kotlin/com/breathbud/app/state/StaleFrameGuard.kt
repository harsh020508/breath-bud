package com.breathbud.app.state

/**
 * Detects a wedged audio HAL: `TelemetrySnapshot.frame` advances ~47 Hz while
 * the stream is live. If it stops changing for longer than [timeoutMs], the
 * runtime logs SENSOR_FAULT and runs the input-reopen path.
 */
class StaleFrameGuard(private val timeoutMs: Long = 500L) {
    private var lastFrame: Long = -1L
    private var changedAtMs: Long = 0L

    fun reset() {
        lastFrame = -1L
        changedAtMs = 0L
    }

    /** Returns true once per stall window when the same frame repeats past the timeout. */
    fun observe(frame: Long, nowMs: Long): Boolean {
        if (frame != lastFrame) {
            lastFrame = frame
            changedAtMs = nowMs
            return false
        }
        if (changedAtMs > 0L && nowMs - changedAtMs > timeoutMs) {
            changedAtMs = nowMs
            return true
        }
        return false
    }
}
