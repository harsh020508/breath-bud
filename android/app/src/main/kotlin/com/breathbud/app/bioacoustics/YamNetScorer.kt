package com.breathbud.app.bioacoustics

import android.content.Context
import android.util.Log
import java.io.FileInputStream
import java.nio.channels.FileChannel
import org.tensorflow.lite.Interpreter

/**
 * Pure tensor-shape adapter for TFLite YAMNet models (testable on JVM).
 *
 * `web/public/models/yamnet.tflite` (MediaPipe AudioClassifier flatbuffer) has
 * rank-1 input `[15600]` and rank-2 output `[1, 521]`, while some exports use
 * rank-2 `[1, 15600]` input or `[N, 521]` / `[521]` output. Matching the
 * exact tensor rank avoids `Interpreter.run` IllegalArgumentException crashes.
 */
data class YamNetTensorSpec(
    val inputRank: Int,
    val requiredSamples: Int,
    val outputRank: Int,
    val outputFrames: Int,
    val classCount: Int,
) {
    fun allocateInput(): Any = if (inputRank <= 1) {
        FloatArray(requiredSamples)
    } else {
        Array(1) { FloatArray(requiredSamples) }
    }

    fun inputSlice(allocated: Any): FloatArray = when (allocated) {
        is FloatArray -> allocated
        is Array<*> -> allocated[0] as FloatArray
        else -> throw IllegalArgumentException("Unexpected YAMNet input buffer: ${allocated::class.java}")
    }

    fun allocateOutput(): Any = if (outputRank <= 1) {
        FloatArray(classCount)
    } else {
        Array(outputFrames) { FloatArray(classCount) }
    }

    fun extractProbabilities(allocated: Any, scratch: FloatArray): FloatArray {
        scratch.fill(0f)
        when (allocated) {
            is FloatArray -> {
                val n = minOf(allocated.size, scratch.size)
                System.arraycopy(allocated, 0, scratch, 0, n)
            }
            is Array<*> -> {
                for (row in allocated) {
                    val probs = row as? FloatArray ?: continue
                    val n = minOf(probs.size, scratch.size)
                    for (i in 0 until n) {
                        if (probs[i] > scratch[i]) scratch[i] = probs[i]
                    }
                }
            }
            else -> throw IllegalArgumentException("Unexpected YAMNet output buffer: ${allocated::class.java}")
        }
        return scratch
    }

    companion object {
        fun fromShapes(inputShape: IntArray, outputShape: IntArray): YamNetTensorSpec {
            require(inputShape.isNotEmpty()) { "YAMNet input shape is empty" }
            require(outputShape.isNotEmpty()) { "YAMNet output shape is empty" }
            val inputRank = inputShape.size
            val requiredSamples = inputShape.last().takeIf { it > 0 }
                ?: throw IllegalArgumentException("Invalid YAMNet input sample count")
            val outputRank = outputShape.size
            val outputFrames = if (outputRank >= 2) outputShape[0].coerceAtLeast(1) else 1
            val classCount = outputShape.last().takeIf { it > 0 }
                ?: YamnetOntology.CLASS_COUNT
            return YamNetTensorSpec(
                inputRank = inputRank,
                requiredSamples = requiredSamples,
                outputRank = outputRank,
                outputFrames = outputFrames,
                classCount = classCount,
            )
        }
    }
}

/**
 * Copy the most recent `length` samples of `clip` into the end of `dst`,
 * zero-padding at the front. Returns the number of samples copied.
 *
 * `length` is caller-supplied and can exceed `clip.size` (for example a stale
 * clip ring after a flush). The old code used `srcStart = length - n`, which
 * then pointed past the end of `clip` and threw ArrayIndexOutOfBoundsException
 * inside the bioacoustics coroutine, killing passive scoring for the night.
 */
internal fun copyTail(clip: FloatArray, length: Int, dst: FloatArray): Int {
    val requested = length.coerceAtLeast(0)
    val n = minOf(requested, clip.size, dst.size)
    if (n <= 0) return 0
    // Always take the newest `n` samples. `length - n` is only correct while
    // length <= clip.size; when length exceeds it, clip.size - n is the tail.
    val srcStart = clip.size - n
    System.arraycopy(clip, srcStart, dst, dst.size - n, n)
    return n
}

/**
 * TFLite YAMNet runner. The model weights are an asset copied from
 * `web/public/models/yamnet.tflite` by `android/scripts/build_rust_android.*`.
 *
 * Inference runs on the bioacoustics coroutine, never on the Oboe callback. The
 * input/output buffers are allocated once here and reused, so the steady-state
 * loop does not churn the heap.
 */
class YamNetScorer(private val context: Context) {

    enum class State { IDLE, LOADING, READY, UNAVAILABLE }

    private var interpreter: Interpreter? = null
    private var spec: YamNetTensorSpec? = null
    private var inputBuffer: Any? = null
    private var outputBuffer: Any? = null
    private var reducedProbs: FloatArray? = null

    var state: State = State.IDLE
        private set
    var lastError: String = ""
        private set

    fun load(): State {
        if (state == State.READY) return state
        state = State.LOADING
        try {
            val fd = context.assets.openFd(MODEL_ASSET)
            val mapped = FileInputStream(fd.fileDescriptor).use { stream ->
                stream.channel.map(
                    FileChannel.MapMode.READ_ONLY,
                    fd.startOffset,
                    fd.declaredLength,
                )
            }
            fd.close()
            val options = Interpreter.Options().setNumThreads(1).setUseXNNPACK(true)
            val engine = Interpreter(mapped, options)
            val inputShape = engine.getInputTensor(0).shape()
            val outputShape = engine.getOutputTensor(0).shape()
            val resolved = YamNetTensorSpec.fromShapes(inputShape, outputShape)
            spec = resolved
            inputBuffer = resolved.allocateInput()
            outputBuffer = resolved.allocateOutput()
            reducedProbs = FloatArray(resolved.classCount)
            interpreter = engine
            state = State.READY
            lastError = ""
            Log.i(
                TAG,
                "YAMNet ready: in=${inputShape.contentToString()} out=${outputShape.contentToString()}",
            )
        } catch (t: Throwable) {
            interpreter?.close()
            interpreter = null
            spec = null
            inputBuffer = null
            outputBuffer = null
            reducedProbs = null
            state = State.UNAVAILABLE
            lastError = t.message ?: t::class.java.simpleName
            Log.w(TAG, "YAMNet unavailable: $lastError")
        }
        return state
    }

    /**
     * Score the most recent [length] samples of [clip] (oldest first). Shorter
     * clips are zero-padded at the front; longer clips use the tail.
     */
    fun score(clip: FloatArray, length: Int): YamnetScores {
        val engine = interpreter ?: return YamnetScores.EMPTY
        val resolved = spec ?: return YamnetScores.EMPTY
        val inBuf = inputBuffer ?: return YamnetScores.EMPTY
        val outBuf = outputBuffer ?: return YamnetScores.EMPTY
        val probsScratch = reducedProbs ?: return YamnetScores.EMPTY

        val dst = resolved.inputSlice(inBuf)
        dst.fill(0f)
        val copied = copyTail(clip, length, dst)
        if (copied <= 0) return YamnetScores.EMPTY
        return try {
            engine.run(inBuf, outBuf)
            val probs = resolved.extractProbabilities(outBuf, probsScratch)
            YamnetOntology.fromProbabilities(probs)
        } catch (t: Throwable) {
            state = State.UNAVAILABLE
            lastError = t.message ?: t::class.java.simpleName
            Log.w(TAG, "YAMNet inference failed: $lastError")
            close()
            YamnetScores.EMPTY
        }
    }

    fun close() {
        interpreter?.close()
        interpreter = null
        spec = null
        inputBuffer = null
        outputBuffer = null
        reducedProbs = null
        state = State.IDLE
    }

    companion object {
        const val MODEL_ASSET = "yamnet.tflite"
        private const val TAG = "BreathBudYamNet"
    }
}
