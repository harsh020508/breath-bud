package com.breathbud.app.escalation

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlin.math.PI
import kotlin.math.sin

/**
 * Tier 2 siren (PRD 9.2): a generated two-tone sweep on `USAGE_ALARM`, so it is
 * audible with the ringer off and over the media stream the sonar uses.
 *
 * The waveform is synthesised into RAM; nothing is read from or written to disk.
 * The loop runs on `Dispatchers.Default`, never on the Oboe callback.
 */
class AudioSiren(context: Context) {
    private val audioManager =
        context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    private val attributes: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ALARM)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()

    private var track: AudioTrack? = null
    private var job: Job? = null
    private var previousVolume = -1

    @Volatile
    var playing: Boolean = false
        private set

    fun start(scope: CoroutineScope) {
        if (playing) return
        val rate = 48_000
        val minBuffer = AudioTrack.getMinBufferSize(
            rate,
            AudioFormat.CHANNEL_OUT_MONO,
            AudioFormat.ENCODING_PCM_FLOAT,
        ).coerceAtLeast(8192)
        val created = runCatching {
            AudioTrack.Builder()
                .setAudioAttributes(attributes)
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
                        .setSampleRate(rate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build(),
                )
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setBufferSizeInBytes(minBuffer * 2)
                .build()
        }.onFailure { Log.w(TAG, "siren unavailable: ${it.message}") }.getOrNull()
        if (created == null) {
            // Never leave the alarm stream pinned at maximum when no siren exists.
            restoreVolume()
            return
        }

        // Raise the alarm stream only after the track exists, so every exit path
        // below (including a failed play()) can restore the user's volume.
        val max = audioManager.getStreamMaxVolume(AudioManager.STREAM_ALARM)
        previousVolume = audioManager.getStreamVolume(AudioManager.STREAM_ALARM)
        runCatching { audioManager.setStreamVolume(AudioManager.STREAM_ALARM, max, 0) }

        val cycle = buildCycle(rate)
        track = created
        playing = true
        val played = runCatching { created.play() }
        if (played.isFailure) {
            Log.w(TAG, "siren could not start: ${played.exceptionOrNull()?.message}")
            stop()
            return
        }
        job = scope.launch(Dispatchers.Default) {
            runCatching {
                while (isActive && playing) {
                    val written = created.write(cycle, 0, cycle.size, AudioTrack.WRITE_BLOCKING)
                    if (written < 0) break
                }
            }.onFailure { Log.w(TAG, "siren stopped: ${it.message}") }
        }
    }

    fun stop() {
        playing = false
        job?.cancel()
        job = null
        track?.let { t ->
            runCatching { t.pause() }
            runCatching { t.flush() }
            runCatching { t.stop() }
            runCatching { t.release() }
        }
        track = null
        restoreVolume()
    }

    private fun restoreVolume() {
        if (previousVolume >= 0) {
            runCatching { audioManager.setStreamVolume(AudioManager.STREAM_ALARM, previousVolume, 0) }
            previousVolume = -1
        }
    }

    /** 1.2 s alternating 800/1180 Hz sweep with soft edges (no click). */
    private fun buildCycle(rate: Int): FloatArray {
        val n = (rate * 1.2).toInt()
        val out = FloatArray(n)
        var phase = 0.0
        for (i in 0 until n) {
            val t = i.toDouble() / rate
            val freq = if ((t % 1.2) < 0.6) 800.0 + 260.0 * sin(2.0 * PI * t / 0.6) else 1180.0
            phase += 2.0 * PI * freq / rate
            val edge = minOf(1.0, i / (rate * 0.02), (n - i) / (rate * 0.02))
            out[i] = (0.85 * edge * sin(phase)).toFloat()
        }
        return out
    }

    companion object {
        private const val TAG = "BreathBudSiren"
    }
}
