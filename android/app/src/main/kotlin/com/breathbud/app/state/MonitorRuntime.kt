package com.breathbud.app.state

import android.content.Context
import com.breathbud.app.audio.AudioFocusController
import com.breathbud.app.audio.AudioRoutePolicy
import com.breathbud.app.audio.BandCandidate
import com.breathbud.app.audio.BandMeasurement
import com.breathbud.app.audio.CalibrationController
import com.breathbud.app.audio.CalibrationResult
import com.breathbud.app.audio.InputPresetController
import com.breathbud.app.audio.NativeAudioBridge
import com.breathbud.app.audio.SonarBandPlanner
import com.breathbud.app.bioacoustics.NativeBioacousticsRunner
import com.breathbud.app.cloud.CaregiverUplink
import com.breathbud.app.cloud.OvernightSummary
import com.breathbud.app.cloud.PatientProfileWire
import com.breathbud.app.cloud.SupabaseWireGuards
import com.breathbud.app.cloud.WireTelemetry
import com.breathbud.app.escalation.AlertPacket
import com.breathbud.app.escalation.NativeEscalationManager
import com.breathbud.app.model.AgeProfile
import com.breathbud.app.model.EmitterMode
import com.breathbud.app.model.FaultCode
import com.breathbud.app.model.MonitorConfig
import com.breathbud.app.model.PassiveSnapshot
import com.breathbud.app.model.SentinelEvent
import com.breathbud.app.model.SentinelState
import com.breathbud.app.model.TelemetryIndex
import com.breathbud.app.model.TelemetrySnapshot
import com.breathbud.app.service.ImuVibrationGuard
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The single owner of one monitored night.
 *
 * The foreground service creates this, the Compose UI reads [MonitorStore].
 * Everything that touches audio is either the Rust FFI (through
 * [NativeAudioBridge]) or an Oboe/native worker thread; this class only polls at
 * 25 Hz, which is exactly the PRD budget for the Kotlin side.
 */
class MonitorRuntime(
    private val context: Context,
    private val settings: AppSettings,
    initialConfig: MonitorConfig,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val netScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private var config: MonitorConfig = initialConfig
    private val imu = ImuVibrationGuard(context)
    private val bio = NativeBioacousticsRunner(context, scope) { result -> onPassive(result) }
    private val focus = AudioFocusController(
        context = context,
        onPause = { onFocusLost() },
        onResume = { if (!userPaused) resumeAudio() },
    )

    private var refocusJob: Job? = null

    private fun onFocusLost() {
        suspendAudio("phone call")
        MonitorStore.log("Audio focus lost. Siren and alerts stay armed.")
        if (refocusJob?.isActive == true) return
        refocusJob = scope.launch {
            var logged = false
            while (isActive && running && !userPaused && !focus.held) {
                delay(2_000)
                if (!running || userPaused || focus.held) return@launch
                if (focus.request()) {
                    resumeAudio()
                    return@launch
                }
                if (!logged) {
                    MonitorStore.log("Audio focus is still held by another app.")
                    logged = true
                }
            }
        }
    }
    private val uplink = CaregiverUplink(
        scope = netScope,
        onStatus = { message ->
            MonitorStore.update { it.copy(cloudState = message) }
            MonitorStore.log(message)
        },
        onRemoteAck = { acknowledge("remote caregiver") },
    )
    private val escalation = NativeEscalationManager(
        context = context,
        scope = scope,
        uplink = uplink,
        caregivers = listOf(settings.caregiver1, settings.caregiver2),
        pairCode = settings.pairCode,
        demo = settings.demo,
        onStatus = { message ->
            MonitorStore.update { it.copy(statusLine = message) }
            MonitorStore.log(message)
        },
        onActiveChanged = { active -> MonitorStore.update { it.copy(escalationActive = active, acknowledged = if (active) false else it.acknowledged) } },
    )

    private val telemetryBuf = FloatArray(TelemetryIndex.LENGTH)
    private val waterfallBuf = FloatArray(512)
    private val waveformBuf = FloatArray(256)
    private val calibrationBuf = FloatArray(TelemetryIndex.LENGTH)
    private val presetController = InputPresetController(
        reopen = { preset -> NativeAudioBridge.reopenInput(preset) },
        silentFrames = { NativeAudioBridge.silentFrames() },
        resetSilence = { NativeAudioBridge.resetSilence() },
    )

    private var pollJob: Job? = null
    private var wireJob: Job? = null
    private var nativeRunning = false
    private var running = false
    private var userPaused = false
    private var passiveSeen = false
    private var latestPassive = PassiveSnapshot()
    private var lastEvent = SentinelEvent.NONE
    private var lastState = SentinelState.CALIBRATING
    private var lastTier = 0
    private var lastFault = FaultCode.NONE
    private var sessionId = settings.sessionId
    private var pairCode = settings.pairCode
    private var shareToken = settings.shareToken
    /** Audio-route fault that outlives a single telemetry snapshot. */
    private var routeFault = false
    private var startedAtMs = 0L
    private var lastTelemetry: TelemetrySnapshot? = null
    private val staleGuard = StaleFrameGuard(STALE_TELEMETRY_MS)
    private var lastWireAtMs = 0L
    private var pollCount = 0L
    private var lastCough = false
    private var lastWheezeHigh = false
    private var lastOsa = false
    private val stats = NightStats()

    val active: Boolean get() = running

    /** Calibrate, then monitor. Safe to call once per service start. */
    fun start() {
        if (running) return
        running = true
        userPaused = false
        passiveSeen = false
        lastEvent = SentinelEvent.NONE
        lastState = SentinelState.CALIBRATING
        lastTier = 0
        lastFault = FaultCode.NONE
        lastTelemetry = null
        staleGuard.reset()
        lastCough = false
        lastWheezeHigh = false
        lastOsa = false
        routeFault = false
        stats.reset()
        startedAtMs = System.currentTimeMillis()

        val native = NativeAudioBridge.ensureLoaded()
        val candidates = SonarBandPlanner.candidates()
        // The readout must never start at 0.0 kHz: seed it with the first slot so a
        // missing native library (or a slow first poll) cannot render a zero band.
        val seedCentreHz = candidates.firstOrNull()?.centreHz ?: SonarBandPlanner.modeB().centreHz
        MonitorStore.update {
            it.copy(
                // Without the native engine there is no calibration to show. Left at
                // CALIBRATING the UI routes to CalibrationScreen forever, stuck on
                // "0.0 kHz" with no way forward, so fall back to IDLE.
                phase = if (native) Phase.CALIBRATING else Phase.IDLE,
                config = config,
                nativeAvailable = native,
                lastError = if (native) null else NativeAudioBridge.lastLoadError,
                pairCode = pairCode,
                sessionId = sessionId,
                shareToken = shareToken,
                nightStartedAtMs = startedAtMs,
                statusLine = if (native) "Calibrating sonar band" else "Native engine missing",
                sampleRate = NativeAudioBridge.sampleRate(),
                calibration = CalibrationUi(
                    running = native,
                    total = candidates.size,
                    centreHz = seedCentreHz,
                ),
            )
        }
        if (!native) {
            MonitorStore.log("Native libraries missing. Rebuild with android/scripts/build_rust_android.ps1.")
            running = false
            return
        }

        scope.launch {
            try {
                val result = calibrate()
                if (!running) return@launch
                if (!result.lbtPassed) {
                    MonitorStore.log("Listen-before-talk failed: band is congested. Monitoring with the least noisy slot.")
                }
                beginMonitoring()
            } catch (t: Throwable) {
                if (running) {
                    running = false
                    NativeAudioBridge.stop()
                    nativeRunning = false
                    MonitorStore.update {
                        it.copy(
                            phase = Phase.IDLE,
                            calibration = it.calibration.copy(running = false),
                            lastError = t.message ?: t::class.java.simpleName,
                            statusLine = "Calibration failed",
                        )
                    }
                    MonitorStore.log("Calibration stopped unexpectedly: ${t.message ?: t::class.java.simpleName}")
                }
            }
        }
    }

    private suspend fun calibrate(): CalibrationResult = withContext(Dispatchers.Default) {
        // Open the engine once up front so the sweep plan is built from the real
        // HAL rate instead of assuming 48 kHz. A 44.1 kHz HAL caps the chirp at
        // 19.5 kHz; planning against 48 kHz would make the top slots emit the same
        // band repeatedly and then label the winner with a carrier it never played.
        if (!NativeAudioBridge.isRunning() && !NativeAudioBridge.start(config)) {
            throw IllegalStateException(
                "Audio engine could not open. Check microphone permission and the audio route.",
            )
        }
        nativeRunning = true
        val rate = NativeAudioBridge.sampleRate()
        val candidates = SonarBandPlanner.candidates(rate)
        if (rate > 0) {
            MonitorStore.update { it.copy(sampleRate = rate) }
        }
        val controller = CalibrationController(
            measureSlot = { candidate -> measure(candidate, SLOT_SETTLE_MS) },
            measureLbt = { candidate ->
                val measured = measure(candidate, LBT_MS)
                measured.snrDb to measured.sqi
            },
            onProgress = { progress ->
                MonitorStore.update {
                    it.copy(
                        calibration = CalibrationUi(
                            running = true,
                            slot = progress.slot,
                            total = progress.total,
                            centreHz = progress.centreHz,
                            phase = progress.phase,
                            bestSnrDb = progress.bestSnrDb,
                        ),
                    )
                }
            },
        )
        val result = controller.run(config, candidates)
        val forceModeB = config.whiteNoise || config.hearingAid || config.ageProfile != AgeProfile.ADULT
        val finalResult = if (forceModeB && !result.modeB) {
            val modeB = SonarBandPlanner.modeB()
            result.copy(
                config = result.config.withBand(modeB.lowHz, modeB.highHz, modeB.mode),
                chosen = modeB,
                modeB = true,
            )
        } else {
            result
        }
        config = finalResult.config
        MonitorStore.update {
            it.copy(
                config = finalResult.config,
                calibration = CalibrationUi(
                    running = false,
                    slot = finalResult.measurements.size,
                    total = candidates.size,
                    centreHz = finalResult.chosen.centreHz,
                    phase = if (finalResult.modeB) "MODE_B" else "DONE",
                    bestSnrDb = finalResult.measurements.maxOfOrNull { it.snrDb } ?: 0f,
                    verdict = finalResult.verdict,
                    done = true,
                    modeB = finalResult.modeB,
                ),
            )
        }
        MonitorStore.log(finalResult.verdict)
        publishCalibration(finalResult)
        finalResult
    }

    /**
     * One sweep slot over the single running full-duplex Oboe stream (Fix B.4).
     * Swaps the Rust band cleanly without tearing down or reopening audio HAL.
     */
    private suspend fun measure(candidate: BandCandidate, windowMs: Long): BandMeasurement {
        val probe = config.withBand(candidate.lowHz, candidate.highHz, candidate.mode)
        var restarted = false
        val opened = if (!NativeAudioBridge.isRunning()) {
            restarted = true
            NativeAudioBridge.start(probe)
        } else {
            // reconfigureBand stops waiting after ~120 ms when the audio thread is
            // stalled. A transient stall must not silently downgrade the night, so
            // fall back to one clean restart before declaring the slot dead.
            NativeAudioBridge.reconfigureBand(
                candidate.mode.wireOrdinal,
                candidate.lowHz,
                candidate.highHz,
            ) || run {
                restarted = true
                restartEngine(probe)
            }
        }
        if (!opened) {
            // A dead engine is not a "0 dB SNR slot". Reporting it as one let the
            // sweep declare the band congested, pick Mode B, and leave the UI on a
            // frozen zero readout with no error surfaced anywhere.
            throw IllegalStateException(
                "Audio engine could not open ${candidate.lowHz.toInt()}-${candidate.highHz.toInt()} Hz. " +
                    "Check microphone permission and the audio route.",
            )
        }
        nativeRunning = true
        if (restarted) {
            // Only a fresh stream earns a fresh OEM-silence ladder; resetting on
            // every slot would churn the HAL 3 times per 272 ms window.
            presetController.reset(NativeAudioBridge.inputPreset())
        }
        val actualRate = NativeAudioBridge.sampleRate()
        MonitorStore.update {
            it.copy(
                sampleRate = if (actualRate > 0) actualRate else it.sampleRate,
                preset = presetController.label,
            )
        }
        delay(SETTLE_MS)
        var snr = 0.0
        var rawSqiSum = 0
        var jitterSum = 0.0
        var frames = 0
        val deadline = System.currentTimeMillis() + windowMs
        while (System.currentTimeMillis() < deadline) {
            if (presetController.poll() == InputPresetController.Action.REOPENED) {
                MonitorStore.update {
                    it.copy(
                        preset = presetController.label,
                        sampleRate = NativeAudioBridge.sampleRate().takeIf { r -> r > 0 } ?: it.sampleRate,
                    )
                }
            }
            if (NativeAudioBridge.copyTelemetry(calibrationBuf) == TelemetryIndex.LENGTH) {
                snr += calibrationBuf[TelemetryIndex.SNR_DB]
                rawSqiSum += calibrationBuf[TelemetryIndex.SQI].toInt()
                jitterSum += calibrationBuf[TelemetryIndex.K0_JITTER]
                frames += 1
            }
            delay(POLL_MS)
        }
        if (frames == 0) {
            // Zero snapshots over a 225-500 ms window means the audio thread never
            // produced a frame, not that the room is quiet.
            throw IllegalStateException(
                "No audio frames arrived from the engine at ${NativeAudioBridge.sampleRate()} Hz.",
            )
        }
        val snrAvg = (snr / frames).toFloat()
        val rawSqi = rawSqiSum / frames
        val jitterAvg = jitterSum / frames
        // `BreathBudEngine::analyze()` populates time-domain `sqi` after 72 frames (1.54 s);
        // during short 272 ms sweep slots, grade slot usability from real CIR SNR and k0 jitter.
        val slotSqi = if (rawSqi > 0) {
            rawSqi
        } else if (snrAvg >= SonarBandPlanner.MIN_SNR_DB && jitterAvg < 1.5) {
            (50 + ((snrAvg - SonarBandPlanner.MIN_SNR_DB) * 2f).toInt()).coerceIn(50, 90)
        } else {
            0
        }
        return BandMeasurement(candidate, snrAvg, slotSqi, frames)
    }

    /** Tear the streams down and reopen them from scratch. Control thread only. */
    private fun restartEngine(next: MonitorConfig): Boolean {
        NativeAudioBridge.stop()
        nativeRunning = false
        return NativeAudioBridge.start(next)
    }

    private fun beginMonitoring() {
        val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? android.media.AudioManager
        val routeWarning = audioManager?.let { AudioRoutePolicy.connectedWarning(it) }
        if (routeWarning != null) MonitorStore.log("Audio route: $routeWarning")
        if (audioManager != null) {
            runCatching {
                audioManager.mode = android.media.AudioManager.MODE_NORMAL
                @Suppress("DEPRECATION")
                audioManager.isSpeakerphoneOn = true
            }
        }
        staleGuard.reset()
        val started = if (NativeAudioBridge.isRunning()) {
            NativeAudioBridge.reconfigureBand(config.mode.wireOrdinal, config.bandLowHz, config.bandHighHz) ||
                restartEngine(config)
        } else {
            NativeAudioBridge.start(config)
        }
        if (!started) {
            NativeAudioBridge.stop()
            MonitorStore.update {
                it.copy(phase = Phase.IDLE, lastError = "Oboe streams could not open", paused = false)
            }
            MonitorStore.log("Audio engine failed to start. Check microphone permission and audio route.")
            running = false
            return
        }
        nativeRunning = true
        presetController.reset(NativeAudioBridge.inputPreset())
        imu.start()
        bio.setCpapMode(config.cpap)
        bio.start()
        bio.setHearConfig(settings.hearEndpoint, settings.hearConsent, settings.hearToken)
        focus.request()
        escalation.warmUp()
        uplink.start(
            CaregiverUplink.Options(
                pairCode = pairCode,
                sessionId = sessionId,
                profile = PatientProfileWire(
                    age = config.ageProfile.wireOrdinal,
                    cpap = config.cpap,
                    hearingAid = config.hearingAid,
                    whiteNoise = config.mode == EmitterMode.WHITE_NOISE,
                    demo = settings.demo,
                    label = "BreathBud Android",
                ),
                addressText = settings.addressText.trim().take(240).ifBlank { null },
                patientPhone = SupabaseWireGuards.sanitizePhone(settings.patientPhone),
                demo = settings.demo,
            ),
        )
        MonitorStore.update {
            it.copy(
                phase = Phase.MONITORING,
                preset = presetController.label,
                sampleRate = NativeAudioBridge.sampleRate(),
                statusLine = routeWarning ?: "Monitoring",
                paused = false,
                acknowledged = false,
                nightStartedAtMs = if (it.nightStartedAtMs == 0L) startedAtMs else it.nightStartedAtMs,
                config = config,
            )
        }
        MonitorStore.log("Monitoring. Audio stays in RAM; 0 bytes are saved.")

        pollJob?.cancel()
        pollJob = scope.launch {
            while (isActive && running) {
                pollControl()
                pollCount += 1
                if (pollCount % UI_EVERY == 0L) publishUi()
                delay(POLL_MS)
            }
        }
        wireJob?.cancel()
        wireJob = scope.launch {
            while (isActive && running) {
                delay(1_000)
                publishWire()
            }
        }
    }

    // ------------------------------------------------------------------ poll

    private fun pollControl() {
        if (!nativeRunning) return
        val wrote = NativeAudioBridge.copyTelemetry(telemetryBuf)
        if (wrote != TelemetryIndex.LENGTH) return

        val snapshot = TelemetrySnapshot.fromFloats(telemetryBuf)
        lastTelemetry = snapshot
        stats.observe(snapshot)

        // Stale-frame guard: a live stream advances `frame` about 47 times per
        // second. If the snapshot stops changing for 500 ms the HAL is wedged
        // (not a quiet room), so log it and run the same reopen path as a fault.
        if (staleGuard.observe(snapshot.frame, System.currentTimeMillis())) {
            routeFault = true
            MonitorStore.update {
                it.copy(sensorFault = true, statusLine = "SENSOR_FAULT: telemetry stalled")
            }
            MonitorStore.log(
                "SENSOR_FAULT: telemetry frame unchanged for $STALE_TELEMETRY_MS ms. Reopening input.",
            )
            val reopened = NativeAudioBridge.reopenInput(NativeAudioBridge.inputPreset())
            if (reopened < 0) {
                MonitorStore.log("Input stream could not reopen after stalled telemetry.")
            } else {
                routeFault = false
                presetController.reset(reopened)
            }
        }

        val presetAction = presetController.poll()
        if (presetAction != InputPresetController.Action.NONE) {
            MonitorStore.log("OEM silence fallback: ${presetController.label}.")
        }
        if (NativeAudioBridge.streamFault()) {
            NativeAudioBridge.clearStreamFault()
            routeFault = true
            MonitorStore.update {
                it.copy(sensorFault = true, statusLine = "SENSOR_FAULT: audio route changed")
            }
            MonitorStore.log("SENSOR_FAULT: audio device changed. Siren and alerts stay armed.")
            val reopened = NativeAudioBridge.reopenInput(NativeAudioBridge.inputPreset())
            if (reopened < 0) {
                MonitorStore.log("Input stream could not reopen. Check microphone access.")
            } else {
                routeFault = false
            }
        } else if (snapshot.fault != FaultCode.NONE) {
            if (snapshot.fault != lastFault) {
                MonitorStore.log("Fault: ${snapshot.fault.wire}")
            }
        }

        // Chassis vibration corrupts the CIR, so the Rust sentinel suppresses
        // apnea decisions while this is above 0.20 m/s².
        NativeAudioBridge.setImuVibration(imu.rms)

        // Tier 1 vocal-energy auto-cancel (Fix B.3).
        if (escalation.observeMicRms(NativeAudioBridge.rxRms())) {
            acknowledge("vocal reply")
        }

        NativeAudioBridge.copyWaterfall(waterfallBuf)
        NativeAudioBridge.copyWaveform(waveformBuf)

        val eventMask = NativeAudioBridge.takePendingEvents()
        handleEvents(snapshot, eventMask)
        lastFault = snapshot.fault
        lastState = snapshot.state
        lastTier = snapshot.tier
    }

    private fun handleEvents(snapshot: TelemetrySnapshot, eventMask: Int) {
        val eventsToProcess = ArrayList<SentinelEvent>(4)
        for (ev in SentinelEvent.entries) {
            if (ev != SentinelEvent.NONE && (eventMask and (1 shl ev.ordinal)) != 0) {
                eventsToProcess += ev
            }
        }
        if (snapshot.event != SentinelEvent.NONE &&
            snapshot.event != lastEvent &&
            !eventsToProcess.contains(snapshot.event)
        ) {
            eventsToProcess += snapshot.event
        }
        lastEvent = snapshot.event

        var escalationTriggered = false
        for (ev in eventsToProcess) {
            when (ev) {
                SentinelEvent.TIER1, SentinelEvent.TIER2, SentinelEvent.TIER3 -> {
                    val tier = when (ev) {
                        SentinelEvent.TIER1 -> 1
                        SentinelEvent.TIER2 -> 2
                        else -> 3
                    }
                    fireEscalation(snapshot, tier)
                    escalationTriggered = true
                }
                SentinelEvent.AGONAL_BYPASS -> {
                    MonitorStore.log("Agonal gasp pattern: TTS bypass.")
                    fireEscalation(snapshot, maxOf(2, snapshot.tier))
                    escalationTriggered = true
                }
                SentinelEvent.ASTHMA_ALERT -> {
                    MonitorStore.log("Wheeze alert corroborated.")
                    fireEscalation(snapshot, maxOf(1, snapshot.tier))
                    escalationTriggered = true
                }
                SentinelEvent.CANCELED -> {
                    escalation.acknowledge("rust cancel")
                    MonitorStore.update { it.copy(escalationActive = false) }
                }
                SentinelEvent.OSA_EVENT -> stats.osa += 1
                SentinelEvent.BED_EMPTY -> stats.bedExits += 1
                SentinelEvent.CPAP_LEAK -> MonitorStore.log("CPAP mask leak detected.")
                SentinelEvent.FAULT_ENTERED -> MonitorStore.log("Fault: ${snapshot.fault.wire}")
                SentinelEvent.FAULT_CLEARED -> MonitorStore.log("Fault cleared.")
                SentinelEvent.RETURNED_TO_BED -> MonitorStore.log("Returned to bed.")
                SentinelEvent.FALL_CHECK_DUE -> MonitorStore.log("Fall check due.")
                SentinelEvent.MONITORING -> MonitorStore.log("Monitoring.")
                SentinelEvent.MOTION_PAUSE -> MonitorStore.log("Motion pause.")
                SentinelEvent.CALIBRATED -> MonitorStore.log("Calibrated.")
                SentinelEvent.NONE -> Unit
            }
        }
        if (!escalationTriggered &&
            snapshot.state == SentinelState.TIERED_ESCALATION &&
            snapshot.tier > lastTier &&
            snapshot.tier > 0
        ) {
            fireEscalation(snapshot, snapshot.tier)
        }
        if (snapshot.state != lastState) {
            uplink.setStatus(snapshot.state.wire)
            if (snapshot.state == SentinelState.TIERED_ESCALATION) {
                stats.apnea += 1
                MonitorStore.update { it.copy(statusLine = "ESCALATION: no breathing detected") }
            } else if (snapshot.state == SentinelState.SENSOR_FAULT) {
                MonitorStore.update { it.copy(sensorFault = true, statusLine = "SENSOR_FAULT") }
            } else if (snapshot.state == SentinelState.MONITORING) {
                MonitorStore.update { it.copy(sensorFault = false, statusLine = "Monitoring") }
            }
        }
    }

    private fun fireEscalation(snapshot: TelemetrySnapshot, tier: Int) {
        // A quiet room with no confirmed body must never start the ladder.
        if (!snapshot.bodyPresent) {
            MonitorStore.log("No body detected. Escalation held (tier $tier).")
            return
        }
        val packet = AlertPacket(
            trigger = triggerText(snapshot, tier),
            bpm = snapshot.bpm,
            sqi = snapshot.sqi,
            apneaS = snapshot.apneaS,
            addressText = settings.addressText,
            patientPhone = settings.patientPhone,
            demo = settings.demo,
        )
        escalation.onTier(tier, packet, waveformBuf, snapshot.p2pMm)
        MonitorStore.log("Tier $tier: ${packet.trigger}")
    }

    private fun triggerText(snapshot: TelemetrySnapshot, tier: Int): String = when {
        snapshot.agonal -> "Agonal gasp bypass (Tier $tier)"
        snapshot.event == SentinelEvent.ASTHMA_ALERT -> "Asthma wheeze alert (Tier $tier)"
        snapshot.apneaS >= 1f -> "APNEA ${snapshot.apneaS.toInt()} s (Tier $tier)"
        tier >= 3 -> "TIER 3: caregiver contact"
        tier == 2 -> "TIER 2: no response"
        else -> "No breathing detected"
    }

    private fun onPassive(result: NativeBioacousticsRunner.PassiveResult) {
        passiveSeen = true
        val passive = PassiveSnapshot(
            gaspProb = result.gaspProb,
            gaspEvent = result.gaspEvent,
            snoreProb = result.snoreProb,
            wheezeProb = result.wheezeProb,
            coughProb = result.coughProb,
            coughEvent = result.coughEvent,
            speechMusicGate = result.speechMusicGate,
            snoreDropoutS = result.snoreDropoutS,
            recoveryGasp = result.recoveryGasp,
            cpapLeak = result.cpapLeak,
            hearVerifiedWheeze = result.hearVerifiedWheeze,
            osaEvent = result.osaEvent,
            o2Masked = if (result.o2Masked) 1 else 0,
            yamnetReady = result.yamnetReady,
            yamnetTop = result.yamnetTop,
            hearState = result.hearState,
        )
        latestPassive = passive
        if (result.coughEvent && !lastCough) stats.cough += 1
        lastCough = result.coughEvent
        val wheezeHigh = !result.speechMusicGate && result.wheezeProb >= 0.5f
        if (wheezeHigh && !lastWheezeHigh) stats.wheeze += 1
        lastWheezeHigh = wheezeHigh
        // OSA events are counted exclusively via SentinelEvent.OSA_EVENT (requires paradox + dropout + gasp).
        lastOsa = result.osaEvent

        NativeAudioBridge.setPassive(
            gaspProb = result.gaspProb,
            gaspEvent = result.gaspEvent,
            snoreProb = result.snoreProb,
            wheezeProb = result.wheezeProb,
            coughProb = result.coughProb,
            coughEvent = result.coughEvent,
            speechMusicGate = result.speechMusicGate,
            snoreDropoutS = result.snoreDropoutS,
            recoveryGasp = result.recoveryGasp,
            cpapLeak = result.cpapLeak,
            hearWheeze = result.hearVerifiedWheeze ?: 0f,
            hasHearWheeze = result.hearVerifiedWheeze != null,
        )
    }

    private fun publishUi() {
        val snapshot = lastTelemetry ?: return
        val calibration = MonitorStore.state.value.calibration
        MonitorStore.update {
            it.copy(
                telemetry = snapshot,
                passive = latestPassive,
                preset = presetController.label,
                sampleRate = NativeAudioBridge.sampleRate(),
                underruns = NativeAudioBridge.underruns(),
                droppedPassive = NativeAudioBridge.passiveDropped(),
                framesProcessed = NativeAudioBridge.framesProcessed(),
                imuRms = imu.rms,
                imuRateHz = imu.sampleRateHz,
                // Mirror the live fault instead of OR-ing it forever: once the
                // sentinel clears FAULT_CLEARED the badge must disappear, while a
                // route fault that is still awaiting a successful reopen stays.
                sensorFault = routeFault || snapshot.fault != FaultCode.NONE,
                paused = !nativeRunning,
                waterfall = waterfallBuf.copyOf(),
                waveform = waveformBuf.copyOf(),
                calibration = if (calibration.done) calibration else calibration.copy(running = true),
            )
        }
    }

    /** The 1 Hz Stage 5 scalar wire frame. */
    private fun publishWire() {
        val snapshot = lastTelemetry ?: return
        lastWireAtMs = System.currentTimeMillis()
        val passive = latestPassive
        val wire = WireTelemetry(
            tsMs = lastWireAtMs,
            state = snapshot.state.wire,
            fault = snapshot.fault.wire,
            bpm = snapshot.bpm,
            sqi = snapshot.sqi,
            apneaS = snapshot.apneaS,
            lockedRangeCm = snapshot.lockedRangeCm,
            bodyPresent = snapshot.bodyPresent,
            displacementMm = snapshot.displacementMm,
            paradoxCorr = snapshot.paradoxCorr,
            hilbert = snapshot.hilbertInstability,
            coughEvent = if (passiveSeen) passive.coughEvent else null,
            wheezeProb = if (passiveSeen) passive.wheezeProb else null,
            gaspEvent = if (passiveSeen) passive.gaspEvent else null,
        )
        uplink.onTelemetry(wire)
    }

    // ------------------------------------------------------------- controls

    /** Audio route changed (headset, charger, dock): reopen the input stream. */
    fun onAudioRouteChanged() {
        if (!nativeRunning) return
        routeFault = true
        val reopened = NativeAudioBridge.reopenInput(NativeAudioBridge.inputPreset())
        if (reopened < 0) {
            MonitorStore.log("Input stream could not reopen after a route change. Check the microphone.")
        } else {
            routeFault = false
            MonitorStore.log("Input stream reopened on ${NativeAudioBridge.presetLabel(reopened)}.")
            presetController.reset(reopened)
        }
    }

    fun acknowledge(source: String = "bedside") {
        NativeAudioBridge.acknowledge()
        escalation.acknowledge(source)
        MonitorStore.update { it.copy(escalationActive = false, statusLine = "Acknowledged", acknowledged = true) }
        MonitorStore.log("Acknowledged at the bedside.")
    }

    fun pause() {
        userPaused = true
        suspendAudio("paused by user")
        MonitorStore.update { it.copy(phase = Phase.PAUSED) }
    }

    fun resume() {
        // A stopped/never-started runtime must not resurrect the audio engine and
        // report MONITORING while the poll and uplink jobs are gone.
        if (!running) return
        userPaused = false
        resumeAudio()
        MonitorStore.update { it.copy(phase = Phase.MONITORING) }
    }

    private fun suspendAudio(reason: String) {
        if (!nativeRunning) return
        NativeAudioBridge.stop()
        nativeRunning = false
        imu.stop()
        bio.stop()
        MonitorStore.update { it.copy(paused = true, statusLine = "Paused: $reason") }
        MonitorStore.log("Audio paused ($reason). Siren and alerts stay armed.")
    }

    private fun resumeAudio() {
        if (nativeRunning) return
        if (!NativeAudioBridge.start(config)) {
            MonitorStore.log("Could not resume audio. Check the microphone.")
            return
        }
        nativeRunning = true
        presetController.reset(NativeAudioBridge.inputPreset())
        imu.start()
        bio.setCpapMode(config.cpap)
        bio.start()
        focus.request()
        MonitorStore.update { it.copy(paused = false, statusLine = "Monitoring") }
        MonitorStore.log("Audio resumed.")
    }

    /** Ends the night: summary, cloud row, then silence. */
    fun stop(): OvernightSummary {
        running = false
        pollJob?.cancel()
        wireJob?.cancel()
        val summary = stats.summary(startedAtMs, System.currentTimeMillis())
        escalation.stop()
        imu.stop()
        bio.stop()
        focus.abandon()
        NativeAudioBridge.stop()
        nativeRunning = false
        routeFault = false
        uplink.finish(summary, shareToken)
        MonitorStore.update {
            it.copy(
                phase = Phase.STOPPED,
                summary = summary,
                escalationActive = false,
                paused = true,
                statusLine = "Night ended. Summary kept on this device.",
                shareToken = shareToken,
            )
        }
        MonitorStore.log("Night ended. 0 bytes of audio were saved.")
        return summary
    }

    fun shutdown() {
        running = false
        pollJob?.cancel()
        wireJob?.cancel()
        // Service destruction used to cancel the scope first and stop nothing
        // else: the siren/TTS kept the alarm stream at max volume, the IMU and
        // bioacoustics jobs kept running, and the cloud row stayed MONITORING.
        escalation.stop()
        imu.stop()
        bio.stop()
        focus.abandon()
        NativeAudioBridge.stop()
        nativeRunning = false
        routeFault = false
        // stop() posts the OFFLINE patch on netScope; do not cancel that scope
        // from under it. The job completes on its own and the scope is then idle.
        uplink.stop()
        scope.cancel()
        MonitorStore.update {
            it.copy(
                phase = Phase.STOPPED,
                paused = true,
                escalationActive = false,
                sensorFault = false,
                calibration = it.calibration.copy(running = false),
                statusLine = "Night ended. Summary kept on this device.",
            )
        }
        MonitorStore.log("Monitoring stopped. 0 bytes of audio were saved.")
    }

    private fun publishCalibration(result: CalibrationResult) {
        val mode = if (result.modeB) "white_noise" else "lucky_chirp"
        val rawSnr = result.measurements.maxOfOrNull { it.snrDb } ?: 0f
        val safeSnr = if (rawSnr.isFinite()) rawSnr.coerceIn(-60f, 120f) else 0f
        val row = com.breathbud.app.cloud.CalibrationRow(
            deviceModel = (android.os.Build.MODEL ?: "android").ifBlank { "android" }.take(120),
            // SHA-256 hex matching Postgres `^[0-9a-f]{64}$` (Fix A.4).
            userAgentHash = SupabaseWireGuards.sha256Hex(
                "${android.os.Build.MODEL}|${android.os.Build.MANUFACTURER}",
            ),
            sampleRate = NativeAudioBridge.sampleRate().takeIf { it > 0 } ?: 48_000,
            optimalMode = mode,
            peakLowKhz = (result.chosen.lowHz / 1000f).coerceIn(0f, 48f),
            peakHighKhz = (result.chosen.highHz / 1000f).coerceIn(0f, 48f),
            snrDb = safeSnr,
        )
        uplink.submitCalibration(row)
    }

    private fun NightStats.summary(startMs: Long, endMs: Long): OvernightSummary = OvernightSummary(
        startedAtMs = if (startMs == 0L) endMs else startMs,
        endedAtMs = endMs,
        bpmMin = if (bpmFrames == 0) 0f else bpmMin,
        bpmAvg = if (bpmFrames == 0) 0f else (bpmSum / bpmFrames).toFloat(),
        bpmMax = bpmMax,
        apneaCount = apnea,
        osaCount = osa,
        coughCount = cough,
        wheezeCount = wheeze,
        bedExits = bedExits,
        avgSqi = if (sqiFrames == 0) 0f else (sqiSum / sqiFrames).toFloat(),
        ageProfile = config.ageProfile,
    )

    private class NightStats {
        var bpmMin = Float.MAX_VALUE
        var bpmMax = 0f
        var bpmSum = 0.0
        var bpmFrames = 0
        var sqiSum = 0.0
        var sqiFrames = 0
        var apnea = 0
        var osa = 0
        var cough = 0
        var wheeze = 0
        var bedExits = 0

        fun reset() {
            bpmMin = Float.MAX_VALUE
            bpmMax = 0f
            bpmSum = 0.0
            bpmFrames = 0
            sqiSum = 0.0
            sqiFrames = 0
            apnea = 0
            osa = 0
            cough = 0
            wheeze = 0
            bedExits = 0
        }

        fun observe(t: TelemetrySnapshot) {
            if (t.bpm > 0.5f && t.bpm < 120f) {
                if (t.bpm < bpmMin) bpmMin = t.bpm
                if (t.bpm > bpmMax) bpmMax = t.bpm
                bpmSum += t.bpm
                bpmFrames += 1
            }
            if (t.sqi in 1..100) {
                sqiSum += t.sqi
                sqiFrames += 1
            }
        }
    }

    companion object {
        private const val POLL_MS = 40L
        private const val STALE_TELEMETRY_MS = 500L
        private const val UI_EVERY = 3L // ~8 Hz UI, 25 Hz control
        private const val SETTLE_MS = 45L
        private const val SLOT_SETTLE_MS = 225L
        private const val LBT_MS = 500L
    }
}
