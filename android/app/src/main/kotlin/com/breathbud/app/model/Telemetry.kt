package com.breathbud.app.model

/**
 * The six-state bedside sentinel, mirroring `breathbud_core::SentinelState`
 * exactly. The ABI sends the ordinal; [fromValue] is the only place that ordinal
 * is interpreted in Kotlin.
 */
enum class SentinelState(val wire: String) {
    CALIBRATING("CALIBRATING"),
    MONITORING("MONITORING"),
    MOTION_PAUSE("MOTION_PAUSE"),
    BED_EMPTY("BED_EMPTY"),
    SENSOR_FAULT("SENSOR_FAULT"),
    TIERED_ESCALATION("TIERED_ESCALATION");

    val isEscalating: Boolean get() = this == TIERED_ESCALATION

    companion object {
        fun fromValue(v: Int): SentinelState = entries.getOrElse(v) { CALIBRATING }
    }
}

/** `breathbud_core::FaultCode` order: None, Muted, Occluded, Route, Imu, LowQuality. */
enum class FaultCode(val wire: String) {
    NONE("NONE"),
    MUTED("MUTED"),
    OCCLUDED("OCCLUDED"),
    ROUTE("ROUTE"),
    IMU("IMU"),
    LOW_SQI("LOW_SQI");

    val isFault: Boolean get() = this != NONE

    companion object {
        fun fromValue(v: Int): FaultCode = entries.getOrElse(v) { NONE }
    }
}

/** `breathbud_core::Event` order, used only for the on-device event log. */
enum class SentinelEvent(val wire: String) {
    NONE("-"),
    CALIBRATED("CALIBRATED"),
    MONITORING("MONITORING"),
    MOTION_PAUSE("MOTION_PAUSE"),
    BED_EMPTY("BED_EMPTY"),
    RETURNED_TO_BED("RETURNED"),
    FALL_CHECK_DUE("FALL_CHECK"),
    TIER1("TIER1"),
    TIER2("TIER2"),
    TIER3("TIER3"),
    CANCELED("CANCELED"),
    FAULT_ENTERED("FAULT"),
    FAULT_CLEARED("FAULT_CLEARED"),
    OSA_EVENT("OSA_EVENT"),
    ASTHMA_ALERT("ASTHMA"),
    AGONAL_BYPASS("AGONAL_BYPASS"),
    CPAP_LEAK("CPAP_LEAK");

    companion object {
        fun fromValue(v: Int): SentinelEvent = entries.getOrElse(v) { NONE }
    }
}

/**
 * One frame of the fixed 40-float telemetry block. Index constants mirror
 * `crates/breathbud-ffi/src/lib.rs` and `include/breathbud_ffi.h`; do not reorder.
 */
object TelemetryIndex {
    const val FRAME = 0
    const val STATE = 1
    const val EVENT = 2
    const val FAULT = 3
    const val TIER = 4
    const val SQI = 5
    const val SNR_DB = 6
    const val BPM = 7
    const val BREATH_INTERVALS = 8
    const val DISPLACEMENT_MM = 9
    const val TIDAL_PCT = 10
    const val HILBERT = 11
    const val PARADOX_CORR = 12
    const val PARADOXICAL = 13
    const val HYPOPNEA = 14
    const val AGONAL = 15
    const val APNEA_S = 16
    const val MOTION_MM_S = 17
    const val LOCKED_RANGE_CM = 18
    const val LOCKED_BIN = 19
    const val LOCKED = 20
    const val K0_BIN = 21
    const val K0_LEVEL_DB = 22
    const val K0_CAL_DB = 23
    const val K0_JITTER = 24
    const val NEAR_DB = 25
    const val FAR_DB = 26
    const val NEAR_CAL_DB = 27
    const val FAR_CAL_DB = 28
    const val BCG = 29
    const val COUGH_COUNT = 30
    const val BG_DELTA = 31
    const val BODY_PRESENT = 32
    const val P2P_MM = 33
    const val ARC_X = 34
    const val ARC_Y = 35
    const val ARC_RADIUS = 36
    const val ARC_RMS = 37
    const val ARC_CONVERGED = 38
    const val FRAME_RATE_HZ = 39
    const val LENGTH = 40
}

/** Immutable scalar slice of one frame, ~25 Hz local UI payload of PRD 11.1. */
data class TelemetrySnapshot(
    val frame: Long = 0,
    val state: SentinelState = SentinelState.CALIBRATING,
    val event: SentinelEvent = SentinelEvent.NONE,
    val fault: FaultCode = FaultCode.NONE,
    val tier: Int = 0,
    val sqi: Int = 0,
    val snrDb: Float = 0f,
    val bpm: Float = 0f,
    val breathIntervals: Int = 0,
    val displacementMm: Float = 0f,
    val tidalPct: Float = 0f,
    val hilbertInstability: Float = 0f,
    val paradoxCorr: Float = 0f,
    val paradoxical: Boolean = false,
    val hypopnea: Boolean = false,
    val agonal: Boolean = false,
    val apneaS: Float = 0f,
    val motionMmS: Float = 0f,
    val lockedRangeCm: Float = 0f,
    val lockedBin: Int = 0,
    val locked: Boolean = false,
    val k0Bin: Int = 0,
    val k0LevelDb: Float = 0f,
    val k0CalDb: Float = 0f,
    val k0Jitter: Float = 0f,
    val nearDb: Float = 0f,
    val farDb: Float = 0f,
    val bcgPresent: Boolean = false,
    val coughCount: Int = 0,
    val bgDelta: Float = 0f,
    val bodyPresent: Boolean = false,
    val p2pMm: Float = 0f,
    val arcX: Float = 0f,
    val arcY: Float = 0f,
    val arcRadius: Float = 0f,
    val arcRms: Float = 0f,
    val arcConverged: Boolean = false,
    val frameRateHz: Float = 0f,
) {
    val isAlarming: Boolean get() = tier > 0 || state == SentinelState.TIERED_ESCALATION

    companion object {
        /** Parse the ABI block. Out-of-range ordinals degrade to safe defaults. */
        fun fromFloats(v: FloatArray): TelemetrySnapshot {
            if (v.size < TelemetryIndex.LENGTH) return TelemetrySnapshot()
            fun f(i: Int) = if (v[i].isFinite()) v[i] else 0f
            fun b(i: Int) = v[i] != 0f
            return TelemetrySnapshot(
                frame = f(TelemetryIndex.FRAME).toLong(),
                state = SentinelState.fromValue(f(TelemetryIndex.STATE).toInt()),
                event = SentinelEvent.fromValue(f(TelemetryIndex.EVENT).toInt()),
                fault = FaultCode.fromValue(f(TelemetryIndex.FAULT).toInt()),
                tier = f(TelemetryIndex.TIER).toInt(),
                sqi = f(TelemetryIndex.SQI).toInt(),
                snrDb = f(TelemetryIndex.SNR_DB),
                bpm = f(TelemetryIndex.BPM),
                breathIntervals = f(TelemetryIndex.BREATH_INTERVALS).toInt(),
                displacementMm = f(TelemetryIndex.DISPLACEMENT_MM),
                tidalPct = f(TelemetryIndex.TIDAL_PCT),
                hilbertInstability = f(TelemetryIndex.HILBERT),
                paradoxCorr = f(TelemetryIndex.PARADOX_CORR),
                paradoxical = b(TelemetryIndex.PARADOXICAL),
                hypopnea = b(TelemetryIndex.HYPOPNEA),
                agonal = b(TelemetryIndex.AGONAL),
                apneaS = f(TelemetryIndex.APNEA_S),
                motionMmS = f(TelemetryIndex.MOTION_MM_S),
                lockedRangeCm = f(TelemetryIndex.LOCKED_RANGE_CM),
                lockedBin = f(TelemetryIndex.LOCKED_BIN).toInt(),
                locked = b(TelemetryIndex.LOCKED),
                k0Bin = f(TelemetryIndex.K0_BIN).toInt(),
                k0LevelDb = f(TelemetryIndex.K0_LEVEL_DB),
                k0CalDb = f(TelemetryIndex.K0_CAL_DB),
                k0Jitter = f(TelemetryIndex.K0_JITTER),
                nearDb = f(TelemetryIndex.NEAR_DB),
                farDb = f(TelemetryIndex.FAR_DB),
                bcgPresent = b(TelemetryIndex.BCG),
                coughCount = f(TelemetryIndex.COUGH_COUNT).toInt(),
                bgDelta = f(TelemetryIndex.BG_DELTA),
                bodyPresent = b(TelemetryIndex.BODY_PRESENT),
                p2pMm = f(TelemetryIndex.P2P_MM),
                arcX = f(TelemetryIndex.ARC_X),
                arcY = f(TelemetryIndex.ARC_Y),
                arcRadius = f(TelemetryIndex.ARC_RADIUS),
                arcRms = f(TelemetryIndex.ARC_RMS),
                arcConverged = b(TelemetryIndex.ARC_CONVERGED),
                frameRateHz = f(TelemetryIndex.FRAME_RATE_HZ),
            )
        }
    }
}

/** Scalar passive-bioacoustics results. Raw audio never reaches this class. */
data class PassiveSnapshot(
    val gaspProb: Float = 0f,
    val gaspEvent: Boolean = false,
    val snoreProb: Float = 0f,
    val wheezeProb: Float = 0f,
    val coughProb: Float = 0f,
    val coughEvent: Boolean = false,
    val speechMusicGate: Boolean = false,
    val snoreDropoutS: Float = 0f,
    val recoveryGasp: Boolean = false,
    val cpapLeak: Boolean = false,
    val hearVerifiedWheeze: Float? = null,
    val osaEvent: Boolean = false,
    val o2Masked: Int = 0,
    val yamnetReady: Boolean = false,
    val yamnetTop: String = "none",
    val hearState: String = "off",
)

enum class EmitterMode(val wire: String, val wireOrdinal: Int) {
    LUCKY_CHIRP("LUCKY_CHIRP", 0),
    WHITE_NOISE("WHITE_NOISE", 1),
}

enum class AgeProfile(val wireOrdinal: Int) {
    ADULT(0),
    CHILD(1),
    INFANT(2),
}

/** Everything the engine needs at start; persisted without any audio. */
data class MonitorConfig(
    val demo: Boolean = false,
    val cpap: Boolean = false,
    val hearingAid: Boolean = false,
    val whiteNoise: Boolean = false,
    val ageProfile: AgeProfile = AgeProfile.ADULT,
    val mode: EmitterMode = EmitterMode.LUCKY_CHIRP,
    val bandLowHz: Float = 18_200f,
    val bandHighHz: Float = 20_500f,
    val apneaSec: Float = 15f,
) {
    /** Rust selects its demo ladder when apneaThresholdSec <= 12 (see EngineConfig::demo). */
    val effectiveApneaSec: Float get() = if (demo) 12f else apneaSec

    fun withBand(low: Float, high: Float, mode: EmitterMode): MonitorConfig =
        copy(bandLowHz = low, bandHighHz = high, mode = mode)
}

/** A line in the on-device event log. Scalar text only, never audio. */
data class LogLine(val atMs: Long, val text: String)
