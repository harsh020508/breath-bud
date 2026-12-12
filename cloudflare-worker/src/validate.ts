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
  // Smallest complete PNG is signature + IHDR (25 bytes) + IEND (12 bytes).
  if (bytes.length < PNG_MAGIC.length + 12) return false;
  for (let i = 0; i < PNG_MAGIC.length; i++) if (bytes[i] !== PNG_MAGIC[i]) return false;
  // A real PNG ends with exactly: length=0, type=IEND, CRC=AE426082. Searching
  // the last 16 bytes for the letters "IEND" accepted data appended after IEND
  // and payloads whose IEND type was not a zero-length chunk.
  const end = bytes.length - 12;
  const lenOk = bytes[end] === 0 && bytes[end + 1] === 0 && bytes[end + 2] === 0 && bytes[end + 3] === 0;
  const typeOk =
    bytes[end + 4] === 0x49 &&
    bytes[end + 5] === 0x45 &&
    bytes[end + 6] === 0x4e &&
    bytes[end + 7] === 0x44;
  const crcOk =
    bytes[end + 8] === 0xae &&
    bytes[end + 9] === 0x42 &&
    bytes[end + 10] === 0x60 &&
    bytes[end + 11] === 0x82;
  return lenOk && typeOk && crcOk;
}

const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal'];

function isPrivateIpv4(octets: number[]): boolean {
  const [a, b, c] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
    (a === 169 && b === 254) || // link-local, incl. cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 198 && (b === 18 || b === 19)) || // benchmarking 198.18/15
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Expand an IPv6 literal (brackets already stripped) to eight 16-bit groups. */
function expandIpv6(input: string): number[] | null {
  const zone = input.indexOf('%');
  let addr = (zone === -1 ? input : input.slice(0, zone)).toLowerCase();
  // `::ffff:127.0.0.1` and `64:ff9b::10.0.0.1` carry a dotted-quad tail. Fold it
  // into two hex groups before splitting so the embedded address is checked.
  const dotted = addr.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    const octets = dotted[2].split('.').map(Number);
    if (octets.some((o) => o > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${dotted[1]}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const split = (s: string): string[] => (s ? s.split(':') : []);
  const head = split(halves[0]);
  const tail = halves.length === 2 ? split(halves[1]) : [];
  const parts = [...head, ...tail];
  if (parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
  const groups = parts.map((p) => parseInt(p, 16));
  if (halves.length === 1) return groups.length === 8 ? groups : null;
  if (groups.length >= 8) return null;
  const zeros = new Array<number>(8 - groups.length).fill(0);
  return [...groups.slice(0, head.length), ...zeros, ...groups.slice(head.length)];
}

function embeddedIpv4(groups: number[], at: number): number[] {
  return [groups[at] >> 8, groups[at] & 0xff, groups[at + 1] >> 8, groups[at + 1] & 0xff];
}

function isPrivateIpv6(groups: number[]): boolean {
  const allZeroPrefix = (n: number): boolean => groups.slice(0, n).every((g) => g === 0);
  // :: and ::1
  if (allZeroPrefix(8)) return true;
  if (allZeroPrefix(7) && groups[7] === 1) return true;
  // fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast.
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // Deprecated IPv4-compatible ::a.b.c.d (but not :: or ::1, handled above).
  if (allZeroPrefix(6) && !(groups[6] === 0 && groups[7] <= 1)) {
    return isPrivateIpv4(embeddedIpv4(groups, 6));
  }
  // IPv4-mapped ::ffff:a.b.c.d
  if (allZeroPrefix(5) && groups[5] === 0xffff) {
    return isPrivateIpv4(embeddedIpv4(groups, 6));
  }
  // NAT64 64:ff9b::/96 (and the local-use 64:ff9b:1::/48 prefix).
  if (groups[0] === 0x64 && groups[1] === 0xff9b) {
    if (groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
      return isPrivateIpv4(embeddedIpv4(groups, 6));
    }
    return true;
  }
  // 6to4 2002::/16 embeds the destination IPv4 in groups 1-2.
  if (groups[0] === 0x2002) return isPrivateIpv4(embeddedIpv4(groups, 1));
  // Teredo 2001:0::/32 and the discard-only 100::/64 prefix.
  if (groups[0] === 0x2001 && groups[1] === 0) return true;
  if (groups[0] === 0x100 && allZeroPrefix(4)) return true;
  return false;
}

/**
 * Reject SSRF targets: loopback, link-local, private, CGNAT and IPv6 forms that
 * embed them (IPv4-mapped/compatible, NAT64, 6to4). Hostname resolution itself
 * is the platform's job; a public name that resolves privately is still blocked
 * by Cloudflare's egress policy, but literals are rejected here.
 */
export function isPrivateHostname(hostname: string): boolean {
  // URL keeps a trailing dot (`localhost.`); normalize before suffix matching.
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return isPrivateIpv4(host.split('.').map(Number));
  }
  if (host.includes(':')) {
    const groups = expandIpv6(host);
    return groups === null || isPrivateIpv6(groups);
  }
  return false;
}

function assertPublicHttps(raw: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PayloadError(`${name} is not a URL`);
  }
  if (url.protocol !== 'https:') throw new PayloadError(`${name} must be HTTPS`);
  if (url.username || url.password) throw new PayloadError(`${name} must not contain credentials`);
  if (isPrivateHostname(url.hostname)) throw new PayloadError(`${name} must not target a private host`);
  return url;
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
  assertPublicHttps(endpoint, 'subscription.endpoint');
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
    // `new URL` used to throw a raw TypeError on a malformed server, escaping as a
    // 500 instead of a 400 and leaking the implementation to the caller.
    if (server) assertPublicHttps(server, 'channels.ntfy.server');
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
