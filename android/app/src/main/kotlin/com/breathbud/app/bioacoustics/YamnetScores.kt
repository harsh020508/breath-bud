package com.breathbud.app.bioacoustics

/**
 * YAMNet AudioSet class indices used by BreathBud (PRD 6.1). The model is the
 * same `yamnet.tflite` the PWA ships; only the 521-element score vector is read.
 */
data class YamnetScores(
    val breathing: Float,
    val wheeze: Float,
    val snore: Float,
    val gasp: Float,
    val pant: Float,
    val snort: Float,
    val cough: Float,
    val speechMusic: Float,
    val topIndex: Int,
    val topScore: Float,
    val topName: String,
) {
    val gate: Boolean get() = speechMusic >= YamnetOntology.SPEECH_MUSIC_GATE

    companion object {
        val EMPTY = YamnetScores(0f, 0f, 0f, 0f, 0f, 0f, 0f, 0f, -1, 0f, "none")
    }
}

object YamnetOntology {
    const val CLASS_COUNT = 521
    const val SPEECH_MUSIC_GATE = 0.5f

    const val BREATHING = 36
    const val WHEEZE = 37
    const val SNORING = 38
    const val GASP = 39
    const val PANT = 40
    const val SNORT = 41
    const val COUGH = 42

    /** Speech, Conversation, Singing, Hubbub, Music, Musical instrument. */
    val SPEECH_MUSIC_CLASSES = intArrayOf(0, 2, 24, 65, 132, 133)

    private val NAMES: Map<Int, String> = mapOf(
        0 to "Speech",
        2 to "Conversation",
        24 to "Singing",
        36 to "Breathing",
        37 to "Wheeze",
        38 to "Snoring",
        39 to "Gasp",
        40 to "Pant",
        41 to "Snort",
        42 to "Cough",
        65 to "Hubbub",
        132 to "Music",
        133 to "Musical instrument",
    )

    /**
     * Pure score-vector reduction. Kept separate from the TFLite interpreter so
     * the gate and class mapping are unit tested without a native runtime.
     */
    fun fromProbabilities(probs: FloatArray): YamnetScores {
        if (probs.isEmpty()) return YamnetScores.EMPTY
        var speechMusic = 0f
        for (idx in SPEECH_MUSIC_CLASSES) {
            if (idx < probs.size) speechMusic = maxOf(speechMusic, probs[idx])
        }
        var topIndex = -1
        var topScore = 0f
        for (i in probs.indices) {
            if (probs[i] > topScore) {
                topScore = probs[i]
                topIndex = i
            }
        }
        fun at(idx: Int): Float = if (idx < probs.size) probs[idx] else 0f
        val name = NAMES[topIndex] ?: if (topIndex >= 0) "class $topIndex" else "none"
        return YamnetScores(
            breathing = at(BREATHING),
            wheeze = at(WHEEZE),
            snore = at(SNORING),
            gasp = at(GASP),
            pant = at(PANT),
            snort = at(SNORT),
            cough = at(COUGH),
            speechMusic = speechMusic,
            topIndex = topIndex,
            topScore = topScore,
            topName = name,
        )
    }
}
