import { describe, expect, it } from 'vitest';
import { base64UrlToBytes, bytesToBase64Url, concatBytes, utf8 } from './base64';
import type { Bytes } from './base64';
import { deriveContentKeys, encryptWebPush, importVapidKeys, signVapidJwt, vapidAuthorization } from './vapid';
import type { PushSubscriptionRecord } from './types';

const subtle = crypto.subtle;

function b64url(bytes: Bytes): string {
  return bytesToBase64Url(bytes);
}

async function makeUserAgent() {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const publicRaw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const subscription: PushSubscriptionRecord = {
    endpoint: 'https://push.example.test/sub/1',
    keys: { p256dh: b64url(publicRaw), auth: b64url(auth) },
  };
  return { pair, publicRaw, auth, subscription };
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, bits: number): Promise<Bytes> {
  const key = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bits));
}

function xorNonce(base: Bytes, sequence: number): Bytes {
  const out = base.slice();
  let v = BigInt(sequence);
  for (let i = 0; i < 8; i++) {
    out[out.length - 1 - i] ^= Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/** Receiver side of RFC 8291, exactly what a browser does after delivery. */
async function decrypt(
  userAgent: Awaited<ReturnType<typeof makeUserAgent>>,
  body: Bytes,
): Promise<Bytes> {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0, false);
  const idLen = body[20];
  const ephemeralPublic = body.slice(21, 21 + idLen);
  const ciphertext = body.slice(21 + idLen);

  const ephemeralKey = await subtle.importKey('raw', ephemeralPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(
    await subtle.deriveBits({ name: 'ECDH', public: ephemeralKey }, userAgent.pair.privateKey, 256),
  );
  const ikm = await hkdf(
    userAgent.auth,
    shared,
    concatBytes(utf8('WebPush: info\0'), userAgent.publicRaw, ephemeralPublic),
    256,
  );
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 128);
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 96);
  const aes = await subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);

  const recordSize = rs - 16; // plaintext capacity of a record, used by the assert below
  const chunks: Bytes[] = [];
  let at = 0;
  let sequence = 0;
  while (at < ciphertext.length) {
    const take = Math.min(rs, ciphertext.length - at);
    const plain = new Uint8Array(
      await subtle.decrypt(
        { name: 'AES-GCM', iv: xorNonce(nonce, sequence), tagLength: 128 },
        aes,
        ciphertext.slice(at, at + take),
      ),
    );
    const last = plain[plain.length - 1] === 0x02;
    chunks.push(plain.slice(0, plain.length - 1));
    at += take;
    sequence += 1;
    if (last) break;
  }
  expect(recordSize).toBeGreaterThan(0);
  return concatBytes(...chunks);
}

describe('VAPID', () => {
  it('imports a P-256 key pair and signs a three-part ES256 JWT', async () => {
    const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
    const jwk = await subtle.exportKey('jwk', pair.privateKey);
    const keys = await importVapidKeys(jwk.d!, b64url(pub), 'mailto:care@breathbud.app');

    const jwt = await signVapidJwt('https://push.example.test', keys.subject, keys.privateKey, 1_700_000_000);
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);

    const header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[0])));
    const claims = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1])));
    expect(header).toMatchObject({ alg: 'ES256', typ: 'JWT' });
    expect(claims).toMatchObject({ aud: 'https://push.example.test', sub: 'mailto:care@breathbud.app' });
    expect(claims.exp).toBeGreaterThan(1_700_000_000);
    expect(base64UrlToBytes(parts[2])).toHaveLength(64);
    expect(vapidAuthorization(jwt, keys.publicKeyB64)).toBe(`vapid t=${jwt}, k=${keys.publicKeyB64}`);
  });

  it('rejects a malformed public key', async () => {
    await expect(importVapidKeys(b64url(new Uint8Array(32)), b64url(new Uint8Array(10)), 'mailto:x@y')).rejects.toThrow(
      /65-byte/,
    );
  });
});

describe('Web Push aes128gcm payload', () => {
  it('round-trips a short alert body through real ECDH + HKDF + AES-GCM', async () => {
    const ua = await makeUserAgent();
    const message = utf8(JSON.stringify({ title: 'BreathBud', body: 'no breathing detected' }));
    const body = await encryptWebPush(ua.subscription, message);
    const plain = await decrypt(ua, body);
    expect(new TextDecoder().decode(plain)).toBe(new TextDecoder().decode(message));
  });

  it('splits a 30 s PNG-length payload into multiple records', async () => {
    const ua = await makeUserAgent();
    const message = crypto.getRandomValues(new Uint8Array(9000));
    const body = await encryptWebPush(ua.subscription, message);
    // 16 header bytes + 4 record size + 1 key id length + 65 key id + records
    const headerLen = 21 + 65;
    expect(body.length).toBeGreaterThan(headerLen + 4096);
    const plain = await decrypt(ua, body);
    expect(plain.length).toBe(message.length);
    expect(plain).toEqual(message);
  });

  it('derives distinct keys for distinct salts', async () => {
    const ua = await makeUserAgent();
    const a = await deriveContentKeys(ua.subscription, new Uint8Array(16).fill(1));
    const b = await deriveContentKeys(ua.subscription, new Uint8Array(16).fill(2));
    expect(b64url(a.cek)).not.toBe(b64url(b.cek));
  });
});
