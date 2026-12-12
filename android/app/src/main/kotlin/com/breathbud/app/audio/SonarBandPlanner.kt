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
    /** Narrower than this and the slot is a sliver of the band, not a carrier test. */
    const val MIN_WIDTH_HZ = 1_000f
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
     * Highest carrier a HAL at `sampleRate` can actually emit.
     *
     * Mirrors `OboeEngine::adaptBandForRate`: below 46 kHz the engine caps the
     * chirp at 19.5 kHz (or `0.45 * rate`, whichever is lower). Keeping the plan
     * and the engine in lockstep stops several sweep slots from collapsing onto
     * the same emitted band while still being reported as different carriers.
     */
    fun maxCarrierHz(sampleRate: Int): Float {
        if (sampleRate <= 0 || sampleRate >= 46_000) return SWEEP_HIGH_HZ
        return min(SWEEP_HIGH_HZ, min(19_500f, sampleRate * 0.45f))
    }

    /**
     * Clamp the target 2 kHz band inside the legal sweep and below the HAL
     * ceiling. Edge centres keep a narrower band rather than emitting outside
     * 16.5-21.5 kHz; centres above the ceiling slide the window down instead of
     * all collapsing onto one band.
     */
    fun bandForCentre(centreHz: Float, sampleRate: Int = 0): Pair<Float, Float> {
        val maxHigh = maxCarrierHz(sampleRate)
        val half = TARGET_WIDTH_HZ * 0.5f
        var low = max(SWEEP_LOW_HZ, centreHz - half)
        var high = min(maxHigh, centreHz + half)
        if (high < low) {
            high = maxHigh
            low = max(SWEEP_LOW_HZ, high - TARGET_WIDTH_HZ)
        }
        return low to high
    }

    fun candidates(sampleRate: Int = 0): List<BandCandidate> {
        val seen = LinkedHashSet<Pair<Float, Float>>()
        val out = ArrayList<BandCandidate>(sweepCentres().size)
        for (centre in sweepCentres()) {
            val (low, high) = bandForCentre(centre, sampleRate)
            if (high - low < MIN_WIDTH_HZ) continue
            // A 44.1 kHz HAL caps at 19.5 kHz, so the top centres would otherwise
            // emit the same band twice and win the sweep with a duplicate.
            if (!seen.add(low to high)) continue
            out += BandCandidate(low, high, EmitterMode.LUCKY_CHIRP)
        }
        return out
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
