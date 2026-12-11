// Shared wire types. Everything here is scalar JSON or a rendered PNG. There is
// deliberately no audio type, no PCM field and no attachment other than the
// 30 s waveform image.

import type { Bytes } from './base64';

export interface Env {
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  NTFY_TOPIC?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  ALLOWED_ORIGIN?: string;
  MAX_ALERTS_PER_HOUR?: string;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}

export interface ChannelConfig {
  web_push?: { subscriptions: PushSubscriptionRecord[] };
  ntfy?: { topic: string; server?: string };
  telegram?: { bot_token: string; chat_id: string };
}

export interface GpsPoint {
  lat: number;
  lng: number;
}

/** Validated payload after base64 image decoding. */
export interface EscalatePayload {
  pair_code: string;
  trigger: string;
  state: string;
  bpm: number;
  sqi: number;
  apnea_s: number;
  address_text?: string;
  patient_phone?: string;
  gps?: GpsPoint;
  waveformPng: Bytes | null;
  channels: ChannelConfig;
  demo: boolean;
}

export interface DeliveryResult {
  channel: 'web_push' | 'ntfy' | 'telegram';
  target: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface VapidKeys {
  privateKey: CryptoKey;
  publicKeyB64: string;
  subject: string;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
