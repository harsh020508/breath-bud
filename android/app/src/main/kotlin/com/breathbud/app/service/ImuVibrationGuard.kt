package com.breathbud.app.service

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import kotlin.math.sqrt

/**
 * Pure IMU vibration statistic, testable without Android.
 *
 * The Rust sentinel marks IMU vibration when the chassis RMS exceeds
 * 0.20 m/s² (`BreathBudEngine::imu_bad`). This filter produces the same number
 * from the platform sensor: RMS of the gravity-removed acceleration vector over
 * a ~1 s window. A fixed ring keeps the per-sample path allocation free.
 */
class ImuRmsFilter(private val capacity: Int = 64) {
    private val buffer = FloatArray(capacity)
    private var index = 0
    private var count = 0
    private var sumSq = 0.0

    val samples: Int get() = count

    fun add(x: Float, y: Float, z: Float): Float {
        val sq = x.toDouble() * x + y.toDouble() * y + z.toDouble() * z
        if (count == capacity) {
            val old = buffer[index]
            sumSq -= old.toDouble()
        } else {
            count += 1
        }
        buffer[index] = sq.toFloat()
        sumSq += sq
        index = (index + 1) % capacity
        return rms
    }

    val rms: Float
        get() = if (count == 0) 0f else sqrt(sumSq / count).toFloat()

    val active: Boolean get() = rms > THRESHOLD_MPS2

    fun reset() {
        index = 0
        count = 0
        sumSq = 0.0
        buffer.fill(0f)
    }

    companion object {
        /** Matches `imu_rms > 0.20` in crates/breathbud-core/src/lib.rs. */
        const val THRESHOLD_MPS2 = 0.20f
    }
}

/**
 * Registers the accelerometer and keeps [ImuRmsFilter] current at >= 25 Hz.
 *
 * `TYPE_LINEAR_ACCELERATION` already removes gravity. When a device lacks it,
 * the raw accelerometer is used and gravity is removed with a slow low-pass, so
 * simply holding the phone in bed never registers as vibration.
 */
class ImuVibrationGuard(context: Context) : SensorEventListener {

    private val sensorManager =
        context.applicationContext.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    private val linear = sensorManager.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION)
    private val raw = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
    private val filter = ImuRmsFilter(64)

    private var gravity = FloatArray(3)
    private var startedAtMs = 0L
    private var samplesSeen = 0
    private var registered = false

    var rms: Float = 0f
        private set
    var active: Boolean = false
        private set

    /** Measured delivery rate; the requirement is > 25 Hz. */
    var sampleRateHz: Float = 0f
        private set

    val available: Boolean get() = linear != null || raw != null
    val usingLinear: Boolean get() = linear != null

    fun start(): Boolean {
        if (registered) return true
        val sensor = linear ?: raw ?: return false
        registered = sensorManager.registerListener(this, sensor, SensorManager.SENSOR_DELAY_GAME)
        startedAtMs = System.currentTimeMillis()
        samplesSeen = 0
        filter.reset()
        gravity = FloatArray(3)
        return registered
    }

    fun stop() {
        if (registered) sensorManager.unregisterListener(this)
        registered = false
        filter.reset()
        rms = 0f
        active = false
    }

    override fun onSensorChanged(event: SensorEvent) {
        val v = event.values
        val x: Float
        val y: Float
        val z: Float
        if (event.sensor.type == Sensor.TYPE_LINEAR_ACCELERATION) {
            x = v[0]
            y = v[1]
            z = v[2]
        } else {
            if (samplesSeen == 0) {
                // Seed gravity on first accelerometer sample so gravity doesn't spike linear RMS.
                gravity[0] = v[0]
                gravity[1] = v[1]
                gravity[2] = v[2]
            }
            // Simple gravity tracker: g <- 0.9 g + 0.1 a, linear = a - g.
            gravity[0] = gravity[0] * 0.9f + v[0] * 0.1f
            gravity[1] = gravity[1] * 0.9f + v[1] * 0.1f
            gravity[2] = gravity[2] * 0.9f + v[2] * 0.1f
            x = v[0] - gravity[0]
            y = v[1] - gravity[1]
            z = v[2] - gravity[2]
        }
        rms = filter.add(x, y, z)
        active = filter.active
        samplesSeen += 1
        val elapsed = System.currentTimeMillis() - startedAtMs
        if (elapsed >= 1_000) {
            sampleRateHz = samplesSeen * 1_000f / elapsed
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
}
