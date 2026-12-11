// Thin REST client over Supabase. No SDK is needed for Stage 5: every call is a
// handful of headers plus a JSON body, and RLS does the authorization work.
//
// The `x-pair-code` header is what the Row-Level Security policy compares against
// `pair_code`. A wrong or missing header returns zero rows, never an error that
// reveals whether another family exists.

import type { Telemetry1Hz } from '../hooks';
import type { SentinelState } from '../wasm/abi';
import { CLOUD_CONFIG, cloudConfigured } from './config';

export type SessionStatus = SentinelState | 'OFFLINE';

export interface PatientProfile {
  age?: number;
  cpap?: boolean;
  hearingAid?: boolean;
  whiteNoise?: boolean;
  demo?: boolean;
  label?: string;
}

export interface SessionRow {
  pair_code: string;
  session_id: string;
  status: SessionStatus;
  patient_profile: PatientProfile;
  address_text: string | null;
  patient_phone: string | null;
  last_heartbeat_ts: string;
  latest_telemetry_json: Telemetry1Hz | null;
  active_alert_id: string | null;
  alert_acked_at: string | null;
  alert_acked_by: string | null;
  push_subscriptions: unknown[];
  updated_at: string;
}

export interface ReportRow {
  start_ts: string;
  end_ts: string;
  min_bpm: number | null;
  avg_bpm: number | null;
  max_bpm: number | null;
  apnea_count: number;
  osa_count: number;
  cough_count: number;
  wheeze_count: number;
  bed_exits: number;
  avg_sqi: number | null;
}

export type FetchImpl = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class CloudError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
    this.name = 'CloudError';
  }
}

function headers(pairCode?: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: CLOUD_CONFIG.supabaseAnonKey,
    Authorization: `Bearer ${CLOUD_CONFIG.supabaseAnonKey}`,
    'Content-Type': 'application/json',
    ...(pairCode ? { 'x-pair-code': pairCode } : {}),
    ...extra,
  };
}

async function request<T>(
  path: string,
  init: RequestInit,
  fetchImpl: FetchImpl,
  pairCode?: string,
): Promise<T> {
  if (!cloudConfigured()) throw new CloudError('Cloud relay is not configured.');
  const res = await fetchImpl(`${CLOUD_CONFIG.supabaseUrl}/rest/v1/${path}`, {
    ...init,
    headers: headers(pairCode, (init.headers as Record<string, string>) ?? {}),
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 200);
    } catch {
      detail = '';
    }
    throw new CloudError(`Supabase ${path} failed (${res.status})${detail ? `: ${detail}` : ''}`, res.status);
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

export interface SessionUpsert {
  pair_code: string;
  session_id: string;
  status: SessionStatus;
  patient_profile: PatientProfile;
  address_text: string | null;
  patient_phone: string | null;
  last_heartbeat_ts: string;
  latest_telemetry_json: Telemetry1Hz | null;
  active_alert_id?: string | null;
  alert_acked_at?: string | null;
  alert_acked_by?: string | null;
}

export async function upsertSession(
  row: SessionUpsert,
  fetchImpl: FetchImpl = fetch,
): Promise<void> {
  await request(
    'caregiver_sessions?on_conflict=pair_code',
    {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(row),
    },
    fetchImpl,
    row.pair_code,
  );
}

export interface HeartbeatPatch {
  status?: SessionStatus;
  last_heartbeat_ts: string;
  latest_telemetry_json?: Telemetry1Hz | null;
  active_alert_id?: string | null;
  alert_acked_at?: string | null;
  alert_acked_by?: string | null;
}

export async function patchSession(
  pairCode: string,
  patch: HeartbeatPatch,
  fetchImpl: FetchImpl = fetch,
): Promise<void> {
  await request(
    `caregiver_sessions?pair_code=eq.${encodeURIComponent(pairCode)}`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify(patch),
    },
    fetchImpl,
    pairCode,
  );
}

/** Returns null when the row is absent or the code does not match (RLS). */
export async function fetchSession(pairCode: string, fetchImpl: FetchImpl = fetch): Promise<SessionRow | null> {
  const rows = await request<SessionRow[]>(
    `caregiver_sessions?pair_code=eq.${encodeURIComponent(pairCode)}&select=*&limit=1`,
    { method: 'GET' },
    fetchImpl,
    pairCode,
  );
  return rows[0] ?? null;
}

/**
 * Caregiver /watch writes its own PushSubscription here. The bedside app reads
 * the list just before a Tier 3 dispatch and forwards it in the relay payload.
 * Endpoints and public keys only; nothing identifies the caregiver.
 */
export async function patchPushSubscriptions(
  pairCode: string,
  subscriptions: unknown[],
  fetchImpl: FetchImpl = fetch,
): Promise<void> {
  await request(
    `caregiver_sessions?pair_code=eq.${encodeURIComponent(pairCode)}`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ push_subscriptions: subscriptions.slice(0, 4) }),
    },
    fetchImpl,
    pairCode,
  );
}

export interface CalibrationRow {
  device_model: string;
  user_agent_hash: string;
  os: string;
  client_type: 'pwa_chrome' | 'pwa_safari' | 'pwa_firefox' | 'pwa_edge' | 'android_oboe';
  sample_rate: number;
  optimal_mode: 'lucky_chirp' | 'white_noise';
  peak_low_khz: number;
  peak_high_khz: number;
  snr_db: number;
}

export async function insertCalibration(row: CalibrationRow, fetchImpl: FetchImpl = fetch): Promise<void> {
  await request(
    'device_calibrations',
    { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(row) },
    fetchImpl,
  );
}

export interface CalibrationHint {
  optimal_mode: 'lucky_chirp' | 'white_noise';
  avg_snr_db: number;
  median_low_khz: number;
  median_high_khz: number;
  samples: number;
}

/** Aggregate hint from the crowd table; only buckets with >= 3 samples appear. */
export async function calibrationHint(
  deviceModel: string,
  clientType: CalibrationRow['client_type'],
  fetchImpl: FetchImpl = fetch,
): Promise<CalibrationHint[]> {
  return request<CalibrationHint[]>(
    'rpc/calibration_hint',
    {
      method: 'POST',
      body: JSON.stringify({ p_device_model: deviceModel, p_client_type: clientType }),
    },
    fetchImpl,
  );
}

export interface SummaryRow {
  session_id: string;
  pair_code: string;
  share_token: string;
  start_ts: string;
  end_ts: string;
  min_bpm: number;
  avg_bpm: number;
  max_bpm: number;
  apnea_count: number;
  osa_count: number;
  cough_count: number;
  wheeze_count: number;
  bed_exits: number;
  avg_sqi: number;
}

export async function insertSummary(row: SummaryRow, fetchImpl: FetchImpl = fetch): Promise<void> {
  await request(
    'overnight_summaries?on_conflict=session_id',
    {
      method: 'POST',
      // A re-finish of the same session replaces the night instead of adding a
      // duplicate row, which keeps the seven-night report honest.
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(row),
    },
    fetchImpl,
    row.pair_code,
  );
}

export async function reportByShareToken(token: string, fetchImpl: FetchImpl = fetch): Promise<ReportRow[]> {
  return request<ReportRow[]>(
    'rpc/report_by_share_token',
    { method: 'POST', body: JSON.stringify({ p_share_token: token }) },
    fetchImpl,
  );
}

export async function ackAlert(pairCode: string, ackedBy = 'caregiver', fetchImpl: FetchImpl = fetch): Promise<void> {
  await request(
    'rpc/ack_alert',
    { method: 'POST', body: JSON.stringify({ p_pair_code: pairCode, p_acked_by: ackedBy }) },
    fetchImpl,
    pairCode,
  );
}
