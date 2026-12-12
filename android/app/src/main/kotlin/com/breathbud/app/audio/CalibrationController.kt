package com.breathbud.app.audio

import com.breathbud.app.model.AgeProfile
import com.breathbud.app.model.MonitorConfig

data class CalibrationProgress(
    val slot: Int,
    val total: Int,
    val centreHz: Float,
    val phase: String,
    val bestSnrDb: Float,
)

/**
 * Drives the 3 s startup sweep and the 500 ms listen-before-talk check.
 *
 * The stream control lives behind two suspend lambdas so this class is pure
 * orchestration: the service supplies the real Oboe restart + telemetry average,
 * the unit test supplies a fake. Nothing here touches audio directly.
 */
class CalibrationController(
    private val measureSlot: suspend (BandCandidate) -> BandMeasurement,
    private val measureLbt: suspend (BandCandidate) -> Pair<Float, Int>,
    private val onProgress: (CalibrationProgress) -> Unit = {},
) {
    suspend fun run(
        profile: MonitorConfig,
        // The plan is rate-dependent: a 44.1 kHz HAL caps at 19.5 kHz.
        candidates: List<BandCandidate> = SonarBandPlanner.candidates(),
    ): CalibrationResult {
        if (profile.whiteNoise || profile.hearingAid || profile.ageProfile != AgeProfile.ADULT) {
            val modeB = SonarBandPlanner.modeB()
            onProgress(
                CalibrationProgress(
                    slot = 1,
                    total = 1,
                    centreHz = modeB.centreHz,
                    phase = "MODE_B",
                    bestSnrDb = 0f,
                ),
            )
            val (snr, sqi) = measureLbt(modeB)
            return CalibrationResult(
                config = profile.withBand(modeB.lowHz, modeB.highHz, modeB.mode),
                measurements = emptyList(),
                chosen = modeB,
                modeB = true,
                lbtPassed = SonarBandPlanner.lbtPassed(snr, sqi),
                lbtSqi = sqi,
            )
        }
        val measurements = ArrayList<BandMeasurement>(candidates.size)
        var bestSnr = Float.NEGATIVE_INFINITY

        candidates.forEachIndexed { index, candidate ->
            onProgress(
                CalibrationProgress(
                    slot = index + 1,
                    total = candidates.size,
                    centreHz = candidate.centreHz,
                    phase = "SWEEP",
                    bestSnrDb = bestSnr,
                ),
            )
            val measurement = measureSlot(candidate)
            measurements += measurement
            if (measurement.snrDb > bestSnr) bestSnr = measurement.snrDb
        }

        val best = SonarBandPlanner.pick(measurements)
        if (best == null) {
            // Mode B: the room or the microphone cannot support the ultrasonic
            // band, so fall back to 6-16 kHz white noise (PRD 5.1).
            val modeB = SonarBandPlanner.modeB()
            onProgress(
                CalibrationProgress(
                    slot = candidates.size,
                    total = candidates.size,
                    centreHz = modeB.centreHz,
                    phase = "MODE_B",
                    bestSnrDb = bestSnr,
                ),
            )
            val (snr, sqi) = measureLbt(modeB)
            return CalibrationResult(
                config = profile.withBand(modeB.lowHz, modeB.highHz, modeB.mode),
                measurements = measurements,
                chosen = modeB,
                modeB = true,
                lbtPassed = SonarBandPlanner.lbtPassed(snr, sqi),
                lbtSqi = sqi,
            )
        }

        onProgress(
            CalibrationProgress(
                slot = candidates.size,
                total = candidates.size,
                centreHz = best.candidate.centreHz,
                phase = "LBT",
                bestSnrDb = best.snrDb,
            ),
        )
        val (snr, sqi) = measureLbt(best.candidate)
        return CalibrationResult(
            config = profile.withBand(best.candidate.lowHz, best.candidate.highHz, best.candidate.mode),
            measurements = measurements,
            chosen = best.candidate,
            modeB = false,
            lbtPassed = SonarBandPlanner.lbtPassed(snr, sqi),
            lbtSqi = sqi,
        )
    }
}
