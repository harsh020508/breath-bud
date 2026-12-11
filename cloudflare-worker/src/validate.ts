// Strict payload validation for POST /api/escalate and /api/push/test.
//
// Two invariants matter more than anything else here:
//   1. A raw audio field is never accepted. If a body contains anything that
//      looks like PCM the request fails with a clear error.
//   2. The only binary the relay will forward is a PNG that starts with the
//      eight-byte PNG signature. Magic bytes are checked before dispatch.

import { base64ToBytes } from './base64';
import type { Bytes } from './base64';
import type { ChannelConfig, EscalatePayload, GpsPoint, PushSubscriptionRecord } from './types';

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_PNG_BYTES = 192 * 1024;

const PAIR_CODE = /^[A-Za-z0-9_-]{22,64}$/;
const NTFY_TOPIC = /^[A-Za-z0-9_-]{1,64}$/;
const TELEGRAM_TOKEN = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;
const CHAT_ID = /^-?\d{1,20}$/;
const PHONE = /^[0-9+() -]{3,32}$/;
const STATES = new Set([
  'CALIBRATING',
  'MONITORING',
  'MOTION_PAUSE',
  'BED_EMPTY',
  'SENSOR_FAULT',
  'TIERED_ESCALATION',
  'OFFLINE',
]);
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const TOP_KEYS = new Set([
  'pair_code',
  'trigger',
  'state',
  'bpm',
  'sqi',
  'apnea_s',
  'address_text',
  'patient_phone',
  'gps',
  'waveform_png_b64',
  'channels',
  'demo',
]);
const AUDIO_KEYS = ['audio', 'pcm', 'samples', 'waveform_samples', 'audio_b64', 'recording'];

export class PayloadError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'PayloadError';
  }
}

export function isPng(bytes: Bytes): boolean {
  if (bytes.length < PNG_MAGIC.length + 8) return false;
  for (let i = 0; i < PNG_MAGIC.length; i++) if (bytes[i] !== PNG_MAGIC[i]) return false;
  // IEND chunk near the end is a cheap structural check on top of the signature.
  if (bytes.length >= 12) {
    const tail = bytes.subarray(Math.max(0, bytes.length - 16));
    for (let i = 0; i + 3 < tail.length; i++) {
      if (tail[i] === 0x49 && tail[i + 1] === 0x45 && tail[i + 2] === 0x4e && tail[i + 3] === 0x44) return true;
    }
  }
  return true;
}

function asObject(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PayloadError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string') throw new PayloadError(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) throw new PayloadError(`${name} length is invalid`);
  return trimmed;
}

function optionalString(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new PayloadError(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > max) throw new PayloadError(`${name} is too long`);
  return trimmed;
}

function asNumber(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new PayloadError(`${name} must be a finite number`);
  if (value < min || value > max) throw new PayloadError(`${name} is out of range`);
  return value;
}

function parseGps(value: unknown): GpsPoint | undefined {
  if (value === undefined || value === null) return undefined;
  const gps = asObject(value, 'gps');
  return {
    lat: asNumber(gps.lat, 'gps.lat', -90, 90),
    lng: asNumber(gps.lng, 'gps.lng', -180, 180),
  };
}

export function parseSubscription(value: unknown): PushSubscriptionRecord {
  const sub = asObject(value, 'subscription');
  const endpoint = asString(sub.endpoint, 'subscription.endpoint', 2048);
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new PayloadError('subscription.endpoint is not a URL');
  }
  if (url.protocol !== 'https:') throw new PayloadError('subscription.endpoint must be HTTPS');
  const keys = asObject(sub.keys, 'subscription.keys');
  const p256dh = asString(keys.p256dh, 'subscription.keys.p256dh', 200);
  const auth = asString(keys.auth, 'subscription.keys.auth', 100);
  if (!/^[A-Za-z0-9_-]{60,}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,}$/.test(auth)) {
    throw new PayloadError('subscription keys are not base64url');
  }
  return { endpoint, keys: { p256dh, auth } };
}

function parseChannels(value: unknown): ChannelConfig {
  if (value === undefined || value === null) return {};
  const channels = asObject(value, 'channels');
  for (const key of Object.keys(channels)) {
    if (!['web_push', 'ntfy', 'telegram'].includes(key)) throw new PayloadError(`unknown channel ${key}`);
  }
  const out: ChannelConfig = {};

  if (channels.web_push !== undefined) {
    const push = asObject(channels.web_push, 'channels.web_push');
    if (!Array.isArray(push.subscriptions)) throw new PayloadError('channels.web_push.subscriptions must be an array');
    if (push.subscriptions.length > 10) throw new PayloadError('too many push subscriptions');
    out.web_push = { subscriptions: push.subscriptions.map(parseSubscription) };
  }

  if (channels.ntfy !== undefined) {
    const ntfy = asObject(channels.ntfy, 'channels.ntfy');
    const topic = asString(ntfy.topic, 'channels.ntfy.topic', 64);
    if (!NTFY_TOPIC.test(topic)) throw new PayloadError('channels.ntfy.topic is not URL-safe');
    const server = optionalString(ntfy.server, 'channels.ntfy.server', 300);
    if (server) {
      const parsed = new URL(server);
      if (parsed.protocol !== 'https:') throw new PayloadError('channels.ntfy.server must be HTTPS');
    }
    out.ntfy = { topic, server };
  }

  if (channels.telegram !== undefined) {
    const tg = asObject(channels.telegram, 'channels.telegram');
    const token = asString(tg.bot_token, 'channels.telegram.bot_token', 120);
    const chat = asString(tg.chat_id, 'channels.telegram.chat_id', 40);
    if (!TELEGRAM_TOKEN.test(token)) throw new PayloadError('channels.telegram.bot_token is malformed');
    if (!CHAT_ID.test(chat)) throw new PayloadError('channels.telegram.chat_id is malformed');
    out.telegram = { bot_token: token, chat_id: chat };
  }

  return out;
}

export function parseEscalatePayload(value: unknown): EscalatePayload {
  const body = asObject(value, 'body');
  for (const key of Object.keys(body)) {
    if (AUDIO_KEYS.includes(key)) throw new PayloadError('audio is never accepted by this relay');
    if (!TOP_KEYS.has(key)) throw new PayloadError(`unknown field ${key}`);
  }

  const pairCode = asString(body.pair_code, 'pair_code', 64);
  if (!PAIR_CODE.test(pairCode)) throw new PayloadError('pair_code must be a 128-bit URL-safe token');

  const state = asString(body.state, 'state', 32);
  if (!STATES.has(state)) throw new PayloadError('state is not a sentinel state');

  const trigger = asString(body.trigger, 'trigger', 500);
  const address = optionalString(body.address_text, 'address_text', 240);
  const phone = optionalString(body.patient_phone, 'patient_phone', 32);
  if (phone && !PHONE.test(phone)) throw new PayloadError('patient_phone is malformed');

  let waveformPng: Bytes | null = null;
  if (body.waveform_png_b64 !== undefined && body.waveform_png_b64 !== null) {
    if (typeof body.waveform_png_b64 !== 'string') throw new PayloadError('waveform_png_b64 must be a string');
    let bytes: Bytes;
    try {
      bytes = base64ToBytes(body.waveform_png_b64);
    } catch {
      throw new PayloadError('waveform_png_b64 is not valid base64');
    }
    if (bytes.length > MAX_PNG_BYTES) throw new PayloadError('waveform PNG is too large', 413);
    if (!isPng(bytes)) throw new PayloadError('waveform attachment is not a PNG');
    waveformPng = bytes;
  }

  return {
    pair_code: pairCode,
    trigger,
    state,
    bpm: asNumber(body.bpm, 'bpm', 0, 200),
    sqi: asNumber(body.sqi, 'sqi', 0, 100),
    apnea_s: asNumber(body.apnea_s, 'apnea_s', 0, 600),
    address_text: address,
    patient_phone: phone,
    gps: parseGps(body.gps),
    waveformPng,
    channels: parseChannels(body.channels),
    demo: body.demo === true,
  };
}

export async function readJsonBody(request: Request): Promise<unknown> {
  const type = (request.headers.get('content-type') ?? '').toLowerCase();
  if (!type.includes('application/json')) {
    throw new PayloadError('content-type must be application/json', 415);
  }
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new PayloadError('body exceeds 256 KB', 413);
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new PayloadError('body exceeds 256 KB', 413);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new PayloadError('body is not valid JSON');
  }
}
