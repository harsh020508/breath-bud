// The patient side of Stage 5. It owns the Realtime broadcast, the 10 s Supabase
// heartbeat, the anonymous calibration insert and the end-of-night summary.
//
// Every network path is best effort. A phone with no signal keeps doing Tier 1
// and Tier 2 locally; it just stops updating the cloud rows until the socket or
// the REST call succeeds again.

import type { Telemetry1Hz } from '../hooks';
import type { OvernightSummary } from '../session/session';
import type { SentinelState } from '../wasm/abi';
import { appendLocalHistory, type AlertSettings } from './settings';
import { parseBroadcastMessage, RealtimeChannel, type SocketFactory } from './realtime';
import {
  fetchSession,
  insertCalibration,
  insertSummary,
  patchSession,
  upsertSession,
  type CalibrationRow,
  type FetchImpl,
  type PatientProfile,
  type SessionStatus,
  type SummaryRow,
} from './supabase';

export const HEARTBEAT_MS = 10_000;

export interface UplinkOptions {
  pairCode: string;
  sessionId: string;
  profile: PatientProfile;
  addressText?: string;
  patientPhone?: string;
  demo?: boolean;
  shareToken?: string;
}

export interface UplinkDeps {
  fetchImpl?: FetchImpl;
  socketFactory?: SocketFactory;
  now?: () => number;
  onStatus?: (message: string) => void;
}

export class CloudUplink {
  private options: UplinkOptions | null = null;
  private channel: RealtimeChannel | null = null;
  private lastHeartbeat = 0;
  private lastTelemetry: Telemetry1Hz | null = null;
  private status: SessionStatus = 'CALIBRATING';
  private activeAlertId: string | null = null;
  private sessionUpserted = false;
  private stopped = false;
  /** Guards async start() against a finish()/stop() that lands mid-flight. */
  private generation = 0;

  constructor(private deps: UplinkDeps = {}) {}

  private get fetchImpl(): FetchImpl {
    return this.deps.fetchImpl ?? fetch;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  get live(): boolean {
    return this.channel?.isLive ?? false;
  }

  async start(options: UplinkOptions): Promise<void> {
    const gen = ++this.generation;
    this.options = options;
    this.stopped = false;
    this.status = 'CALIBRATING';
    this.lastHeartbeat = 0;
    // A new night must not inherit the previous night's alert id or last frame.
    this.activeAlertId = null;
    this.sessionUpserted = false;
    this.lastTelemetry = null;

    try {
      await this.upsertCurrentSession(options);
      if (gen !== this.generation || this.stopped) return;
      this.lastHeartbeat = this.now();
      this.deps.onStatus?.('Cloud session published. Caregivers can pair.');
    } catch {
      if (gen !== this.generation || this.stopped) return;
      this.deps.onStatus?.('Cloud session unavailable. Local alarms still work.');
    }
    // finish()/stop() may have run while the upsert was in flight: never open a
    // live channel after the night has ended.
    if (gen !== this.generation || this.stopped) return;

    this.channel = new RealtimeChannel({
      pairCode: options.pairCode,
      socketFactory: this.deps.socketFactory,
      onTelemetry: (t) => this.lastTelemetry = t,
      onConnection: (state) => {
        if (state === 'live') this.deps.onStatus?.('Live caregiver channel connected.');
        if (state === 'closed') this.deps.onStatus?.('Caregiver channel closed. Reconnecting…');
      },
    });
    this.channel.connect();
  }

  /** Called from the 1 Hz hook. Carries scalar values only. */
  onTelemetry1Hz(telemetry: Telemetry1Hz): void {
    if (!this.options || this.stopped) return;
    this.lastTelemetry = telemetry;
    this.channel?.broadcast(telemetry);
    const now = this.now();
    if (now - this.lastHeartbeat >= HEARTBEAT_MS) {
      this.lastHeartbeat = now;
      void this.sendHeartbeat(telemetry);
    }
  }

  setStatus(state: SentinelState): void {
    if (!this.options || this.stopped || state === this.status) return;
    this.status = state;
    void this.sendHeartbeat(this.lastTelemetry ?? null);
  }

  setActiveAlert(alertId: string | null): void {
    // finish()/stop() already cleared or ended the session. A late escalation
    // timer must not recreate the alert or flip the row back to alarming.
    if (!this.options || this.stopped) return;
    this.activeAlertId = alertId;
    // A fresh alert clears the previous night's acknowledgement so the watch
    // view does not show "Acknowledged" before anyone has tapped.
    void patchSession(
      this.options.pairCode,
      {
        last_heartbeat_ts: new Date(this.now()).toISOString(),
        active_alert_id: alertId,
        ...(alertId ? { alert_acked_at: null, alert_acked_by: null } : {}),
      },
      this.fetchImpl,
    ).catch(() => undefined);
  }

  private async upsertCurrentSession(options: UplinkOptions): Promise<void> {
    await upsertSession(
      {
        pair_code: options.pairCode,
        session_id: options.sessionId,
        status: this.status,
        patient_profile: options.profile,
        address_text: options.addressText ?? null,
        patient_phone: options.patientPhone ?? null,
        last_heartbeat_ts: new Date(this.now()).toISOString(),
        latest_telemetry_json: this.lastTelemetry,
        active_alert_id: this.activeAlertId,
        alert_acked_at: null,
        alert_acked_by: null,
      },
      this.fetchImpl,
    );
    this.sessionUpserted = true;
  }

  private async sendHeartbeat(telemetry: Telemetry1Hz | null): Promise<void> {
    if (!this.options) return;
    try {
      if (!this.sessionUpserted) {
        await this.upsertCurrentSession(this.options);
        return;
      }
      await patchSession(
        this.options.pairCode,
        {
          status: this.status,
          last_heartbeat_ts: new Date(this.now()).toISOString(),
          latest_telemetry_json: telemetry,
          active_alert_id: this.activeAlertId,
        },
        this.fetchImpl,
      );
    } catch {
      // Offline is expected; the next heartbeat retries.
    }
  }

  async submitCalibration(row: CalibrationRow): Promise<void> {
    try {
      await insertCalibration(row, this.fetchImpl);
      this.deps.onStatus?.('Anonymous calibration statistics shared.');
    } catch {
      this.deps.onStatus?.('Calibration statistics not shared.');
    }
  }

  /** Persist the night's scalars, then keep a local 7-day copy regardless. */
  async finish(summary: OvernightSummary, shareToken: string): Promise<void> {
    const options = this.options;
    if (!options) return;
    this.generation += 1;
    this.stopped = true;
    this.channel?.close();
    this.channel = null;

    appendLocalHistory({
      startedAt: summary.startedAt,
      endedAt: summary.endedAt,
      bpmMin: summary.bpmMin,
      bpmAvg: summary.bpmAvg,
      bpmMax: summary.bpmMax,
      apneaCount: summary.apneaCount,
      osaCount: summary.osaCount,
      coughCount: summary.coughCount,
      wheezeCount: summary.wheezeCount,
      bedExits: summary.bedExits,
      avgSqi: summary.avgSqi,
    });

    const row = summaryRow(options, summary, shareToken);
    if (!row) {
      await this.markOffline(options.pairCode);
      return;
    }
    try {
      await insertSummary(row, this.fetchImpl);
      this.deps.onStatus?.('Overnight summary saved. The report link is ready.');
    } catch {
      this.deps.onStatus?.('Overnight summary kept on this device only.');
    }
    await this.markOffline(options.pairCode);
  }

  stop(): void {
    this.generation += 1;
    this.stopped = true;
    this.channel?.close();
    this.channel = null;
    if (this.options) void this.markOffline(this.options.pairCode);
  }

  private async markOffline(pairCode: string): Promise<void> {
    try {
      await patchSession(
        pairCode,
        { status: 'OFFLINE', last_heartbeat_ts: new Date(this.now()).toISOString(), active_alert_id: null },
        this.fetchImpl,
      );
    } catch {
      // Nothing to do.
    }
  }
}

export function summaryRow(
  options: UplinkOptions,
  summary: OvernightSummary,
  shareToken: string,
): SummaryRow | null {
  if (!options.sessionId || summary.startedAt <= 0) return null;
  return {
    session_id: options.sessionId,
    pair_code: options.pairCode,
    share_token: shareToken,
    start_ts: new Date(summary.startedAt).toISOString(),
    end_ts: new Date(summary.endedAt || Date.now()).toISOString(),
    min_bpm: summary.bpmMin,
    avg_bpm: summary.bpmAvg,
    max_bpm: summary.bpmMax,
    apnea_count: summary.apneaCount,
    osa_count: summary.osaCount,
    cough_count: summary.coughCount,
    wheeze_count: summary.wheezeCount,
    bed_exits: summary.bedExits,
    avg_sqi: summary.avgSqi,
  };
}

/** Used by the watch view to decide STALE (12 s) versus OFFLINE (60 s). */
export function heartbeatAgeMs(lastHeartbeatIso: string | null | undefined, now = Date.now()): number {
  if (!lastHeartbeatIso) return Number.POSITIVE_INFINITY;
  const at = Date.parse(lastHeartbeatIso);
  if (!Number.isFinite(at)) return Number.POSITIVE_INFINITY;
  return Math.max(0, now - at);
}

export const STALE_AFTER_MS = 12_000;
export const OFFLINE_AFTER_MS = 60_000;

export function connectionLabel(
  heartbeatIso: string | null | undefined,
  status: SessionStatus | undefined,
  now = Date.now(),
): 'LIVE' | 'STALE' | 'OFFLINE' {
  const age = heartbeatAgeMs(heartbeatIso, now);
  if (status === 'OFFLINE' || age > OFFLINE_AFTER_MS) return 'OFFLINE';
  if (age > STALE_AFTER_MS) return 'STALE';
  return 'LIVE';
}

/** Re-exported for the watch view; keeps the wire parser in one place. */
export { parseBroadcastMessage };

/** A pairing test helper so Settings can verify RLS without sending an alert. */
export async function verifyPairCode(pairCode: string, fetchImpl: FetchImpl = fetch): Promise<boolean> {
  try {
    const row = await fetchSession(pairCode, fetchImpl);
    return row !== null;
  } catch {
    return false;
  }
}

export type { AlertSettings };
