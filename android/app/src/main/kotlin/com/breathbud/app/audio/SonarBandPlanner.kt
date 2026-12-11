package com.breathbud.app.audio

import com.breathbud.app.model.EmitterMode
import kotlin.math.max
import kotlin.math.min

/** One transmitter band the startup sweep tries. */
data class BandCandidate(
    val lowHz: Float,
    val highHz: Float,
    val mode: EmitterMode,
) {
    val centreHz: Float get() = (lowHz + highHz) * 0.5f
    val widthHz: Float get() = highHz - lowHz
}

/** Mean of one 272 ms sweep slot. */
data class BandMeasurement(
    val candidate: BandCandidate,
    val snrDb: Float,
    val sqi: Int,
    val frames: Int,
) {
    val usable: Boolean get() = frames > 0 && snrDb >= SonarBandPlanner.MIN_SNR_DB
}

data class CalibrationResult(
    val config: com.breathbud.app.model.MonitorConfig,
    val measurements: List<BandMeasurement>,
    val chosen: BandCandidate,
    val modeB: Boolean,
    val lbtPassed: Boolean,
    val lbtSqi: Int,
) {
    val verdict: String
        get() = when {
            !lbtPassed -> "Band ${chosen.lowHz.toInt()}-${chosen.highHz.toInt()} Hz is congested. Recalibrate."
            modeB -> "Mode B white-noise ${chosen.lowHz.toInt()}-${chosen.highHz.toInt()} Hz"
            else -> "Locked ${chosen.lowHz.toInt()}-${chosen.highHz.toInt()} Hz at ${chosen.centreHz.toInt()} Hz"
        }
}

/**
 * PRD 5.2 startup plan: a 3 s sweep across 16.5-21.5 kHz in 500 Hz steps, a
 * 2.0-2.5 kHz transmitter band around the winner, then a 500 ms listen-before-talk
 * check. If no slot reaches 15 dB SNR the caller falls back to Mode B, the
 * 6-16 kHz white-noise emitter that budget microphones actually reproduce.
 *
 * Pure data and pure functions so the sweep plan is unit tested without Oboe.
 */
object SonarBandPlanner {
    const val SWEEP_LOW_HZ = 16_500f
    const val SWEEP_HIGH_HZ = 21_500f
    const val SWEEP_STEP_HZ = 500f
    const val TARGET_WIDTH_HZ = 2_000f
    const val SLOT_MS = 272L
    const val LBT_MS = 500L
    const val MIN_SNR_DB = 15f
    const val MIN_SQI = 50
    const val MODE_B_LOW_HZ = 6_000f
    const val MODE_B_HIGH_HZ = 16_000f

    /** 11 centres from 16.5 to 21.5 kHz inclusive: 11 * 272 ms ~= 3.0 s. */
    fun sweepCentres(): FloatArray {
        val count = ((SWEEP_HIGH_HZ - SWEEP_LOW_HZ) / SWEEP_STEP_HZ).toInt() + 1
        return FloatArray(count) { SWEEP_LOW_HZ + it * SWEEP_STEP_HZ }
    }

    /**
     * Clamp the target 2 kHz band inside the legal sweep and below 22 kHz. Edge
     * centres keep a narrower band rather than emitting outside 16.5-21.5 kHz.
     */
    fun bandForCentre(centreHz: Float): Pair<Float, Float> {
        val half = TARGET_WIDTH_HZ * 0.5f
        val low = max(SWEEP_LOW_HZ, centreHz - half)
        val high = min(SWEEP_HIGH_HZ, centreHz + half)
        return low to high
    }

    fun candidates(): List<BandCandidate> = sweepCentres().map { centre ->
        val (low, high) = bandForCentre(centre)
        BandCandidate(low, high, EmitterMode.LUCKY_CHIRP)
    }

    fun modeB(): BandCandidate =
        BandCandidate(MODE_B_LOW_HZ, MODE_B_HIGH_HZ, EmitterMode.WHITE_NOISE)

    /** Highest SNR, then highest SQI; null when every slot was unusable. */
    fun pick(measurements: List<BandMeasurement>): BandMeasurement? =
        measurements
            .filter { it.usable && it.sqi >= MIN_SQI }
            .maxWithOrNull(compareBy<BandMeasurement>({ it.snrDb }, { it.sqi }))

    fun lbtPassed(snrDb: Float, sqi: Int): Boolean = snrDb >= MIN_SNR_DB && sqi >= MIN_SQI
}
