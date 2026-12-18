import type { BandChoice, SweepPoint } from '../calibration/sweep';
import type { LbtReport } from '../calibration/measure';
import type { RouteReport } from '../calibration/route';
import type { AlertSettings } from '../cloud/settings';
import { cloudConfigured } from '../cloud/config';
import type { ProfileSettings } from '../types';
import { PairingPanel } from './PairingPanel';
import { useState } from 'react';

/** True on an iPhone/iPad browser that is not running as an installed app. */
function isIosBrowserNotInstalled(): boolean {
  if (typeof navigator === 'undefined' || typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent || '';
  const ios = /iPad|iPhone|iPod/.test(ua) || (ua.includes('Macintosh') && 'ontouchend' in document);
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios && !standalone;
}

export interface SetupProgress {
  index: number;
  total: number;
  label: string;
  detail?: string;
  ratio?: number;
}

interface Props {
  settings: ProfileSettings;
  onChange: (s: ProfileSettings) => void;
  alerts: AlertSettings;
  onAlertsChange: (a: AlertSettings) => void;
  onAlertsLog: (message: string) => void;
  onStart: () => void;
  busy: boolean;
  step: SetupProgress | null;
  sweep: SweepPoint[];
  choice: BandChoice | null;
  lbt: LbtReport | null;
  route: RouteReport | null;
  error: string | null;
}

const AGES: Array<{ value: 0 | 1 | 2; label: string; note: string }> = [
  { value: 0, label: 'Adult', note: '0.10-0.65 Hz' },
  { value: 1, label: 'Child', note: '0.20-1.00 Hz' },
  { value: 2, label: 'Infant', note: '0.35-1.35 Hz' },
];

function Toggle({
  label,
  note,
  on,
  onToggle,
}: {
  label: string;
  note: string;
  on: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="toggle">
      <div>
        {label}
        <span>{note}</span>
      </div>
      <button className={on ? 'switch on' : 'switch'} onClick={onToggle} aria-pressed={on} aria-label={label} />
    </div>
  );
}

export function Onboarding({
  settings,
  onChange,
  alerts,
  onAlertsChange,
  onAlertsLog,
  onStart,
  busy,
  step,
  sweep,
  choice,
  lbt,
  route,
  error,
}: Props) {
  const set = <K extends keyof ProfileSettings>(key: K, value: ProfileSettings[K]) =>
    onChange({ ...settings, [key]: value });

  const worst = sweep.length > 0 ? Math.min(...sweep.map((p) => p.snrDb)) : 0;
  const best = sweep.length > 0 ? Math.max(...sweep.map((p) => p.snrDb)) : 0;
  const snrRatio = Math.max(0, Math.min(1, (worst + 6) / 30));
  const hearsUploads = Boolean(import.meta.env.VITE_HEAR_ENDPOINT);
  const cloudOn = cloudConfigured();
  const [showIosHint, setShowIosHint] = useState(() => {
    if (!isIosBrowserNotInstalled()) return false;
    try {
      return !localStorage.getItem('bb-ios-hint-seen');
    } catch {
      return true;
    }
  });
  const closeIosHint = () => {
    try {
      localStorage.setItem('bb-ios-hint-seen', '1');
    } catch {
      // Storage may be blocked; the hint still closes for this session.
    }
    setShowIosHint(false);
  };

  return (
    <div className="onboarding">
      <header>
        <h1>BreathBud</h1>
        <p>
          A contactless breathing sentinel that runs the sonar maths on this device. The microphone stream stays
          inside the audio engine and no audio is stored.
          {hearsUploads
            ? ' With the HeAR endpoint configured, 2 s anomaly clips go to that endpoint; no other audio leaves the phone.'
            : ' No audio is uploaded.'}
          {cloudOn
            ? ' Scalar readings and alerts are shared with the cloud relay for caregiver pairing.'
            : ' No cloud and no account are needed.'}
        </p>
      </header>

      {showIosHint && (
        <section className="card">
          <h2>Using BreathBud on iPhone</h2>
          <p className="hint">
            Add BreathBud to your Home Screen (Share, then Add to Home Screen) so the browser does not suspend it.
            The iPhone side switch mutes the speaker in silent mode: turn Silent Mode off during the night.
          </p>
          <button onClick={closeIosHint}>Close</button>
        </section>
      )}

      <section className="card">
        <h2>Who is in the bed</h2>
        <div className="segmented">
          {AGES.map((a) => (
            <button
              key={a.value}
              className={settings.age === a.value ? 'active' : ''}
              onClick={() => set('age', a.value)}
            >
              {a.label}
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>{a.note}</div>
            </button>
          ))}
        </div>
        <Toggle
          label="Pet / baby white noise"
          note="6-16 kHz noise instead of ultrasound. Gentler for dogs, cats and children."
          on={settings.whiteNoise}
          onToggle={() => set('whiteNoise', !settings.whiteNoise)}
        />
        <Toggle
          label="CPAP companion"
          note="Keeps monitoring next to a CPAP machine and watches for mask leaks."
          on={settings.cpap}
          onToggle={() => set('cpap', !settings.cpap)}
        />
        <Toggle
          label="Hearing aid"
          note="White-noise band at low level, away from hearing-aid feedback bands."
          on={settings.hearingAid}
          onToggle={() => set('hearingAid', !settings.hearingAid)}
        />
        <Toggle
          label="Demo timing"
          note="12 s apnea notice and a 20 s fall timer. Badged on every screen."
          on={settings.demo}
          onToggle={() => set('demo', !settings.demo)}
        />
      </section>

      <section className="card">
        <h2>Placement</h2>
        <div className="placement">
          <svg width="72" height="72" viewBox="0 0 72 72" aria-hidden="true">
            <rect x="2" y="2" width="68" height="68" rx="12" fill="#0f0f12" stroke="#1d1d22" />
            <rect x="40" y="30" width="20" height="34" rx="4" fill="#1f2933" stroke="#22d3ee" />
            <circle cx="50" cy="36" r="2" fill="#22d3ee" />
            <path d="M40 44 C28 44 28 30 16 30" stroke="#4ade80" strokeWidth="2" fill="none" />
            <path d="M40 50 C26 50 26 38 12 38" stroke="#4ade80" strokeWidth="1.5" fill="none" opacity="0.5" />
          </svg>
          <p className="hint">
            Put the phone on the nightstand <strong>40-100 cm</strong> from the chest, speaker and microphone facing
            the bed. Keep it at least 25 cm away if you have a pacemaker or ICD. Do not place it on a vibrating air
            mattress or a thin table.
          </p>
        </div>
      </section>

      <section className="card">
        <h2>Calibration</h2>
        <div className="progress">
          <div style={{ width: `${step ? Math.round(((step.ratio ?? (step.index + 1) / step.total) * 100)) : 0}%` }} />
        </div>
        <div className="step-label">{step ? step.label : 'Ready. The wizard takes about 3 seconds.'}</div>
        {step?.detail && <div className="step-label">{step.detail}</div>}

        <div className="step-label">
          Ultrasonic SNR bar
          <div className="progress" style={{ marginTop: 6 }}>
            <div style={{ width: `${Math.round(snrRatio * 100)}%`, background: worst >= 10 ? 'var(--green)' : 'var(--amber)' }} />
          </div>
        </div>
        {sweep.length > 0 && (
          <div className="step-label">
            {sweep.length} steps · worst {worst.toFixed(1)} dB · best {best.toFixed(1)} dB
          </div>
        )}
        {lbt && (
          <div className="step-label">
            Listen-before-talk: {lbt.occupied ? `band busy near ${(lbt.peakHz / 1000).toFixed(1)} kHz` : 'quiet band'} (
            {lbt.marginDb.toFixed(1)} dB margin)
          </div>
        )}
        {choice && (
          <div className="step-label">
            Selected:{' '}
            {choice.mode === 'white_noise'
              ? '6-16 kHz white noise'
              : `${(choice.fLow / 1000).toFixed(1)}-${(choice.fHigh / 1000).toFixed(1)} kHz chirp`}{' '}
            — {choice.reason}
          </div>
        )}
        {route && <div className="step-label">Route: {route.label}</div>}

        {error && <div className="error">{error}</div>}

        <button className="primary" onClick={onStart} disabled={busy}>
          {busy ? 'Calibrating…' : 'Start monitoring'}
        </button>
        <p className="hint">
          The start button opens the microphone. Keep the room quiet for three seconds while the sweep measures which
          ultrasonic band your speaker and microphone can hear.
        </p>
      </section>

      <section className="card">
        <h2>Caregiver alerts (optional)</h2>
        <p className="hint">
          Pair a phone in another room. The bedside app keeps working with no cloud: Tier 1 speech and the Tier 2 siren
          are local, and a browser can send a plain ntfy.sh alert without any account.
        </p>
        <details className="pairing-shell">
          <summary>Pair a caregiver, test channels and get the report link</summary>
          <PairingPanel settings={alerts} onChange={onAlertsChange} onLog={onAlertsLog} />
        </details>
      </section>

      <p className="hint">
        BreathBud is a safety aid, not a diagnostic device, and it does not call emergency services by itself.
      </p>
    </div>
  );
}
