// Web-side alert transport. Two paths:
//
//   1. VITE_WORKER_URL set  -> POST /api/escalate, which fans out to Web Push,
//      ntfy.sh and Telegram from the Cloudflare Worker. This is the full path.
//   2. No worker            -> a direct browser POST to ntfy.sh for Caregiver 1.
//      ntfy allows CORS, needs no account and no key, so Tier 3 still reaches a
//      phone when the free Worker is not deployed.
//
// The only binary in the payload is the 30 s waveform PNG. Audio never appears
// in this module.

import type { EscalationPacket } from '../hooks';
import type { CaregiverConfig } from '../cloud/settings';
import type { FetchImpl } from '../cloud/supabase';

export interface PushSubscriptionJson {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}

export interface WireChannels {
  ntfy?: { topic: string; server?: string };
  telegram?: { bot_token: string; chat_id: string };
  web_push?: { subscriptions: PushSubscriptionJson[] };
}

export interface WirePayload {
  pair_code: string;
  trigger: string;
  state: string;
  bpm: number;
  sqi: number;
  apnea_s: number;
  address_text?: string;
  patient_phone?: string;
  gps?: { lat: number; lng: number };
  waveform_png_b64?: string;
  channels: WireChannels;
  demo: boolean;
}

export function parseStoredSubscription(raw: string): PushSubscriptionJson | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PushSubscriptionJson>;
    if (typeof value.endpoint !== 'string' || !value.keys) return null;
    if (typeof value.keys.p256dh !== 'string' || typeof value.keys.auth !== 'string') return null;
    return { endpoint: value.endpoint, expirationTime: value.expirationTime ?? null, keys: value.keys };
  } catch {
    return null;
  }
}

export function caregiverChannels(caregiver: CaregiverConfig, ntfyServer?: string): WireChannels {
  const channels: WireChannels = {};
  const topic = caregiver.ntfyTopic.trim();
  if (topic) channels.ntfy = { topic, ...(ntfyServer ? { server: ntfyServer } : {}) };
  const token = caregiver.telegramBotToken.trim();
  const chat = caregiver.telegramChatId.trim();
  if (token && chat) channels.telegram = { bot_token: token, chat_id: chat };
  const push = caregiver.pushEnabled ? parseStoredSubscription(caregiver.pushSubscription) : null;
  if (push) channels.web_push = { subscriptions: [push] };
  return channels;
}

export function hasChannel(channels: WireChannels): boolean {
  return Boolean(channels.ntfy || channels.telegram || channels.web_push);
}

/** Blob -> bare base64 (no data: prefix), which is what the relay validates. */
export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < buffer.length; i += chunk) {
    binary += String.fromCharCode(...buffer.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export interface PayloadContext {
  pairCode: string;
  addressText: string;
  patientPhone: string;
  gps?: { lat: number; lng: number };
  channels: WireChannels;
  demo: boolean;
}

export async function buildEscalatePayload(
  packet: EscalationPacket,
  context: PayloadContext,
): Promise<WirePayload> {
  let png: string | undefined;
  if (packet.waveformPng) {
    try {
      png = await blobToBase64(packet.waveformPng);
    } catch {
      png = undefined;
    }
  }
  return {
    pair_code: context.pairCode,
    trigger: packet.trigger,
    state: 'TIERED_ESCALATION',
    bpm: Math.max(0, Math.min(200, packet.bpm)),
    sqi: Math.max(0, Math.min(100, packet.sqi)),
    apnea_s: Math.max(0, Math.min(600, packet.apneaS)),
    ...(context.addressText.trim() ? { address_text: context.addressText.trim().slice(0, 240) } : {}),
    ...(context.patientPhone.trim() ? { patient_phone: context.patientPhone.trim().slice(0, 32) } : {}),
    ...(context.gps ? { gps: context.gps } : {}),
    ...(png ? { waveform_png_b64: png } : {}),
    channels: context.channels,
    demo: context.demo,
  };
}

export interface RelayResult {
  ok: boolean;
  delivered: number;
  attempted: number;
}

/** POST the validated packet to the Cloudflare relay. Never throws. */
export async function postEscalate(
  workerUrl: string,
  payload: WirePayload,
  fetchImpl: FetchImpl = fetch,
): Promise<RelayResult> {
  try {
    const res = await fetchImpl(`${workerUrl.replace(/\/+$/, '')}/api/escalate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return { ok: false, delivered: 0, attempted: 0 };
    const body = (await res.json()) as Partial<RelayResult>;
    return {
      ok: body.ok === true,
      delivered: typeof body.delivered === 'number' ? body.delivered : 0,
      attempted: typeof body.attempted === 'number' ? body.attempted : 0,
    };
  } catch {
    return { ok: false, delivered: 0, attempted: 0 };
  }
}

/**
 * Direct ntfy fallback. Text only: a browser PUT of the PNG is possible but ntfy
 * attachment uploads are not CORS-friendly, so the PNG stays local on this path.
 */
export async function postDirectNtfy(
  ntfyServer: string,
  topic: string,
  title: string,
  message: string,
  fetchImpl: FetchImpl = fetch,
): Promise<boolean> {
  try {
    // ntfy's JSON publish endpoint lives at the server root; the topic is a body
    // field. Posting JSON to /<topic> would publish the JSON as a text message.
    const res = await fetchImpl(`${ntfyServer.replace(/\/+$/, '')}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: topic.replace(/[^A-Za-z0-9_-]/g, ''),
        title,
        message,
        priority: 5,
        tags: ['rotating_light', 'breathbud'],
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function plainAlertText(payload: WirePayload): { title: string; message: string } {
  const lines = [
    payload.trigger,
    `State: ${payload.state}`,
    `Breathing: ${Math.round(payload.bpm)} bpm · SQI ${Math.round(payload.sqi)}`,
    `Apnea: ${Math.round(payload.apnea_s)} s`,
  ];
  if (payload.patient_phone) lines.push(`Patient phone: ${payload.patient_phone}`);
  if (payload.address_text) lines.push(`Address: ${payload.address_text}`);
  if (payload.gps) lines.push(`Map: https://maps.google.com/?q=${payload.gps.lat},${payload.gps.lng}`);
  lines.push('BreathBud is a safety aid, not a diagnostic device.');
  return {
    title: payload.demo ? 'BreathBud DEMO escalation' : 'BreathBud: no breathing detected',
    message: lines.join('\n'),
  };
}
