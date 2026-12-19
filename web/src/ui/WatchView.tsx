import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CLOUD_CONFIG, cloudConfigured } from '../cloud/config';
import { RealtimeChannel } from '../cloud/realtime';
import { ackAlert, fetchSession, patchPushSubscriptions, type SessionRow } from '../cloud/supabase';
import { connectionLabel } from '../cloud/uplink';
import type { Telemetry1Hz } from '../hooks';
import { STATE_LABEL, isWeakSignal, sqiTone, type SentinelState } from '../wasm/abi';
import { subscribeToPush } from '../alerts/push';
import { parseStoredSubscription, type PushSubscriptionJson } from '../alerts/channels';

interface Props {
  pairCode: string;
}

const POLL_MS = 5_000;
const WAVE_POINTS = 180;

function timeAgo(iso: string | null | undefined, now: number): string {
  if (!iso) return 'never';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return 'never';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 2) return 'just now';
  if (s < 60) return `${s} s ago`;
  return `${Math.round(s / 60)} min ago`;
}

function EventFeed({ events }: { events: string[] }) {
  return (
    <div className="log watch-log">
      {events.length === 0 ? <div>No events yet.</div> : events.map((line, i) => <div key={`${line}-${i}`}>{line}</div>)}
    </div>
  );
}

export function WatchView({ pairCode }: Props) {
  const [session, setSession] = useState<SessionRow | null>(null);
  const [telemetry, setTelemetry] = useState<Telemetry1Hz | null>(null);
  const [link, setLink] = useState<'connecting' | 'live' | 'closed'>('connecting');
  const [now, setNow] = useState(() => Date.now());
  const [events, setEvents] = useState<string[]>([]);
  const [acked, setAcked] = useState(false);
  const [pushState, setPushState] = useState<'idle' | 'working' | 'enabled' | 'unsupported'>('idle');
  const [error, setError] = useState<string | null>(null);
  const wave = useRef<number[]>([]);
  const lastState = useRef<SentinelState | 'OFFLINE'>('OFFLINE');
  const apneaFlag = useRef(false);
  const coughFlag = useRef(false);
  const gaspFlag = useRef(false);
  const wheezeHigh = useRef(false);
  const ackedRef = useRef(false);
  const seenAlertId = useRef<string | null>(null);

  const pushEvent = useCallback((line: string) => {
    setEvents((prev) => {
      const stamp = new Date().toLocaleTimeString();
      return [`${stamp} ${line}`, ...prev].slice(0, 30);
    });
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // REST poll: heartbeat, status, patient identity and remote acknowledgement.
  useEffect(() => {
    if (!cloudConfigured()) return;
    let cancelled = false;
    const load = async () => {
      try {
        const row = await fetchSession(pairCode);
        if (cancelled) return;
        setSession(row);
        if (row?.latest_telemetry_json) setTelemetry((prev) => prev ?? row.latest_telemetry_json);
        if (row && row.last_heartbeat_ts) setNow(Date.now());
        if (row?.active_alert_id && row.active_alert_id !== seenAlertId.current) {
          seenAlertId.current = row.active_alert_id;
          if (!row.alert_acked_at) {
            ackedRef.current = false;
            setAcked(false);
          }
        } else if (!row?.active_alert_id) {
          seenAlertId.current = null;
          if (ackedRef.current) {
            ackedRef.current = false;
            setAcked(false);
          }
        }
        if (row?.active_alert_id && row.alert_acked_at && !ackedRef.current) {
          ackedRef.current = true;
          setAcked(true);
          pushEvent(`Alert acknowledged by ${row.alert_acked_by ?? 'a caregiver'}.`);
        }
      } catch {
        if (!cancelled) setError('Cloud relay unreachable. Retrying…');
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [pairCode, pushEvent]);

  // Realtime broadcast: 1 Hz scalar telemetry while the patient session runs.
  useEffect(() => {
    if (!cloudConfigured()) return;
    const channel = new RealtimeChannel({
      pairCode,
      onTelemetry: (t) => {
        setTelemetry(t);
        setNow(Date.now());
        wave.current = [...wave.current, t.displacementMm].slice(-WAVE_POINTS);
        if (lastState.current !== t.state) {
          const before = lastState.current === 'OFFLINE' ? 'Offline' : STATE_LABEL[lastState.current];
          pushEvent(`State: ${before} -> ${STATE_LABEL[t.state]}.`);
          lastState.current = t.state;
        }
        if (t.apneaS >= 10 && !apneaFlag.current) {
          apneaFlag.current = true;
          pushEvent(`No breath detected for ${Math.round(t.apneaS)} s.`);
        }
        if (t.apneaS < 3) apneaFlag.current = false;
        // Passive bioacoustic events are edge-triggered so the feed stays a
        // short list of real events instead of one line per second.
        if (t.coughEvent === true && !coughFlag.current) {
          coughFlag.current = true;
          pushEvent('Passive audio: cough detected.');
        }
        if (t.coughEvent !== true) coughFlag.current = false;
        if (t.gaspEvent === true && !gaspFlag.current) {
          gaspFlag.current = true;
          pushEvent('Passive audio: gasp / recovery breath.');
        }
        if (t.gaspEvent !== true) gaspFlag.current = false;
        const wheeze = t.wheezeProb ?? 0;
        if (wheeze >= 0.5 && !wheezeHigh.current) {
          wheezeHigh.current = true;
          pushEvent(`Passive audio: wheeze likelihood ${Math.round(wheeze * 100)}%.`);
        }
        if (wheeze < 0.3) wheezeHigh.current = false;
      },
      onConnection: (state) => setLink(state),
    });
    channel.connect();
    return () => channel.close();
  }, [pairCode, pushEvent]);

  // A wrong code and a missing row are indistinguishable by design (RLS).
  const stale = session ? connectionLabel(session.last_heartbeat_ts, session.status, now) : 'OFFLINE';
  const effective = telemetry ?? session?.latest_telemetry_json ?? null;
  const state: SentinelState | 'OFFLINE' = effective?.state ?? 'OFFLINE';
  const stateLabel = state === 'OFFLINE' ? 'Offline' : STATE_LABEL[state];
  const tone = effective ? sqiTone(effective.sqi) : 'bad';

  const acknowledge = useCallback(async () => {
    ackedRef.current = true;
    setAcked(true);
    pushEvent('You acknowledged the alert.');
    try {
      await ackAlert(pairCode, 'caregiver');
    } catch {
      pushEvent('Acknowledgement could not reach the cloud. The local alarm still stops.');
    }
  }, [pairCode, pushEvent]);

  const enablePush = useCallback(async () => {
    setPushState('working');
    const sub = await subscribeToPush(CLOUD_CONFIG.vapidPublicKey);
    if (!sub) {
      setPushState('unsupported');
      return;
    }
    try {
      const previous = (session?.push_subscriptions ?? [])
        .map((entry) => (typeof entry === 'string' ? parseStoredSubscription(entry) : (entry as PushSubscriptionJson)))
        .filter((entry): entry is PushSubscriptionJson => Boolean(entry?.endpoint && entry?.keys));
      const merged = [sub, ...previous.filter((p) => p.endpoint !== sub.endpoint)].slice(0, 4);
      await patchPushSubscriptions(pairCode, merged);
      setPushState('enabled');
      pushEvent('Urgent Web Push enabled on this device.');
    } catch {
      setPushState('unsupported');
      pushEvent('Web Push subscription could not be saved.');
    }
  }, [pairCode, pushEvent, session]);

  const callHref = session?.patient_phone ? `tel:${session.patient_phone.replace(/[^0-9+]/g, '')}` : null;
  const wavePath = useMemo(() => {
    const values = wave.current;
    if (values.length < 2) return '';
    let peak = 0.4;
    for (const v of values) peak = Math.max(peak, Math.abs(v));
    return values
      .map((v, i) => `${(i / (values.length - 1)) * 320},${60 - (v / peak) * 52}`)
      .join(' ');
  }, [telemetry]);

  if (!cloudConfigured()) {
    return (
      <div className="watch">
        <header className="watch-head">
          <div>
            <h1>BreathBud caregiver watch</h1>
            <p className="hint">Cloud relay is not configured on this deployment.</p>
          </div>
        </header>
        <section className="card">
          <p>
            This page needs <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_ANON_KEY</code>. The bedside app still
            monitors locally and its own alarms keep working; only the remote view is unavailable.
          </p>
        </section>
      </div>
    );
  }

  return (
    <div className="watch">
      <header className="watch-head">
        <div>
          <h1>BreathBud caregiver watch</h1>
          <p className="hint">
            Pair code <code>{pairCode.slice(0, 6)}…{pairCode.slice(-4)}</code> · updated {timeAgo(session?.last_heartbeat_ts, now)}
          </p>
        </div>
        <span className={`badge conn ${stale.toLowerCase()}`}>{stale}</span>
      </header>

      {error && <div className="error">{error}</div>}

      <section className={`card watch-live state-${state.toLowerCase()}`}>
        <div className="watch-state">
          <span className={`sqi-dot ${tone}`} />
          <strong>{stateLabel}</strong>
          {acked && <span className="badge">Acknowledged</span>}
          {link !== 'live' && <span className="badge">{link === 'connecting' ? 'Connecting…' : 'Reconnecting…'}</span>}
        </div>
        <div className="metrics">
          <div className="metric">
            <div className="k">Breathing</div>
            <div className="v">
              {effective && isWeakSignal(effective) ? (
                'Weak signal'
              ) : (
                <>
                  {effective && effective.bpm > 0 ? effective.bpm.toFixed(0) : '--'}
                  <small>bpm</small>
                </>
              )}
            </div>
          </div>
          <div className="metric">
            <div className="k">Signal quality</div>
            <div className="v">{effective ? effective.sqi : '--'}<small>/100</small></div>
          </div>
          <div className="metric">
            <div className="k">Apnea timer</div>
            <div className="v">{effective ? Math.round(effective.apneaS) : '--'}<small>s</small></div>
          </div>
          <div className="metric">
            <div className="k">Locked range</div>
            <div className="v">
              {effective && effective.lockedRangeCm > 0 ? effective.lockedRangeCm.toFixed(0) : '--'}
              <small>cm</small>
            </div>
          </div>
        </div>
        <svg className="watch-wave" viewBox="0 0 320 120" role="img" aria-label="Last minutes of chest displacement">
          <line x1="0" y1="60" x2="320" y2="60" stroke="rgba(255,255,255,0.18)" />
          {wavePath ? <polyline points={wavePath} fill="none" stroke="#4ade80" strokeWidth="2" /> : null}
        </svg>
        <p className="hint">Chest displacement, newest at the right. Scalar samples only; no audio ever reaches this page.</p>
      </section>

      <section className="card">
        <div className="panel-title">
          <span>Event feed</span>
          <span>{session?.patient_profile?.label ?? 'Patient'}</span>
        </div>
        <EventFeed events={events} />
      </section>

      <div className="row watch-actions">
        <button className="primary" onClick={() => void acknowledge()} disabled={acked}>
          {acked ? 'Acknowledged' : 'Acknowledge alert'}
        </button>
        {callHref ? (
          <a className="button" href={callHref}>
            Call patient
          </a>
        ) : (
          <button disabled title="No phone number configured on the bedside app">
            Call patient
          </button>
        )}
        <button onClick={() => void enablePush()} disabled={pushState === 'working' || pushState === 'enabled'}>
          {pushState === 'enabled'
            ? 'Urgent push enabled'
            : pushState === 'working'
              ? 'Enabling…'
              : pushState === 'unsupported'
                ? 'Push unavailable'
                : 'Enable urgent push'}
        </button>
      </div>

      <p className="hint">
        If this page says STALE or OFFLINE, the bedside phone stopped sending heartbeats. BreathBud is a safety aid, not a
        diagnostic device; call the patient and emergency services if you are worried.
      </p>
    </div>
  );
}
