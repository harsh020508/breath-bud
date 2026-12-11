package com.breathbud.app.bioacoustics

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * RBJ biquad, transposed direct form II. Ported verbatim from the Stage 4 PWA
 * (`web/src/bioacoustics/prefilter.ts`) so Android and web agree on what a leak
 * or a wheeze looks like.
 */
class Biquad {
    private var b0 = 1.0
    private var b1 = 0.0
    private var b2 = 0.0
    private var a1 = 0.0
    private var a2 = 0.0
    private var x1 = 0.0
    private var x2 = 0.0
    private var y1 = 0.0
    private var y2 = 0.0

    fun setBandpass(freqHz: Double, q: Double, sampleRate: Double) {
        val w0 = 2.0 * PI * min(freqHz, sampleRate * 0.49) / sampleRate
        val alpha = sin(w0) / (2.0 * max(0.05, q))
        val a0 = 1.0 + alpha
        b0 = alpha / a0
        b1 = 0.0
        b2 = -alpha / a0
        a1 = -2.0 * cos(w0) / a0
        a2 = (1.0 - alpha) / a0
        reset()
    }

    fun setBand(lowHz: Double, highHz: Double, sampleRate: Double) {
        val centre = sqrt(lowHz * highHz)
        val q = centre / max(1.0, highHz - lowHz)
        setBandpass(centre, q, sampleRate)
    }

    fun process(x: Double): Double {
        val y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
        x2 = x1
        x1 = x
        y2 = y1
        y1 = y
        return y
    }

    fun reset() {
        x1 = 0.0
        x2 = 0.0
        y1 = 0.0
        y2 = 0.0
    }
}

fun rms(block: FloatArray, length: Int = block.size): Double {
    if (length <= 0) return 0.0
    var acc = 0.0
    for (i in 0 until length) {
        val x = block[i].toDouble()
        acc += x * x
    }
    return sqrt(acc / length)
}

private fun bandRatio(filter: Biquad, block: FloatArray, length: Int): Double {
    var total = 0.0
    var band = 0.0
    for (i in 0 until length) {
        val x = block[i].toDouble()
        val y = filter.process(x)
        total += x * x
        band += y * y
    }
    if (total < 1e-12) return 0.0
    return band / total
}

// ---------------------------------------------------------------------------
// O2 concentrator impulse masker (PRD 6.3)
// ---------------------------------------------------------------------------

/**
 * Oxygen concentrators purge their sieve every 5-10 s with a <80 ms click. A
 * click is a huge peak over a quiet baseline, so only the pulse is zeroed. The
 * 4.5 s refractory stops speech and coughs from being chewed up.
 */
class O2ImpulseMasker(private val sampleRate: Int = SAMPLE_RATE) {
    private var env = 0.0
    private val envAlpha = 1.0 - kotlin.math.exp(-1.0 / (0.12 * sampleRate))
    private val sustain = max(1, (O2_IMPULSE_S * sampleRate).toInt())
    private var sampleIndex = 0L
    private var lastImpulse = -1_000_000_000L
    private var maskLeft = 0

    var maskedCount: Int = 0
        private set
    var lastMaskAtS: Double = -1.0
        private set

    /** Mask impulses in place; returns the number of samples zeroed. */
    fun process(block: FloatArray, length: Int = block.size): Int {
        var masked = 0
        for (i in 0 until length) {
            val x = block[i].toDouble()
            val a = kotlin.math.abs(x)
            env += (a - env) * envAlpha
            sampleIndex += 1
            if (maskLeft > 0) {
                block[i] = 0f
                maskLeft -= 1
                masked += 1
                continue
            }
            val gapS = (sampleIndex - lastImpulse).toDouble() / sampleRate
            val quiet = env < 0.012
            val impulsive = a > max(0.035, env * 10.0)
            if (quiet && impulsive && gapS >= O2_MIN_GAP_S) {
                lastImpulse = sampleIndex
                maskLeft = sustain - 1
                maskedCount += 1
                lastMaskAtS = sampleIndex.toDouble() / sampleRate
                block[i] = 0f
                masked += 1
            }
        }
        return masked
    }

    fun reset() {
        env = 0.0
        sampleIndex = 0
        lastImpulse = -1_000_000_000L
        maskLeft = 0
        maskedCount = 0
        lastMaskAtS = -1.0
    }

    companion object {
        const val O2_MIN_GAP_S = 4.5
        const val O2_IMPULSE_S = 0.08
        const val SAMPLE_RATE = 16_000
    }
}

// ---------------------------------------------------------------------------
// CPAP mask-leak hiss detector (PRD 6.4)
// ---------------------------------------------------------------------------

class CpapHissDetector(private val sampleRate: Int = O2ImpulseMasker.SAMPLE_RATE) {
    private val filter = Biquad().apply { setBand(4000.0, 7500.0, sampleRate.toDouble()) }
    private var holdS = 0.0
    private var quietS = 0.0

    var leak: Boolean = false
        private set
    var lastRatio: Double = 0.0
        private set

    fun process(block: FloatArray, dtS: Double, length: Int = block.size): Boolean {
        val energy = rms(block, length)
        val ratio = if (energy < 1e-4) 0.0 else bandRatio(filter, block, length)
        lastRatio = ratio
        if (ratio >= CPAP_LEAK_RATIO && energy >= 1e-4) {
            holdS += dtS
            quietS = 0.0
            if (holdS >= CPAP_LEAK_HOLD_S) leak = true
        } else {
            quietS += dtS
            holdS = 0.0
            if (quietS >= 1.0) leak = false
        }
        return leak
    }

    fun reset() {
        filter.reset()
        holdS = 0.0
        quietS = 0.0
        leak = false
        lastRatio = 0.0
    }

    companion object {
        const val CPAP_LEAK_RATIO = 0.38
        const val CPAP_LEAK_HOLD_S = 1.5
    }
}

// ---------------------------------------------------------------------------
// Spectral wheeze corroborator (PRD 6.3)
// ---------------------------------------------------------------------------

class WheezeCorroborator(private val sampleRate: Int = O2ImpulseMasker.SAMPLE_RATE) {
    private val filter = Biquad().apply { setBand(200.0, 1200.0, sampleRate.toDouble()) }
    private var sustain = 0.0

    var lastRatio: Double = 0.0
        private set

    fun process(block: FloatArray, dtS: Double, length: Int = block.size): Boolean {
        val ratio = bandRatio(filter, block, length)
        lastRatio = ratio
        if (ratio >= WHEEZE_BAND_RATIO) sustain += dtS else sustain = max(0.0, sustain - 2.0 * dtS)
        return sustain >= 0.5
    }

    fun reset() {
        filter.reset()
        sustain = 0.0
        lastRatio = 0.0
    }

    companion object {
        const val WHEEZE_BAND_RATIO = 0.25
    }
}

// ---------------------------------------------------------------------------
// OSA snore-dropout tracker (PRD 6.2)
// ---------------------------------------------------------------------------

data class DropoutState(
    val dropoutS: Double,
    val recoveryGasp: Boolean,
    val inDropout: Boolean,
    val snoring: Boolean,
)

/**
 * Rhythmic snoring, then a >=10 s silence (the obstruction), then a snort/gasp as
 * the sleeper recovers. Only counted after snoring was actually heard, so a quiet
 * sleeper cannot manufacture an OSA event.
 */
class SnoreDropoutTracker {
    private var heardSnore = false
    private var silenceS = 0.0
    private var sawRecovery = false

    var snoring: Boolean = false
        private set

    fun update(snoreProb: Double, snortOrGasp: Boolean, dtS: Double): DropoutState {
        sawRecovery = false
        if (snoreProb >= SNORE_ON) {
            heardSnore = true
            snoring = true
            silenceS = 0.0
        } else if (snoring) {
            if (snoreProb < SNORE_OFF) silenceS += dtS else silenceS = 0.0
        }

        if (snortOrGasp && heardSnore) {
            if (silenceS >= OSA_DROPOUT_S) sawRecovery = true
            silenceS = 0.0
            snoring = snoreProb >= SNORE_ON
        }

        return DropoutState(
            dropoutS = if (snoring) silenceS else 0.0,
            recoveryGasp = sawRecovery,
            inDropout = snoring && silenceS >= OSA_DROPOUT_S,
            snoring = snoring,
        )
    }

    fun reset() {
        heardSnore = false
        silenceS = 0.0
        sawRecovery = false
        snoring = false
    }

    companion object {
        const val SNORE_ON = 0.35
        const val SNORE_OFF = 0.15
        const val OSA_DROPOUT_S = 10.0
    }
}

/** Rising-edge latch for one-shot YAMNet events (cough, gasp, snort). */
class EdgeDetector(private val onThreshold: Double = 0.4, private val offThreshold: Double = 0.2) {
    private var armed = true

    fun update(score: Double): Boolean {
        if (armed && score >= onThreshold) {
            armed = false
            return true
        }
        if (!armed && score < offThreshold) armed = true
        return false
    }

    fun reset() { armed = true }
}
