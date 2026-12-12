import { describe, expect, it } from 'vitest';
import type { Bytes } from './base64';
import {
  MAX_BODY_BYTES,
  PayloadError,
  isPng,
  isPrivateHostname,
  parseEscalatePayload,
  parseSubscription,
  readJsonBody,
} from './validate';

// Minimal structurally valid PNG: signature + IHDR + the zero-length IEND that
// every real encoder writes. The old fixture stopped at IHDR, which the old
// `return true` fall-through happily accepted.
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00,
  0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const PAIR = 'AbCdEfGhIjKlMnOpQrStUv';

function base64(bytes: Bytes): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function valid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pair_code: PAIR,
    trigger: 'No breath for 22 s',
    state: 'TIERED_ESCALATION',
    bpm: 12,
    sqi: 61,
    apnea_s: 22,
    waveform_png_b64: base64(PNG),
    channels: {},
    demo: true,
    ...overrides,
  };
}

describe('isPng', () => {
  it('accepts the PNG magic bytes and rejects anything else', () => {
    expect(isPng(PNG)).toBe(true);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(isPng(jpeg)).toBe(false);
    expect(isPng(new Uint8Array(0))).toBe(false);
  });

  it('rejects a magic-prefixed payload that is not a complete PNG', () => {
    // Signature + IHDR but no IEND. The old fall-through accepted this.
    const truncated = PNG.subarray(0, PNG.length - 12);
    expect(isPng(truncated)).toBe(false);
  });

  it('requires the exact zero-length IEND chunk at the end', () => {
    const appended = new Uint8Array(PNG.length + 4);
    appended.set(PNG);
    appended.set([1, 2, 3, 4], PNG.length);
    expect(isPng(appended)).toBe(false);

    const badCrc = PNG.slice();
    badCrc[badCrc.length - 1] ^= 0xff;
    expect(isPng(badCrc)).toBe(false);
  });
});

describe('parseEscalatePayload', () => {
  it('accepts a scalar packet with a PNG', () => {
    const parsed = parseEscalatePayload(valid());
    expect(parsed.pair_code).toBe(PAIR);
    expect(parsed.waveformPng?.length).toBe(PNG.length);
    expect(parsed.demo).toBe(true);
  });

  it('never accepts audio fields', () => {
    expect(() => parseEscalatePayload(valid({ audio: 'AAAA' }))).toThrow(/audio is never accepted/i);
    expect(() => parseEscalatePayload(valid({ pcm: [1, 2, 3] }))).toThrow(PayloadError);
    expect(() => parseEscalatePayload(valid({ samples: [0.1] }))).toThrow(PayloadError);
  });

  it('rejects unknown fields', () => {
    expect(() => parseEscalatePayload(valid({ diagnosis: 'OSA' }))).toThrow(/unknown field/);
  });

  it('rejects a short or malformed pair code', () => {
    expect(() => parseEscalatePayload(valid({ pair_code: 'short' }))).toThrow(/pair_code/);
    expect(() => parseEscalatePayload(valid({ pair_code: 'has spaces in it 0000000000' }))).toThrow(/pair_code/);
  });

  it('rejects non-PNG attachments', () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(() => parseEscalatePayload(valid({ waveform_png_b64: base64(bytes) }))).toThrow(/not a PNG/);
  });

  it('never accepts a raw audio content-type file', () => {
    const fake = base64(new Uint8Array(64).fill(7));
    expect(() => parseEscalatePayload(valid({ waveform_png_b64: fake }))).toThrow(/not a PNG/);
  });

  it('validates channel shapes', () => {
    const parsed = parseEscalatePayload(
      valid({
        channels: {
          ntfy: { topic: 'breathbud-demo-topic' },
          telegram: { bot_token: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456', chat_id: '-1001234567890' },
        },
      }),
    );
    expect(parsed.channels.ntfy?.topic).toBe('breathbud-demo-topic');
    expect(parsed.channels.telegram?.chat_id).toBe('-1001234567890');
    expect(() => parseEscalatePayload(valid({ channels: { sms: {} } }))).toThrow(/unknown channel/);
    expect(() => parseEscalatePayload(valid({ channels: { ntfy: { topic: 'bad topic!?' } } }))).toThrow(/URL-safe/);
    expect(() =>
      parseEscalatePayload(valid({ channels: { telegram: { bot_token: 'nope', chat_id: '1' } } })),
    ).toThrow(/malformed/);
  });

  it('clamps telemetry ranges', () => {
    expect(() => parseEscalatePayload(valid({ bpm: 999 }))).toThrow(/range/);
    expect(() => parseEscalatePayload(valid({ sqi: -1 }))).toThrow(/range/);
    expect(() => parseEscalatePayload(valid({ apnea_s: 1e6 }))).toThrow(/range/);
    expect(() => parseEscalatePayload(valid({ state: 'SLEEPING' }))).toThrow(/sentinel state/);
  });

  it('validates gps and phone', () => {
    const parsed = parseEscalatePayload(
      valid({ gps: { lat: 51.5, lng: -0.12 }, patient_phone: '+44 20 7946 0000' }),
    );
    expect(parsed.gps).toEqual({ lat: 51.5, lng: -0.12 });
    expect(parsed.patient_phone).toBe('+44 20 7946 0000');
    expect(() => parseEscalatePayload(valid({ gps: { lat: 999, lng: 0 } }))).toThrow(/range/);
    expect(() => parseEscalatePayload(valid({ patient_phone: 'call me maybe' }))).toThrow(/phone/);
  });

  it('wraps a malformed ntfy server as a 400 PayloadError, not a TypeError', () => {
    expect(() =>
      parseEscalatePayload(valid({ channels: { ntfy: { topic: 'ok-topic', server: 'not a url' } } })),
    ).toThrow(PayloadError);
    expect(() =>
      parseEscalatePayload(valid({ channels: { ntfy: { topic: 'ok-topic', server: 'http://ntfy.example' } } })),
    ).toThrow(/HTTPS/);
  });

  it('rejects SSRF targets in ntfy and push endpoints', () => {
    for (const server of [
      'https://127.0.0.1',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5:8443',
      'https://192.168.1.4',
      'https://localhost',
      'https://printer.local',
      'https://[::1]',
      'https://localhost.',
      'https://foo.internal.',
      // URL canonicalizes these numeric forms to 127.0.0.1 before we see them.
      'https://2130706433',
      'https://0x7f000001',
      'https://127.1',
      // IPv6 forms that embed a private IPv4 address.
      'https://[::ffff:127.0.0.1]',
      'https://[::127.0.0.1]',
      'https://[64:ff9b::a00:1]',
      'https://[2002:a00:1::]',
      'https://[fe80::1]',
      'https://[fc00::1]',
      'https://[fd12::1]',
      'https://[ff02::1]',
    ]) {
      expect(() =>
        parseEscalatePayload(valid({ channels: { ntfy: { topic: 'ok-topic', server } } })),
      ).toThrow(/private host/);
    }
    expect(isPrivateHostname('push.example.com')).toBe(false);
    expect(isPrivateHostname('ntfy.sh')).toBe(false);
    expect(isPrivateHostname('[2606:4700:4700::1111]')).toBe(false);
    expect(() =>
      parseSubscription({
        endpoint: 'https://169.254.169.254/latest/meta-data',
        keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
      }),
    ).toThrow(/private host/);
    expect(() =>
      parseSubscription({
        endpoint: 'https://user:pass@push.example.com/abc',
        keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
      }),
    ).toThrow(/credentials/);
  });
});

describe('readJsonBody', () => {
  it('requires application/json', async () => {
    const req = new Request('https://relay.test/api/escalate', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    });
    await expect(readJsonBody(req)).rejects.toThrow(/application\/json/);
  });

  it('rejects oversized bodies', async () => {
    const big = 'x'.repeat(MAX_BODY_BYTES + 10);
    const req = new Request('https://relay.test/api/escalate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blob: big }),
    });
    await expect(readJsonBody(req)).rejects.toThrow(/256 KB/);
  });
});

describe('parseSubscription', () => {
  it('requires https and base64url keys', () => {
    const ok = parseSubscription({
      endpoint: 'https://push.example.com/abc',
      keys: {
        p256dh: 'B'.repeat(87),
        auth: 'A'.repeat(22),
      },
    });
    expect(ok.endpoint).toBe('https://push.example.com/abc');
    expect(() =>
      parseSubscription({ endpoint: 'http://push.example.com/abc', keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } }),
    ).toThrow(/HTTPS/);
  });
});
