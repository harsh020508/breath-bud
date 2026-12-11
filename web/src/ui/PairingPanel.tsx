import { useCallback, useEffect, useMemo, useState } from 'react';
import { CLOUD_CONFIG, cloudConfigured, relayConfigured } from '../cloud/config';
import { rotatePairCode, type AlertSettings, type CaregiverConfig } from '../cloud/settings';
import { ntfyTopicFor, reportUrl, watchUrl } from '../alerts/pairCode';
import { qrDataUrl } from '../alerts/qr';
import {
  caregiverChannels,
  hasChannel,
  plainAlertText,
  postDirectNtfy,
  postEscalate,
  type WirePayload,
} from '../alerts/channels';
import { sendPushTest, subscribeToPush } from '../alerts/push';
import { verifyPairCode } from '../cloud/uplink';

interface Props {
  settings: AlertSettings;
  onChange: (next: AlertSettings) => void;
  onLog?: (message: string) => void;
}

type TestState = 'idle' | 'sending' | 'sent' | 'failed';

function CaregiverFields({
  caregiver,
  onChange,
}: {
  caregiver: CaregiverConfig;
  onChange: (patch: Partial<CaregiverConfig>) => void;
}) {
  return (
    <div className="caregiver-block">
      <div className="row">
        <input
          aria-label="Caregiver label"
          value={caregiver.label}
          maxLength={40}
          onChange={(e) => onChange({ label: e.target.value })}
          placeholder="Name (optional)"
        />
      </div>
      <label className="field">
        <span>ntfy topic on their phone</span>
        <input
          value={caregiver.ntfyTopic}
          maxLength={64}
          onChange={(e) => onChange({ ntfyTopic: e.target.value.replace(/[^A-Za-z0-9_-]/g, '') })}
          placeholder="breathbud-family-… "
        />
      </label>
      <label className="field">
        <span>Telegram bot token (optional)</span>
        <input
          value={caregiver.telegramBotToken}
          maxLength={120}
          onChange={(e) => onChange({ telegramBotToken: e.target.value })}
          placeholder="123456789:AA…"
          autoComplete="off"
        />
      </label>
      <label className="field">
        <span>Telegram chat id</span>
        <input
          value={caregiver.telegramChatId}
          maxLength={40}
          onChange={(e) => onChange({ telegramChatId: e.target.value })}
          placeholder="-1001234567890"
          autoComplete="off"
        />
      </label>
      <div className="hint">
        {caregiver.pushEnabled ? 'Web Push enabled on this device.' : 'Web Push not enabled on this device.'}
      </div>
    </div>
  );
}

export function PairingPanel({ settings, onChange, onLog }: Props) {
  const [watchQr, setWatchQr] = useState<string | null>(null);
  const [reportQr, setReportQr] = useState<string | null>(null);
  const [test, setTest] = useState<TestState>('idle');
  const [verify, setVerify] = useState<'idle' | 'checking' | 'ok' | 'missing'>('idle');
  const [pushBusy, setPushBusy] = useState(false);
  const [geoBusy, setGeoBusy] = useState(false);
  const [copy, setCopy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const origin = useMemo(() => (typeof window === 'undefined' ? 'https://example.invalid' : window.location.origin), []);
  const watchLink = watchUrl(origin, settings.pairCode);
  const reportLink = reportUrl(origin, settings.shareToken);

  useEffect(() => {
    let cancelled = false;
    void qrDataUrl(watchLink).then((url) => {
      if (!cancelled) setWatchQr(url);
    });
    return () => {
      cancelled = true;
    };
  }, [watchLink]);

  useEffect(() => {
    let cancelled = false;
    void qrDataUrl(reportLink).then((url) => {
      if (!cancelled) setReportQr(url);
    });
    return () => {
      cancelled = true;
    };
  }, [reportLink]);

  const patch = useCallback((next: Partial<AlertSettings>) => onChange({ ...settings, ...next }), [onChange, settings]);

  const setCaregiver = useCallback(
    (index: 1 | 2, caregiverPatch: Partial<CaregiverConfig>) => {
      const key = index === 1 ? 'caregiver1' : 'caregiver2';
      onChange({ ...settings, [key]: { ...settings[key], ...caregiverPatch } });
    },
    [onChange, settings],
  );

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopy(label);
      window.setTimeout(() => setCopy(null), 2000);
    } catch {
      setCopy(null);
    }
  };

  const rotate = () => {
    onChange(rotatePairCode(settings));
    onLog?.('Pair code rotated. Old watch links are now dead.');
  };

  const useTopic = () => {
    const topic = ntfyTopicFor(settings.pairCode);
    onChange({ ...settings, caregiver1: { ...settings.caregiver1, ntfyTopic: topic } });
  };

  const enablePush = async () => {
    setPushBusy(true);
    setError(null);
    const sub = await subscribeToPush(CLOUD_CONFIG.vapidPublicKey);
    setPushBusy(false);
    if (!sub) {
      setError('Web Push needs a VAPID key (VITE_VAPID_PUBLIC_KEY) and a service worker in a secure context.');
      return;
    }
    const caregiver = {
      ...settings.caregiver1,
      pushEnabled: true,
      pushSubscription: JSON.stringify(sub),
    };
    onChange({ ...settings, caregiver1: caregiver });
    if (relayConfigured()) {
      const ok = await sendPushTest(CLOUD_CONFIG.workerUrl, sub);
      onLog?.(ok ? 'Web Push test sent.' : 'Web Push subscription saved; test delivery failed.');
    } else {
      onLog?.('Web Push subscription saved. Deploy the relay to deliver it.');
    }
  };

  const useLocation = () => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setError('This browser has no geolocation.');
      return;
    }
    setGeoBusy(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setGeoBusy(false);
        patch({ gps: { lat: Math.round(pos.coords.latitude * 1e5) / 1e5, lng: Math.round(pos.coords.longitude * 1e5) / 1e5 } });
      },
      () => {
        setGeoBusy(false);
        setError('Location permission was denied.');
      },
      { maximumAge: 60_000, timeout: 8_000 },
    );
  };

  const sendTestAlert = async () => {
    setTest('sending');
    setError(null);
    const channels = caregiverChannels(settings.caregiver1, CLOUD_CONFIG.ntfyServer);
    if (!hasChannel(channels) && !relayConfigured()) {
      setTest('failed');
      setError('Add an ntfy topic or Telegram chat first, or deploy the relay.');
      return;
    }
    const payload: WirePayload = {
      pair_code: settings.pairCode,
      trigger: 'TEST: this is a BreathBud test alert. No emergency.',
      state: 'TIERED_ESCALATION',
      bpm: 14,
      sqi: 62,
      apnea_s: 22,
      ...(settings.addressText ? { address_text: settings.addressText } : {}),
      ...(settings.patientPhone ? { patient_phone: settings.patientPhone } : {}),
      ...(settings.gps ? { gps: settings.gps } : {}),
      channels,
      demo: true,
    };
    let ok = false;
    if (relayConfigured()) {
      ok = (await postEscalate(CLOUD_CONFIG.workerUrl, payload)).ok;
    } else if (channels.ntfy) {
      const { title, message } = plainAlertText(payload);
      ok = await postDirectNtfy(CLOUD_CONFIG.ntfyServer, channels.ntfy.topic, title, message);
    }
    setTest(ok ? 'sent' : 'failed');
    onLog?.(ok ? 'Test alert sent.' : 'Test alert failed to send.');
  };

  const checkPairing = async () => {
    if (!cloudConfigured()) {
      setError('Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to verify pairing.');
      return;
    }
    setVerify('checking');
    const ok = await verifyPairCode(settings.pairCode);
    setVerify(ok ? 'ok' : 'missing');
  };

  return (
    <div className="pairing">
      <section className="card">
        <div className="panel-title">
          <span>Caregiver pair code</span>
          <span>{verify === 'ok' ? 'cloud row found' : verify === 'missing' ? 'no row yet' : '128-bit capability'}</span>
        </div>
        <div className="pair-grid">
          <div className="pair-qr">
            {watchQr ? <img src={watchQr} alt="QR code for the caregiver watch page" width={180} height={180} /> : <div className="qr-fallback">QR unavailable</div>}
            <div className="hint">Scan to watch live</div>
          </div>
          <div className="pair-details">
            <code className="pair-code">{settings.pairCode}</code>
            <div className="row">
              <button onClick={() => void copyText('watch', watchLink)}>{copy === 'watch' ? 'Copied' : 'Copy watch link'}</button>
              <button onClick={rotate}>Rotate code</button>
            </div>
            <div className="row">
              <button onClick={() => void checkPairing()} disabled={verify === 'checking'}>
                {verify === 'checking' ? 'Checking…' : 'Verify pairing'}
              </button>
              <button className="ghost" onClick={useTopic}>
                Use default ntfy topic
              </button>
            </div>
            <p className="hint">
              Anyone with this code can watch the live six-state badge and BPM. It never grants audio, and rotating it
              locks out old links.
            </p>
          </div>
        </div>
      </section>

      <section className="card">
        <div className="panel-title">
          <span>Caregiver 1 · first call</span>
          <span>immediate</span>
        </div>
        <CaregiverFields caregiver={settings.caregiver1} onChange={(p) => setCaregiver(1, p)} />
        <div className="row">
          <button onClick={() => void enablePush()} disabled={pushBusy}>
            {pushBusy ? 'Enabling…' : 'Enable Web Push on this device'}
          </button>
          <button className="primary" onClick={() => void sendTestAlert()} disabled={test === 'sending'}>
            {test === 'sending' ? 'Sending…' : test === 'sent' ? 'Test sent' : 'Send test alert'}
          </button>
        </div>
      </section>

      <section className="card">
        <div className="panel-title">
          <span>Caregiver 2 · escalated call</span>
          <span>30 s, 10 s in demo</span>
        </div>
        <CaregiverFields caregiver={settings.caregiver2} onChange={(p) => setCaregiver(2, p)} />
      </section>

      <section className="card">
        <div className="panel-title">
          <span>Address, phone and map</span>
          <span>optional proof sheet</span>
        </div>
        <label className="field">
          <span>Patient name or room label</span>
          <input
            value={settings.patientName}
            maxLength={60}
            onChange={(e) => patch({ patientName: e.target.value })}
            placeholder="e.g. Mum, front bedroom"
          />
        </label>
        <label className="field">
          <span>Address for a caregiver or ambulance</span>
          <input
            value={settings.addressText}
            maxLength={240}
            onChange={(e) => patch({ addressText: e.target.value })}
            placeholder="Street, number, floor, door code"
          />
        </label>
        <label className="field">
          <span>Patient phone (tap-to-call on the watch page)</span>
          <input
            value={settings.patientPhone}
            maxLength={32}
            onChange={(e) => patch({ patientPhone: e.target.value })}
            placeholder="+44 20 7946 0000"
            inputMode="tel"
          />
        </label>
        <div className="row">
          <button onClick={useLocation} disabled={geoBusy}>
            {geoBusy ? 'Locating…' : settings.gps ? 'Update location' : 'Use current location'}
          </button>
          {settings.gps && (
            <a
              className="button"
              href={`https://maps.google.com/?q=${settings.gps.lat},${settings.gps.lng}`}
              target="_blank"
              rel="noreferrer"
            >
              Open map
            </a>
          )}
          {settings.gps && <button className="ghost" onClick={() => patch({ gps: undefined })}>Clear location</button>}
        </div>
        <p className="hint">Coordinates are rounded to about one metre and only sent inside a Tier 3 packet or a test.</p>
      </section>

      <section className="card">
        <div className="panel-title">
          <span>Doctor / family report link</span>
          <span>7 nights of scalars</span>
        </div>
        <div className="pair-grid">
          <div className="pair-qr">
            {reportQr ? <img src={reportQr} alt="QR code for the seven-night report" width={150} height={150} /> : <div className="qr-fallback">QR unavailable</div>}
          </div>
          <div className="pair-details">
            <code className="pair-code small">{settings.shareToken.slice(0, 10)}…</code>
            <button onClick={() => void copyText('report', reportLink)}>{copy === 'report' ? 'Copied' : 'Copy report link'}</button>
            <p className="hint">
              This link reveals only min/avg/max bpm, apnea, OSA, cough, wheeze, bed exits and average SQI for seven
              nights. It expires when the rows age out.
            </p>
          </div>
        </div>
      </section>

      {error && <div className="error">{error}</div>}
      <p className="hint">
        ntfy topics are public on ntfy.sh unless you self-host or use an access token. Pick an unguessable topic; the
        default derived from the pair code is strong.
      </p>
    </div>
  );
}
