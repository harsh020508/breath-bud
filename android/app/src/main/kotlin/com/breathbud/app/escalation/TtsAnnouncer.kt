package com.breathbud.app.escalation

import android.content.Context
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import java.util.Locale
import java.util.UUID

/**
 * Tier 1 voice prompt: English first, then Hindi. Both are synthesised on the
 * device; no audio recording is made and nothing is written to disk.
 *
 * Uses [UtteranceProgressListener] to notify [onSpeakingChanged] whenever TTS
 * is actively emitting audio so Tier 1 vocal auto-cancel never self-triggers on
 * the phone's own voice prompt.
 */
class TtsAnnouncer(
    context: Context,
    private val onSpeakingChanged: (Boolean) -> Unit = {},
) : TextToSpeech.OnInitListener {

    private val appContext = context.applicationContext
    private var tts: TextToSpeech? = null
    private var ready = false
    private var hindiAvailable = false
    @Volatile
    private var pendingAnnounce = false
    @Volatile
    var speaking: Boolean = false
        private set

    fun warmUp() {
        if (tts == null) tts = TextToSpeech(appContext, this)
    }

    override fun onInit(status: Int) {
        val engine = tts ?: return
        if (status != TextToSpeech.SUCCESS) {
            Log.w(TAG, "TTS unavailable")
            return
        }
        ready = true
        engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {
                speaking = true
                onSpeakingChanged(true)
            }

            override fun onDone(utteranceId: String?) {
                speaking = false
                onSpeakingChanged(false)
            }

            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
                speaking = false
                onSpeakingChanged(false)
            }

            override fun onError(utteranceId: String?, errorCode: Int) {
                speaking = false
                onSpeakingChanged(false)
            }

            override fun onStop(utteranceId: String?, interrupted: Boolean) {
                speaking = false
                onSpeakingChanged(false)
            }
        })
        runnerCatching { engine.setLanguage(Locale.US) }
        hindiAvailable = runCatching {
            engine.isLanguageAvailable(HINDI_LOCALE) >= TextToSpeech.LANG_AVAILABLE
        }.getOrDefault(false)
        if (pendingAnnounce) {
            pendingAnnounce = false
            announce()
        }
    }

    /** Speak the Tier 1 prompt immediately, interrupting any previous one. */
    fun announce() {
        warmUp()
        val engine = tts ?: return
        if (!ready) {
            pendingAnnounce = true
            return
        }
        pendingAnnounce = false
        val english = appContext.getString(com.breathbud.app.R.string.tts_ok_english)
        speaking = true
        onSpeakingChanged(true)
        engine.setLanguage(Locale.US)
        engine.speak(english, TextToSpeech.QUEUE_FLUSH, null, UUID.randomUUID().toString())
        if (hindiAvailable) {
            val hindi = appContext.getString(com.breathbud.app.R.string.tts_ok_hindi)
            engine.setLanguage(HINDI_LOCALE)
            engine.speak(hindi, TextToSpeech.QUEUE_ADD, null, UUID.randomUUID().toString())
        } else {
            engine.setLanguage(Locale.US)
            engine.speak(english, TextToSpeech.QUEUE_ADD, null, UUID.randomUUID().toString())
        }
    }

    fun stop() {
        pendingAnnounce = false
        speaking = false
        onSpeakingChanged(false)
        runCatching { tts?.stop() }
    }

    fun shutdown() {
        speaking = false
        onSpeakingChanged(false)
        runCatching { tts?.stop() }
        runCatching { tts?.shutdown() }
        tts = null
        ready = false
    }

    private inline fun runnerCatching(block: () -> Unit) {
        runCatching(block).onFailure { Log.w(TAG, "TTS configure failed: ${it.message}") }
    }

    companion object {
        private const val TAG = "BreathBudTts"
        private val HINDI_LOCALE: Locale = Locale.Builder().setLanguage("hi").setRegion("IN").build()
    }
}
