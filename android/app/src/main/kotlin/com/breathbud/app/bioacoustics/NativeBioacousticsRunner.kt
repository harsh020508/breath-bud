package com.breathbud.app.bioacoustics

import android.content.Context
import android.util.Log
import com.breathbud.app.audio.NativeAudioBridge
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Native passive-bioacoustics runner (Stage 4 pipeline, PRD 6).
 *
 * The Oboe shim decimates 48/44.1 kHz microphone audio to 16 kHz and exposes it
 * through a 32,768-float lock-free ring. This class is the only reader:
 *
 *   1. read the ring every 250 ms into a RAM block,
 *   2. run the O2 impulse masker in place (mirrors `bioWorker.ts`),
 *   3. keep a 2 s / 32,000-sample clip ring,
 *   4. every 0.975 s run CPAP hiss, wheeze band, YAMNet and the OSA tracker,
 *   5. return scalars only: no sample ever leaves this class.
 *
 * YAMNet is optional. Without the TFLite runtime the deterministic filters still
 * run, `yamnetReady` is false and the UI says so; the sonar sentinel is unaffected.
 *
 * The clip is a plain `FloatArray` in RAM. It is never written to a file,
 * SharedPreferences, Room, a log line or a network request (except the optional
 * HeAR verification of a 2 s wheeze clip after explicit caregiver consent).
 */
class NativeBioacousticsRunner(
    private val context: Context,
    private val scope: CoroutineScope,
    private val onPassive: (PassiveResult) -> Unit,
) {
    data class PassiveResult(
        val gaspProb: Float,
        val gaspEvent: Boolean,
        val snoreProb: Float,
        val wheezeProb: Float,
        val coughProb: Float,
        val coughEvent: Boolean,
        val speechMusicGate: Boolean,
        val snoreDropoutS: Float,
        val recoveryGasp: Boolean,
        val cpapLeak: Boolean,
        val hearVerifiedWheeze: Float?,
        val osaEvent: Boolean,
        val o2Masked: Boolean,
        val yamnetReady: Boolean,
        val yamnetTop: String,
        val hearState: String,
    )

    private val o2 = O2ImpulseMasker()
    private val cpapHiss = CpapHissDetector()
    private val wheeze = WheezeCorroborator()
    private val snore = SnoreDropoutTracker()
    private val yamnet = YamNetScorer(context)

    private val readBuffer = FloatArray(READ_FRAMES)
    private val clip = FloatArray(CLIP_SAMPLES)
    private val snapshot = FloatArray(CLIP_SAMPLES)
    private val hopSlice = FloatArray(CLIP_SAMPLES)

    private var writePos = 0
    private var filled = 0
    private var hop = 0
    private var job: Job? = null

    @Volatile private var cpapMode = false
    @Volatile private var running = false

    private var o2SeenAtMs = 0L
    private var hearWheeze: Float? = null
    private var hearUntilMs = 0L
    private var hearBusy = false

    private val hear = HearClient { hearConfig }
    private var hearConfig: HearClient.HearConfig? = null

    var lastResult: PassiveResult? = null
        private set

    fun start(): Boolean {
        if (running) return true
        running = true
        val loaded = yamnet.load()
        Log.i(TAG, "passive runner start; YAMNet=${yamnet.state}")
        job = scope.launch(Dispatchers.Default) {
            while (isActive && running) {
                pump()
                delay(POLL_MS)
            }
        }
        return loaded == YamNetScorer.State.READY
    }

    fun stop() {
        running = false
        job?.cancel()
        job = null
        yamnet.close()
        hearWheeze = null
        o2.reset()
        cpapHiss.reset()
        wheeze.reset()
        snore.reset()
        writePos = 0
        filled = 0
        hop = 0
    }

    fun setCpapMode(enabled: Boolean) {
        cpapMode = enabled
    }

    fun setHearConfig(endpoint: String, consented: Boolean, token: String = "") {
        hearConfig = if (endpoint.isBlank()) null else HearClient.HearConfig(endpoint, consented, token)
    }

    /** Pulls whatever the Oboe ring has and advances the analysis hop. */
    private fun pump() {
        var total = 0
        while (total < readBuffer.size) {
            val n = NativeAudioBridge.readPassive(readBuffer, total, readBuffer.size - total)
            if (n <= 0) break
            total += n
        }
        if (total == 0) return

        // The O2 masker mutates the block, exactly like the worker.
        val masked = o2.process(readBuffer, total)
        if (masked > 0) o2SeenAtMs = System.currentTimeMillis()

        for (i in 0 until total) {
            clip[writePos] = readBuffer[i]
            writePos = (writePos + 1) % CLIP_SAMPLES
            if (filled < CLIP_SAMPLES) filled += 1
        }
        hop += total
        if (hop < HOP_SAMPLES) return
        val hopCount = hop.coerceAtMost(CLIP_SAMPLES)
        hop = 0
        if (filled < MIN_CLIP) return
        analyze(hopCount)
    }

    private fun analyze(hopCount: Int) {
        val length = filled.coerceAtMost(CLIP_SAMPLES)
        if (length <= 0) return
        // Oldest-first snapshot without allocating.
        val start = if (filled < CLIP_SAMPLES) 0 else writePos
        for (i in 0 until length) {
            snapshot[i] = clip[(start + i) % CLIP_SAMPLES]
        }
        val sliceLen = hopCount.coerceIn(1, length)
        val sliceStart = length - sliceLen
        for (i in 0 until sliceLen) {
            hopSlice[i] = snapshot[sliceStart + i]
        }
        val dtS = sliceLen / SAMPLE_RATE.toDouble()

        val leak = cpapHiss.process(hopSlice, dtS, sliceLen)
        val wheezeSustained = wheeze.process(hopSlice, dtS, sliceLen)
        val y = if (yamnet.state == YamNetScorer.State.READY) {
            yamnet.score(snapshot, length)
        } else {
            YamnetScores.EMPTY
        }
        val gate = y.gate
        val snortOrGasp = y.snort >= 0.5f || y.gasp >= 0.5f
        // The tracker mutates on every hop using true hop duration `dtS` (~0.975 s).
        val dropout = snore.update(y.snore.toDouble(), snortOrGasp, dtS)

        val cpapSuppressed = cpapMode || leak
        val now = System.currentTimeMillis()

        if (hearWheeze != null && now >= hearUntilMs) hearWheeze = null

        val result = PassiveResult(
            gaspProb = if (gate) 0f else y.gasp,
            gaspEvent = !gate && y.gasp >= GASP_ON,
            snoreProb = y.snore,
            wheezeProb = if (gate) 0f else y.wheeze,
            coughProb = if (gate) 0f else y.cough,
            coughEvent = !gate && y.cough >= COUGH_ON,
            speechMusicGate = gate,
            snoreDropoutS = if (cpapSuppressed) 0f else dropout.dropoutS.toFloat(),
            recoveryGasp = !cpapSuppressed && dropout.recoveryGasp,
            cpapLeak = leak,
            hearVerifiedWheeze = hearWheeze,
            osaEvent = !cpapSuppressed && dropout.recoveryGasp,
            o2Masked = o2SeenAtMs > 0 && now - o2SeenAtMs < 15_000,
            yamnetReady = y !== YamnetScores.EMPTY,
            yamnetTop = y.topName,
            hearState = hear.lastState,
        )
        lastResult = result
        onPassive(result)

        val anomaly = !gate &&
            (y.gasp >= 0.5f || y.cough >= 0.5f ||
                (y.wheeze >= WHEEZE_ANOMALY && wheezeSustained) ||
                dropout.recoveryGasp)
        if (anomaly) maybeVerify(now, length)
    }

    private fun maybeVerify(nowMs: Long, length: Int) {
        if (hearBusy) return
        if (hearConfig?.consented != true) return
        if (nowMs - lastHearAtMs < HEAR_MIN_GAP_MS) return
        lastHearAtMs = nowMs
        hearBusy = true
        // Copy the clip so the next hop can reuse `snapshot`; the copy is RAM-only.
        val copy = snapshot.copyOf(length)
        scope.launch {
            val verified = hear.verify(copy, length)
            if (verified != null) {
                hearWheeze = verified
                hearUntilMs = System.currentTimeMillis() + 5_000
            }
            hearBusy = false
        }
    }

    private var lastHearAtMs = 0L

    companion object {
        private const val TAG = "BreathBudBio"
        private const val SAMPLE_RATE = 16_000
        private const val READ_FRAMES = 4_000 // 250 ms, well under the 2 s ring
        private const val CLIP_SAMPLES = 32_000 // 2.0 s
        private const val HOP_SAMPLES = 15_600 // 0.975 s, same as bioWorker.ts
        private const val MIN_CLIP = 8_000
        private const val POLL_MS = 250L
        private const val GASP_ON = 0.6f
        private const val COUGH_ON = 0.5f
        private const val WHEEZE_ANOMALY = 0.35f
        private const val HEAR_MIN_GAP_MS = 15_000L
    }
}
