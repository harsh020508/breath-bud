// RFC 8291 / 8292 Web Push with the native Web Crypto API only. No `web-push`
// package and no Node built-ins, so the same file runs in a Cloudflare Worker,
// in Vitest, and in a browser.
//
//  * VAPID: ES256 JWT signed with the raw P-256 private scalar.
//  * Payload: aes128gcm content coding, ECDH P-256 + HKDF-SHA256 + AES-128-GCM.
//  * Records: split at `rs - 17` plaintext bytes so a 30 s PNG (> 4 KB) works.

import { base64UrlToBytes, bytesToBase64Url, concatBytes, utf8 } from './base64';
import type { Bytes } from './base64';
import type { DeliveryResult, Env, FetchLike, PushSubscriptionRecord, VapidKeys } from './types';

export const RECORD_SIZE = 4096;
const HEADER_KEY_ID_LENGTH = 65;

const subtle = crypto.subtle;

export interface VapidConfig {
  privateKey: CryptoKey;
  publicKeyB64: string;
  publicKeyBytes: Bytes;
  subject: string;
}

export async function importVapidKeys(
  privateKeyB64: string,
  publicKeyB64: string,
  subject: string,
): Promise<VapidConfig> {
  const publicKeyBytes = base64UrlToBytes(publicKeyB64);
  if (publicKeyBytes.length !== 65 || publicKeyBytes[0] !== 0x04) {
    throw new Error('VAPID public key must be a 65-byte uncompressed P-256 point');
  }
  const d = base64UrlToBytes(privateKeyB64);
  if (d.length !== 32) throw new Error('VAPID private key must be a 32-byte P-256 scalar');

  const jwk: JsonWebKey = {
    kty: 'EC',
    crv: 'P-256',
    x: bytesToBase64Url(publicKeyBytes.slice(1, 33)),
    y: bytesToBase64Url(publicKeyBytes.slice(33, 65)),
    d: bytesToBase64Url(d),
    ext: true,
  };
  const privateKey = await subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return { privateKey, publicKeyB64, publicKeyBytes, subject };
}

/** Returns null when the deployment has no VAPID secrets; push is then skipped. */
export async function vapidFromEnv(env: Env): Promise<VapidConfig | null> {
  const pub = (env.VAPID_PUBLIC_KEY ?? '').trim();
  const priv = (env.VAPID_PRIVATE_KEY ?? '').trim();
  if (!pub || !priv) return null;
  return importVapidKeys(priv, pub, (env.VAPID_SUBJECT ?? 'mailto:care@breathbud.app').trim());
}

export function jwtAudience(endpoint: string): string {
  return new URL(endpoint).origin;
}

export async function signVapidJwt(
  audience: string,
  subject: string,
  privateKey: CryptoKey,
  nowSeconds = Math.floor(Date.now() / 1000),
  ttlSeconds = 12 * 60 * 60,
): Promise<string> {
  const header = bytesToBase64Url(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = bytesToBase64Url(
    utf8(JSON.stringify({ aud: audience, exp: nowSeconds + ttlSeconds, sub: subject })),
  );
  const signingInput = `${header}.${payload}`;
  const signature = new Uint8Array(
    await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, utf8(signingInput)),
  );
  if (signature.length !== 64) throw new Error(`unexpected ES256 signature length ${signature.length}`);
  return `${signingInput}.${bytesToBase64Url(signature)}`;
}

export function vapidAuthorization(jwt: string, publicKeyB64: string): string {
  return `vapid t=${jwt}, k=${publicKeyB64}`;
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, bits: number): Promise<Bytes> {
  const key = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bits));
}

function xorSequence(base: Bytes, sequence: number): Bytes {
  const nonce = base.slice();
  let value = BigInt(sequence);
  for (let i = 0; i < 8; i++) {
    nonce[nonce.length - 1 - i] ^= Number(value & 0xffn);
    value >>= 8n;
  }
  return nonce;
}

export interface DerivedKeys {
  cek: Bytes;
  nonce: Bytes;
  salt: Bytes;
  ephemeralPublic: Bytes;
}

/** Derive the aes128gcm content keys for a subscription (exported for tests). */
export async function deriveContentKeys(
  subscription: PushSubscriptionRecord,
  salt: Bytes = crypto.getRandomValues(new Uint8Array(16)),
  ephemeral = crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
): Promise<DerivedKeys> {
  const uaPublic = base64UrlToBytes(subscription.keys.p256dh);
  const authSecret = base64UrlToBytes(subscription.keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('subscription p256dh is not a P-256 point');
  if (authSecret.length !== 16) throw new Error('subscription auth secret must be 16 bytes');

  const pair = await ephemeral;
  const ephemeralPublic = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const uaKey = await subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: uaKey }, pair.privateKey, 256));

  const authInfo = concatBytes(utf8('WebPush: info\0'), uaPublic, ephemeralPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, authInfo, 256);
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 128);
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 96);
  return { cek, nonce, salt, ephemeralPublic };
}

export async function encryptWebPush(
  subscription: PushSubscriptionRecord,
  plaintext: Bytes,
  options: { salt?: Bytes; ephemeral?: Promise<CryptoKeyPair> } = {},
): Promise<Bytes> {
  const derived = await deriveContentKeys(subscription, options.salt, options.ephemeral);
  const aesKey = await subtle.importKey('raw', derived.cek, { name: 'AES-GCM' }, false, ['encrypt']);

  const header = new Uint8Array(16 + 4 + 1 + HEADER_KEY_ID_LENGTH);
  header.set(derived.salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false);
  header[20] = HEADER_KEY_ID_LENGTH;
  header.set(derived.ephemeralPublic, 21);

  const capacity = RECORD_SIZE - 17; // tag (16) + padding delimiter (1)
  const records: Bytes[] = [];
  let offset = 0;
  let sequence = 0;
  do {
    const take = Math.min(capacity, plaintext.length - offset);
    const last = offset + take >= plaintext.length;
    const record = new Uint8Array(take + 1);
    record.set(plaintext.subarray(offset, offset + take), 0);
    record[take] = last ? 0x02 : 0x01;
    const nonce = xorSequence(derived.nonce, sequence);
    records.push(
      new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, record)),
    );
    offset += take;
    sequence += 1;
  } while (offset < plaintext.length);

  return concatBytes(header, ...records);
}

export interface WebPushMessage {
  title: string;
  body: string;
  url: string;
  tag?: string;
  /** Never contains audio; the optional image is a data URL of the PNG. */
  image?: string;
}

export async function sendWebPush(
  subscription: PushSubscriptionRecord,
  message: WebPushMessage,
  vapid: VapidConfig,
  fetchImpl: FetchLike,
  ttlSeconds = 300,
): Promise<DeliveryResult> {
  const target = new URL(subscription.endpoint).host;
  try {
    const audience = jwtAudience(subscription.endpoint);
    const jwt = await signVapidJwt(audience, vapid.subject, vapid.privateKey);
    const body = await encryptWebPush(subscription, utf8(JSON.stringify(message)));
    const res = await fetchImpl(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: vapidAuthorization(jwt, vapid.publicKeyB64),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttlSeconds),
        Urgency: 'high',
      },
      body,
    });
    return {
      channel: 'web_push',
      target,
      ok: res.ok,
      status: res.status,
      error: res.ok ? undefined : `push service returned ${res.status}`,
    };
  } catch (error) {
    return { channel: 'web_push', target, ok: false, error: errorMessage(error) };
  }
}

/** Kept small and exported so tests can assert the exact shape. */
export function publicVapidKey(keys: VapidKeys | VapidConfig): string {
  return keys.publicKeyB64;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200);
  return String(error).slice(0, 200);
}
