import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BreathBudAudio, type WorkletFrame } from './audio/WorkletBridge';
import { BioacousticsSession } from './bioacoustics/bridge';
import type { BioacousticScores } from './bioacoustics/types';
import { mergeLbt, lbtFromSpectrum, runSweep, type LbtReport } from './calibration/measure';
import { checkRoute, forceSpeakerSink, type RouteReport } from './calibration/route';
import { selectBand, type BandChoice, type SweepPoint } from './calibration/sweep';
import { isTtsBlocked, RoomSiren, speak, stopSpeech } from './escalation/audio';
import { LocalEscalation } from './escalation/localEscalation';
import { createHookBus, type EscalationPacket } from './hooks';
import { buildCalibrationRow } from './cloud/calibration';
import { cloudConfigured } from './cloud/config';
import { appendLocalHistory, loadAlertSettings, saveAlertSettings, type AlertSettings } from './cloud/settings';
import { fetchSession } from './cloud/supabase';
import { CloudUplink } from './cloud/uplink';
import { parseStoredSubscription, type PushSubscriptionJson } from './alerts/channels';
import { EscalationCascade } from './alerts/dispatcher';
import { buildReportPdf, downloadReport } from './session/report';
import { SessionRecorder, type OvernightSummary } from './session/session';
import { renderWaveformPng } from './session/waveformPng';
import { DEFAULT_SETTINGS, profileLabel, type ProfileSettings } from './types';
import { Dashboard } from './ui/Dashboard';
import { Modal } from './ui/Modal';
import { NightClock } from './ui/NightClock';
import { Onboarding, type SetupProgress } from './ui/Onboarding';
import { PairingPanel } from './ui/PairingPanel';

type View = 'onboarding' | 'clock' | 'dashboard';

/** UUID for Supabase; falls back only where randomUUID is missing. */
function newId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function App() {
  const [settings, setSettings] = useState<ProfileSettings>(DEFAULT_SETTINGS);
  const [view, setView] = useState<View>('onboarding');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<SetupProgress | null>(null);
  const [sweep, setSweep] = useState<SweepPoint[]>([]);
  const [choice, setChoice] = useState<BandChoice | null>(null);
  const [lbt, setLbt] = useState<LbtReport | null>(null);
  const [route, setRoute] = useState<RouteReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [frame, setFrame] = useState<WorkletFrame | null>(null);
  const [status, setStatus] = useState('Not started');
  const [log, setLog] = useState<string[]>([]);
  const [tier3, setTier3] = useState<EscalationPacket | null>(null);
  const [summary, setSummary] = useState<OvernightSummary | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [clock, setClock] = useState(() => new Date());
  const [passive, setPassive] = useState<BioacousticScores | null>(null);
  const [bioStatus, setBioStatus] = useState('off');
  const [alerts, setAlerts] = useState<AlertSettings>(() => loadAlertSettings());
  const [showAlerts, setShowAlerts] = useState(false);

  const audioRef = useRef<BreathBudAudio | null>(null);
  const bioRef = useRef<BioacousticsSession | null>(null);
  const bioStateRef = useRef('');
  const recorder = useRef(new SessionRecorder());
  const escalation = useRef<LocalEscalation | null>(null);
  const hooks = useRef(createHookBus());
  const lastHookAt = useRef(0);
  const sampleRateRef = useRef(48000);
  const uplink = useRef<CloudUplink | null>(null);
  const cascade = useRef<EscalationCascade | null>(null);
  const armedAtRef = useRef(0);
  const activeAlertIdRef = useRef<string | null>(null);
  const sessionIdRef = useRef('');
  const alertsRef = useRef(alerts);
  const settingsRef = useRef(settings);
  const passiveRef = useRef<BioacousticScores | null>(null);

  useEffect(() => {
    alertsRef.current = alerts;
    saveAlertSettings(alerts);
  }, [alerts]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(
    () => () => {
      bioRef.current?.stop();
      bioRef.current = null;
    },
    [],
  );

  const pushLog = useCallback((message: string) => {
    setLog((prev) => {
      const line = `${new Date().toLocaleTimeString()} ${message}`;
      return [...prev.slice(-79), line];
    });
  }, []);

  const handleRemoteEscalation = useCallback(
    async (packet: EscalationPacket) => {
      const current = alertsRef.current;
      armedAtRef.current = Date.now();
      let remotePush: PushSubscriptionJson[] = [];
      if (cloudConfigured()) {
        // Never let a slow REST lookup delay the local ladder or the ntfy send.
        // The push subscription is an optimisation; 2 s is the whole budget.
        try {
          remotePush = await Promise.race([
            fetchSession(current.pairCode).then((row) =>
              (row?.push_subscriptions ?? [])
                .map((entry) => (typeof entry === 'string' ? parseStoredSubscription(entry) : (entry as PushSubscriptionJson)))
                .filter((entry): entry is PushSubscriptionJson => Boolean(entry?.endpoint && entry?.keys)),
            ),
            new Promise<PushSubscriptionJson[]>((resolve) => window.setTimeout(() => resolve([]), 2000)),
          ]);
        } catch {
          pushLog('Could not read the caregiver Push subscription. ntfy fallback stands.');
        }
      }
      const primary = { ...current.caregiver1 };
      if (remotePush.length > 0 && !primary.pushEnabled) {
        primary.pushEnabled = true;
        primary.pushSubscription = JSON.stringify(remotePush[0]);
      }
      const nextAlertId = newId();
      activeAlertIdRef.current = nextAlertId;
      cascade.current?.arm({
        packet,
        pairCode: current.pairCode,
        caregivers: [primary, current.caregiver2],
        addressText: current.addressText,
        patientPhone: current.patientPhone,
        demo: settingsRef.current.demo,
        gps: current.gps,
      });
      uplink.current?.setActiveAlert(nextAlertId);
    },
    [pushLog],
  );

  // Mobile browsers suspend the AudioContext on lock or a switch away. Resume it
  // when the page is visible again and on the first user gesture.
  useEffect(() => {
    const wake = () => {
      if (audioRef.current) void audioRef.current.resume();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') wake();
    };
    window.addEventListener('pointerdown', wake);
    window.addEventListener('keydown', wake);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('pointerdown', wake);
      window.removeEventListener('keydown', wake);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  useEffect(() => {
    const up = new CloudUplink({ onStatus: pushLog });
    uplink.current = up;
    const offTelemetry = hooks.current.registerTelemetry1Hz((t) => up.onTelemetry1Hz(t));
    const offTier3 = hooks.current.registerTier3Escalation(handleRemoteEscalation);
    return () => {
      offTelemetry();
      offTier3();
      up.stop();
      uplink.current = null;
    };
  }, [handleRemoteEscalation, pushLog]);

  useEffect(() => {
    const instance = new EscalationCascade({
      onLog: pushLog,
      pollRemoteAck: async () => {
        const current = alertsRef.current;
        if (!cloudConfigured()) return false;
        try {
          const row = await fetchSession(current.pairCode);
          if (!row?.alert_acked_at) return false;
          if (row.active_alert_id && activeAlertIdRef.current && row.active_alert_id !== activeAlertIdRef.current) {
            return false;
          }
          if (row.active_alert_id && row.active_alert_id === activeAlertIdRef.current) return true;
          const at = Date.parse(row.alert_acked_at);
          return Number.isFinite(at) && at > armedAtRef.current;
        } catch {
          return false;
        }
      },
    });
    cascade.current = instance;
    return () => {
      instance.dispose();
      cascade.current = null;
    };
  }, [pushLog]);

  const handleFrame = useCallback(
    (f: WorkletFrame) => {
      setFrame(f);
      if (bioStateRef.current !== f.telemetry.state) {
        bioStateRef.current = f.telemetry.state;
        bioRef.current?.setState(f.telemetry.state);
      }
      recorder.current.push(f.telemetry, f.tsMs);
      uplink.current?.setStatus(f.telemetry.state);
      escalation.current?.observe(
        {
          state: f.telemetry.state,
          tier: f.telemetry.tier,
          micRms: f.micRms,
          bpm: f.telemetry.bpm,
          sqi: f.telemetry.sqi,
          apneaS: f.telemetry.apneaS,
          bodyPresent: f.telemetry.bodyPresent,
        },
        f.tsMs,
      );
      if (f.tsMs - lastHookAt.current >= 1000) {
        lastHookAt.current = f.tsMs;
        const p = passiveRef.current;
        hooks.current.emitTelemetry1Hz({
          tsMs: f.tsMs,
          state: f.telemetry.state,
          fault: f.telemetry.fault,
          bpm: f.telemetry.bpm,
          sqi: f.telemetry.sqi,
          apneaS: f.telemetry.apneaS,
          lockedRangeCm: f.telemetry.lockedRangeCm,
          bodyPresent: f.telemetry.bodyPresent,
          displacementMm: f.telemetry.displacementMm,
          paradoxCorr: f.telemetry.paradoxCorr,
          hilbert: f.telemetry.hilbert,
          coughEvent: p?.coughEvent ?? false,
          wheezeProb: p?.wheezeProb ?? 0,
          gaspEvent: p?.gaspEvent ?? false,
        });
      }
    },
    [],
  );

  const start = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setSweep([]);
    setChoice(null);
    setLbt(null);
    setRoute(null);
    setLog([]);
    recorder.current = new SessionRecorder();
    setPassive(null);
    setBioStatus('off');
    bioStateRef.current = '';
    setStep({ index: 0, total: 5, label: 'Opening the microphone…', ratio: 0.05 });

    try {
      const audio = await BreathBudAudio.create();
      audioRef.current = audio;
      sampleRateRef.current = audio.sampleRate;
      void forceSpeakerSink(audio.ctx);
      audio.onStatus((s) => setStatus(s.message));
      // Subscribe before the engine starts: `start()` resolves only after the
      // worklet is already producing frames, so registering afterwards dropped
      // the first telemetry blocks on every run.
      audio.onFrame(handleFrame);

      setStep({ index: 1, total: 5, label: 'Checking the audio route…', ratio: 0.15 });
      const devices = await navigator.mediaDevices.enumerateDevices();
      const routeReport = checkRoute(devices.map((d) => ({ kind: d.kind, label: d.label })));
      setRoute(routeReport);
      if (!routeReport.ok) throw new Error(routeReport.reason);

      setStep({ index: 2, total: 5, label: 'Listening before talking (500 ms)…', ratio: 0.3 });
      const runLbt = async (): Promise<LbtReport> => {
        const reports: LbtReport[] = [];
        for (let i = 0; i < 5; i++) {
          reports.push(lbtFromSpectrum(audio.readSpectrum(), audio.sampleRate));
          await new Promise((r) => window.setTimeout(r, 100));
        }
        return mergeLbt(reports);
      };
      const lbtReport = await runLbt();
      // Frequencies already busy; selectBand skips any window that overlaps one.
      const occupied: number[] = lbtReport.occupied ? [lbtReport.peakHz] : [];
      setLbt(lbtReport);

      const forceNoise = settings.whiteNoise || settings.hearingAid || settings.age !== 0;
      let band: BandChoice;
      if (forceNoise) {
        band = {
          mode: 'white_noise',
          fLow: 6000,
          fHigh: 16000,
          snrDb: lbtReport.marginDb,
          reason: 'Profile selected the 6-16 kHz white-noise band without ultrasonic sweep.',
        };
      } else {
        setStep({ index: 3, total: 5, label: 'Sweeping 16.5-21.5 kHz…', ratio: 0.45 });
        const points = await runSweep(
          {
            sampleRate: audio.sampleRate,
            spectrum: () => audio.readSpectrum(),
            play: (freqHz, ms, onToneActive) => audio.playTone(freqHz, ms, 0.5, onToneActive),
          },
          {
            onStep: (done, total, point) => {
              setSweep((prev) => [...prev, point]);
              setStep({
                index: 3,
                total: 5,
                label: `Sweep ${(point.freqHz / 1000).toFixed(1)} kHz`,
                detail: `${point.snrDb.toFixed(1)} dB above the microphone floor`,
                ratio: 0.45 + 0.4 * (done / total),
              });
            },
          },
        );
        band = selectBand(points, { sampleRate: audio.sampleRate, occupiedHz: occupied });
      }
      setChoice(band);
      pushLog(band.reason);

      setStep({ index: 4, total: 5, label: 'Loading the DSP and starting the sentinel…', ratio: 0.95 });
      await audio.loadWasm();
      await audio.start({
        mode: band.mode,
        age: settings.age,
        fLow: band.fLow,
        fHigh: band.fHigh,
        apneaSec: settings.demo ? 12 : 15,
        cpap: settings.cpap,
      });

      const siren = new RoomSiren(audio.ctx);
      escalation.current = new LocalEscalation(
        {
          speak: (text) => speak(text),
          stopSpeech,
          startSiren: () => siren.start(),
          stopSiren: () => siren.stop(),
          renderPng: () => renderWaveformPng(recorder.current.waveform(), Math.min(30, recorder.current.seconds)),
          isSelfAudioPlaying: (ts) => siren.playing || isTtsBlocked(ts),
          onTier3: (packet) => {
            setTier3(packet);
            pushLog('Tier 3 packet ready. Calling the caregiver channels.');
            hooks.current.emitTier3Escalation(packet);
          },
          onClosed: () => {
            // A vocal/auto close is still an acknowledgement. Clear the cloud id
            // too, otherwise the caregiver watch view keeps an active alert even
            // though the local ladder has been silenced.
            activeAlertIdRef.current = null;
            cascade.current?.acknowledge('bedside');
            uplink.current?.setActiveAlert(null);
            setAcknowledged(true);
            window.setTimeout(() => setAcknowledged(false), 5000);
          },
          log: pushLog,
        },
        () => audio.ack(),
      );

      // Stage 5: publish the session and start the 1 Hz cloud uplink. With no
      // Supabase config this is skipped and the local ladder above is the whole
      // product, exactly as in Stage 4.
      if (cloudConfigured()) {
        const current = alertsRef.current;
        sessionIdRef.current = newId();
        void uplink.current?.start({
          pairCode: current.pairCode,
          sessionId: sessionIdRef.current,
          profile: {
            age: settings.age,
            cpap: settings.cpap,
            hearingAid: settings.hearingAid,
            whiteNoise: settings.whiteNoise,
            demo: settings.demo,
            label: profileLabel(settings),
          },
          addressText: current.addressText,
          patientPhone: current.patientPhone,
          demo: settings.demo,
          shareToken: current.shareToken,
        });

        // Calibration metadata leaves after the sweep has settled: anonymous
        // model/OS/SNR only, never audio and never a device identifier.
        window.setTimeout(() => {
          void buildCalibrationRow({
            userAgent: navigator.userAgent,
            sampleRate: audio.sampleRate,
            lbt: lbtReport,
            choice: band,
          })
            .then((row) => uplink.current?.submitCalibration(row))
            .catch(() => undefined);
        }, 3000);
      }

      // Stage 4: raw frames go worklet -> worker over a private MessageChannel.
      // Only scalars come back, and only scalars are folded into the engine.
      const bio = BioacousticsSession.start(audio, {
        sampleRate: audio.sampleRate,
        cpap: settings.cpap,
        hearEndpoint: import.meta.env.VITE_HEAR_ENDPOINT ?? '',
        hearToken: import.meta.env.VITE_HEAR_TOKEN ?? '',
        onScores: (s) => {
          passiveRef.current = s;
          audio.setPassiveAudio(s);
          recorder.current.notePassive(s, s.tsMs);
          hooks.current.emitPassiveAudioScores(s);
          setPassive(s);
        },
        onStatus: (st) => {
          setBioStatus(st.message);
          pushLog(st.message);
        },
      });
      bioRef.current = bio;

      pushLog(`Engine started at ${audio.sampleRate} Hz.`);
      pushLog('Passive bioacoustics worker started (0 bytes audio saved).');
      setStatus('Running');
      setStep(null);
      setBusy(false);
      setView('clock');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      pushLog(`Setup failed: ${message}`);
      setBusy(false);
      setStep(null);
      const audio = audioRef.current;
      audioRef.current = null;
      bioRef.current?.stop();
      bioRef.current = null;
      setBioStatus('off');
      if (audio) void audio.stop();
    }
  }, [busy, handleFrame, pushLog, settings]);

  const acknowledge = useCallback(() => {
    activeAlertIdRef.current = null;
    audioRef.current?.ack();
    escalation.current?.acknowledge();
    cascade.current?.acknowledge('bedside');
    uplink.current?.setActiveAlert(null);
    setAcknowledged(true);
    window.setTimeout(() => setAcknowledged(false), 5000);
  }, []);

  const openReport = useCallback(() => {
    const recorderInstance = recorder.current;
    setSummary(recorderInstance.summary());
  }, []);

  const downloadSummary = useCallback(() => {
    const s = summary ?? recorder.current.summary();
    const bytes = buildReportPdf({
      summary: s,
      waveform: recorder.current.waveform(),
      bpmTrend: recorder.current.bpmTrend(),
      profile: profileLabel(settings),
      hearUploads: Boolean(import.meta.env.VITE_HEAR_ENDPOINT),
    });
    downloadReport(bytes);
  }, [settings, summary]);

  const opsFinalizeSession = useCallback((finalSummary: OvernightSummary) => {
    if (!cloudConfigured()) return;
    void uplink.current?.finish(finalSummary, alertsRef.current.shareToken);
  }, []);

  const endSession = useCallback(() => {
    const finalSummary = recorder.current.summary();
    setSummary(finalSummary);
    appendLocalHistory({
      startedAt: finalSummary.startedAt,
      endedAt: finalSummary.endedAt,
      bpmMin: finalSummary.bpmMin,
      bpmAvg: finalSummary.bpmAvg,
      bpmMax: finalSummary.bpmMax,
      apneaCount: finalSummary.apneaCount,
      osaCount: finalSummary.osaCount,
      coughCount: finalSummary.coughCount,
      wheezeCount: finalSummary.wheezeCount,
      bedExits: finalSummary.bedExits,
      avgSqi: finalSummary.avgSqi,
    });
    // Silence the siren/TTS and clear the cloud alert before the session is
    // marked finished. Nulling the escalation directly left the alarm stream
    // (and its AudioContext nodes) running after the night.
    activeAlertIdRef.current = null;
    uplink.current?.setActiveAlert(null);
    escalation.current?.acknowledge();
    escalation.current = null;

    opsFinalizeSession(finalSummary);

    bioRef.current?.stop();
    bioRef.current = null;
    bioStateRef.current = '';
    setPassive(null);
    setBioStatus('off');
    const audio = audioRef.current;
    audioRef.current = null;
    cascade.current?.dispose();
    if (audio) void audio.stop();
    setFrame(null);
    setStatus('Session ended');
    setView('onboarding');
    setChoice(null);
    setSweep([]);
    setLbt(null);
    setRoute(null);
  }, [opsFinalizeSession]);

  const tier3Url = useMemo(() => (tier3?.waveformPng ? URL.createObjectURL(tier3.waveformPng) : null), [tier3]);
  useEffect(() => {
    return () => {
      if (tier3Url) URL.revokeObjectURL(tier3Url);
    };
  }, [tier3Url]);

  const clockText = `${String(clock.getHours()).padStart(2, '0')}:${String(clock.getMinutes()).padStart(2, '0')}`;
  const placementWarning = !!frame?.telemetry.locked && frame.telemetry.lockedRangeCm > 0 && frame.telemetry.lockedRangeCm < 25;

  if (view === 'onboarding') {
    return (
      <Onboarding
        settings={settings}
        onChange={setSettings}
        alerts={alerts}
        onAlertsChange={setAlerts}
        onAlertsLog={pushLog}
        onStart={() => void start()}
        busy={busy}
        step={step}
        sweep={sweep}
        choice={choice}
        lbt={lbt}
        route={route}
        error={error}
      />
    );
  }

  if (view === 'clock') {
    return (
      <NightClock
        telemetry={frame?.telemetry ?? null}
        clock={clockText}
        status={status}
        demo={settings.demo}
        placementWarning={placementWarning}
        acknowledged={acknowledged}
        onOkay={acknowledge}
        onDashboard={() => setView('dashboard')}
        onReport={openReport}
      />
    );
  }

  return (
    <>
      <Dashboard
        frame={frame}
        sampleRate={sampleRateRef.current}
        log={log}
        choice={choice}
        passive={passive}
        bioStatus={bioStatus}
        onBack={() => setView('clock')}
        onReport={openReport}
        onAlerts={() => setShowAlerts(true)}
        onEnd={endSession}
      />

      {showAlerts && (
        <Modal title="Caregiver alerts" onClose={() => setShowAlerts(false)}>
          <PairingPanel settings={alerts} onChange={setAlerts} onLog={pushLog} />
        </Modal>
      )}

      {tier3 && (
        <Modal title="Tier 3 caregiver packet" onClose={() => setTier3(null)}>
          <p className="hint">{tier3.trigger}</p>
          <p className="hint">
            Caregiver 1 is being contacted now over every configured channel. Caregiver 2 follows after 30 s, or 10 s
            in demo mode, unless someone acknowledges first.
          </p>
          {tier3Url ? (
            <img src={tier3Url} alt="Last 30 seconds of chest displacement" />
          ) : (
            <p className="hint">The waveform image was not available.</p>
          )}
          <div className="row">
            <button
              onClick={() => {
                if (!tier3Url) return;
                const a = document.createElement('a');
                a.href = tier3Url;
                a.download = 'breathbud-escalation.png';
                a.click();
              }}
            >
              Save PNG
            </button>
            <button className="primary" onClick={() => setTier3(null)}>
              Close
            </button>
          </div>
        </Modal>
      )}

      {summary && (
        <Modal title="Morning respiratory summary" onClose={() => setSummary(null)}>
          <div className="stat-grid">
            <div className="metric">
              <div className="k">BPM min / avg / max</div>
              <div className="v">
                {summary.bpmMin.toFixed(1)} / {summary.bpmAvg.toFixed(1)} / {summary.bpmMax.toFixed(1)}
              </div>
            </div>
            <div className="metric">
              <div className="k">Session</div>
              <div className="v">{summary.minutes.toFixed(1)} min</div>
            </div>
            <div className="metric">
              <div className="k">Escalations / OSA</div>
              <div className="v">
                {summary.apneaCount} / {summary.osaCount}
              </div>
            </div>
            <div className="metric">
              <div className="k">Bed exits / average SQI</div>
              <div className="v">
                {summary.bedExits} / {summary.avgSqi}
              </div>
            </div>
            <div className="metric">
              <div className="k">Cough / verified wheeze</div>
              <div className="v">
                {summary.coughCount} / {summary.wheezeCount}
              </div>
            </div>
          </div>
          <p className="hint">
            The PDF is built on this device from the numbers above. BreathBud is a safety aid, not a diagnostic device.
          </p>
          <div className="row">
            <button className="primary" onClick={downloadSummary}>
              Download PDF
            </button>
            <button onClick={() => setSummary(null)}>Close</button>
          </div>
        </Modal>
      )}
    </>
  );
}
