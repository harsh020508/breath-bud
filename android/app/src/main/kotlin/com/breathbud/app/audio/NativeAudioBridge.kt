package com.breathbud.app.audio

import android.util.Log
import com.breathbud.app.model.MonitorConfig

/**
 * Typed facade over the two native libraries.
 *
 * `libbreathbud_ffi.so` is the Rust DSP core; `libbreathbud_jni.so` is the thin
 * Oboe/JNI shim. Everything below is either a control-plane call or a polled
 * snapshot copy from the lock-free seqlock in the shim. The audio callback never
 * crosses the JVM, so this class is never touched from a real-time thread.
 *
 * If the native libraries are missing (a JVM unit test or an APK built without
 * running the Rust script) every method degrades to a safe no-op instead of
 * crashing. The app detects that with [isAvailable] and shows a build warning.
 */
object NativeAudioBridge {

    const val ABI_VERSION = 5
    const val INPUT_UNPROCESSED = 0
    const val INPUT_VOICE_RECOGNITION = 1
    const val INPUT_GENERIC = 2
    const val INPUT_FAILED = 3

    private const val TAG = "BreathBudNative"

    @Volatile
    private var loaded: Boolean = false

    @Volatile
    private var loadError: String? = null

    val isAvailable: Boolean get() = ensureLoaded()

    val lastLoadError: String? get() = loadError

    fun ensureLoaded(): Boolean {
        if (loaded) return true
        synchronized(this) {
            if (loaded) return true
            loaded = try {
                runCatching { System.loadLibrary("c++_shared") }
                System.loadLibrary("breathbud_ffi")
                System.loadLibrary("breathbud_jni")
                true
            } catch (t: Throwable) {
                // A build without the Rust step is a hard failure, but it must be
                // a reported failure, never a silent zero-audio night.
                loadError = t.message ?: t::class.java.simpleName
                Log.e(TAG, "native libraries unavailable: $loadError")
                false
            }
            return loaded
        }
    }

    // ---------------------------------------------------------------- control

    fun start(config: MonitorConfig): Boolean {
        if (!ensureLoaded()) return false
        val ok = nativeStart(
            config.mode.wireOrdinal,
            config.ageProfile.wireOrdinal,
            config.bandLowHz,
            config.bandHighHz,
            config.effectiveApneaSec,
            config.cpap,
        )
        if (ok) {
            Log.i(
                TAG,
                "engine started mode=${config.mode.wire} band=${config.bandLowHz.toInt()}-${config.bandHighHz.toInt()}Hz " +
                    "apnea=${config.effectiveApneaSec}s preset=${presetLabel(nativeInputPreset())}",
            )
        }
        return ok
    }

    fun stop() {
        if (loaded) nativeStop()
    }

    fun reconfigureBand(mode: Int, fLowHz: Float, fHighHz: Float): Boolean =
        loaded && nativeReconfigureBand(mode, fLowHz, fHighHz)

    fun isRunning(): Boolean = loaded && nativeIsRunning()

    fun acknowledge() {
        if (loaded) nativeAck()
    }

    fun takePendingEvents(): Int = if (loaded) nativeTakePendingEvents() else 0

    fun setImuVibration(rms: Float) {
        if (loaded) nativeSetImu(rms)
    }

    /** Stage 4 scalar hop. Never accepts a sample buffer. */
    fun setPassive(
        gaspProb: Float,
        gaspEvent: Boolean,
        snoreProb: Float,
        wheezeProb: Float,
        coughProb: Float,
        coughEvent: Boolean,
        speechMusicGate: Boolean,
        snoreDropoutS: Float,
        recoveryGasp: Boolean,
        cpapLeak: Boolean,
        hearWheeze: Float,
        hasHearWheeze: Boolean,
    ) {
        if (!loaded) return
        nativeSetPassive(
            gaspProb, gaspEvent, snoreProb, wheezeProb, coughProb, coughEvent,
            speechMusicGate, snoreDropoutS, recoveryGasp, cpapLeak, hearWheeze, hasHearWheeze,
        )
    }

    // ---------------------------------------------------------------- polling

    fun copyTelemetry(out: FloatArray): Int =
        if (loaded) nativeCopyTelemetry(out) else 0

    fun copyWaterfall(out: FloatArray): Int =
        if (loaded) nativeCopyWaterfall(out) else 0

    fun copyWaveform(out: FloatArray): Int =
        if (loaded) nativeCopyWaveform(out) else 0

    fun readPassive(out: FloatArray, offset: Int, count: Int): Int =
        if (loaded) nativeReadPassive(out, offset, count) else 0

    fun passiveDropped(): Int = if (loaded) nativePassiveDropped() else 0

    fun passiveCapacity(): Int = if (loaded) nativePassiveCapacity() else 32_768

    // ----------------------------------------------------------- health probes

    fun silentFrames(): Int = if (loaded) nativeSilentFrames() else 0
    fun resetSilence() {
        if (loaded) nativeResetSilence()
    }
    fun reopenInput(preset: Int): Int = if (loaded) nativeReopenInput(preset) else INPUT_FAILED
    fun inputPreset(): Int = if (loaded) nativeInputPreset() else INPUT_FAILED
    fun sampleRate(): Int = if (loaded) nativeSampleRate() else 0
    fun streamFault(): Boolean = loaded && nativeStreamFault()
    fun clearStreamFault() {
        if (loaded) nativeClearStreamFault()
    }
    fun underruns(): Int = if (loaded) nativeUnderruns() else 0
    fun framesProcessed(): Double = if (loaded) nativeFramesProcessed() else 0.0
    fun rxRms(): Float = if (loaded) nativeRxRms() else 0f
    fun frameN(): Int = if (loaded) nativeFrameN() else 1024
    fun telemetryLen(): Int = if (loaded) nativeTelemetryLen() else 40
    fun waterfallLen(): Int = if (loaded) nativeWaterfallLen() else 512
    fun waveformLen(): Int = if (loaded) nativeWaveformLen() else 256
    fun abiVersion(): Int = if (loaded) nativeAbiVersion() else 0

    fun presetLabel(preset: Int): String = when (preset) {
        INPUT_UNPROCESSED -> "UNPROCESSED"
        INPUT_VOICE_RECOGNITION -> "VOICE_RECOGNITION"
        INPUT_GENERIC -> "GENERIC"
        else -> "FAILED"
    }

    // ------------------------------------------------------------------ native

    private external fun nativeStart(
        mode: Int,
        age: Int,
        fLowHz: Float,
        fHighHz: Float,
        apneaSec: Float,
        cpap: Boolean,
    ): Boolean

    private external fun nativeStop()
    private external fun nativeReconfigureBand(mode: Int, fLowHz: Float, fHighHz: Float): Boolean
    private external fun nativeIsRunning(): Boolean
    private external fun nativeReopenInput(presetIndex: Int): Int
    private external fun nativeInputPreset(): Int
    private external fun nativeSampleRate(): Int
    private external fun nativeSilentFrames(): Int
    private external fun nativeResetSilence()
    private external fun nativeStreamFault(): Boolean
    private external fun nativeClearStreamFault()
    private external fun nativeUnderruns(): Int
    private external fun nativeFramesProcessed(): Double
    private external fun nativeRxRms(): Float
    private external fun nativeSetPassive(
        gaspProb: Float,
        gaspEvent: Boolean,
        snoreProb: Float,
        wheezeProb: Float,
        coughProb: Float,
        coughEvent: Boolean,
        speechMusicGate: Boolean,
        snoreDropoutS: Float,
        recoveryGasp: Boolean,
        cpapLeak: Boolean,
        hearWheeze: Float,
        hasHearWheeze: Boolean,
    )

    private external fun nativeSetImu(rms: Float)
    private external fun nativeAck()
    private external fun nativeTakePendingEvents(): Int
    private external fun nativeCopyTelemetry(out: FloatArray): Int
    private external fun nativeCopyWaterfall(out: FloatArray): Int
    private external fun nativeCopyWaveform(out: FloatArray): Int
    private external fun nativeReadPassive(out: FloatArray, offset: Int, count: Int): Int
    private external fun nativePassiveDropped(): Int
    private external fun nativePassiveCapacity(): Int
    private external fun nativeAbiVersion(): Int
    private external fun nativeFrameN(): Int
    private external fun nativeTelemetryLen(): Int
    private external fun nativeWaterfallLen(): Int
    private external fun nativeWaveformLen(): Int
}
