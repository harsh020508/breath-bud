import { describe, expect, it, vi } from 'vitest';
import { alertBody, alertTitle, dispatchAll, sendNtfy, sendTelegram } from './channels';
import type { EscalatePayload, FetchLike } from './types';

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89,
]);

function payload(overrides: Partial<EscalatePayload> = {}): EscalatePayload {
  return {
    pair_code: 'AbCdEfGhIjKlMnOpQrStUv',
    trigger: 'No breath for 22 s, body in bed, no reply. 11 bpm, SQI 58.',
    state: 'TIERED_ESCALATION',
    bpm: 11,
    sqi: 58,
    apnea_s: 22,
    address_text: '12 Nightingale Road',
    patient_phone: '+44 20 7946 0000',
    gps: { lat: 51.5, lng: -0.12 },
    waveformPng: PNG,
    channels: {},
    demo: false,
    ...overrides,
  };
}

function recorder(response: Response | (() => Response) = new Response('{}', { status: 200 })) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: FetchLike = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return typeof response === 'function' ? response() : response.clone();
  }) as unknown as FetchLike;
  return { calls, fetchImpl };
}

describe('alert text', () => {
  it('is scalar-only and carries the call/map actions', () => {
    const body = alertBody(payload());
    expect(body).toContain('No breath for 22 s');
    expect(body).toContain('22 s');
    expect(body).toContain('+44 20 7946 0000');
    expect(body).toContain('maps.google.com/?q=51.5,-0.12');
    expect(body).toContain('not a diagnostic device');
    expect(body.toLowerCase()).not.toMatch(/audio|pcm|recording/);
    expect(alertTitle(payload())).toContain('no breathing detected');
    expect(alertTitle(payload({ demo: true }))).toContain('DEMO');
  });
});

describe('ntfy', () => {
  it('uploads the PNG as a real attachment with urgent priority', async () => {
    const { calls, fetchImpl } = recorder();
    const result = await sendNtfy(payload(), { topic: 'breathbud-demo' }, fetchImpl);
    expect(result.ok).toBe(true);
    expect(calls[0].url).toBe('https://ntfy.sh/breathbud-demo');
    expect(calls[0].init.method).toBe('PUT');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Priority).toBe('5');
    expect(headers.Filename).toBe('breathbud-waveform.png');
    expect(headers.Title).toBe('BreathBud: no breathing detected');
    expect(headers.Actions).toContain('tel:+44 20 7946 0000');
    // A real fetch runtime rejects a header value containing CR/LF.
    expect(headers.Message).not.toMatch(/[\r\n]/);
    expect(headers.Message).toContain('not a diagnostic device');
  });

  it('falls back to JSON publish without an image', async () => {
    const { calls, fetchImpl } = recorder();
    await sendNtfy(payload({ waveformPng: null }), { topic: 'breathbud-demo', server: 'https://ntfy.example' }, fetchImpl);
    expect(calls[0].url).toBe('https://ntfy.example');
    expect(calls[0].init.method).toBe('POST');
    const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    expect(body.topic).toBe('breathbud-demo');
    expect(body.priority).toBe(5);
    expect(body.tags).toEqual(['rotating_light', 'breathbud']);
  });

  it('reports failure instead of throwing', async () => {
    const { fetchImpl } = recorder(new Response('nope', { status: 429 }));
    const result = await sendNtfy(payload(), { topic: 'x' }, fetchImpl);
    expect(result).toMatchObject({ channel: 'ntfy', ok: false, status: 429 });
  });

  it('returns an error result when fetch itself rejects', async () => {
    const fetchImpl = (async () => {
      throw new Error('network down');
    }) as FetchLike;
    const result = await sendNtfy(payload(), { topic: 'x' }, fetchImpl);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('network down');
  });
});

describe('telegram', () => {
  it('sends a photo when a PNG exists', async () => {
    const { calls, fetchImpl } = recorder();
    const result = await sendTelegram(payload(), { bot_token: '123456:ABC', chat_id: '42' }, fetchImpl);
    expect(result.ok).toBe(true);
    expect(calls[0].url).toBe('https://api.telegram.org/bot123456:ABC/sendPhoto');
    expect(calls[0].init.body).toBeInstanceOf(FormData);
  });

  it('falls back to sendMessage when sendPhoto fails', async () => {
    let n = 0;
    const { calls, fetchImpl } = recorder(() => new Response('{}', { status: n++ === 0 ? 400 : 200 }));
    const result = await sendTelegram(payload(), { bot_token: '123456:ABC', chat_id: '42' }, fetchImpl);
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toContain('/sendMessage');
  });
});

describe('dispatchAll', () => {
  it('delivers on every configured channel and survives one failure', async () => {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (input, init = {}) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('ntfy')) return new Response('{}', { status: 200 });
      if (url.includes('telegram')) return new Response('{}', { status: 200 });
      return new Response('{}', { status: 500 });
    };
    const results = await dispatchAll({
      payload: payload({ channels: { ntfy: { topic: 'x' }, telegram: { bot_token: '1:A', chat_id: '9' } } }),
      vapid: null,
      fetchImpl,
      fallbackNtfyTopic: 'fallback',
      fallbackTelegram: { bot_token: '2:B', chat_id: '8' },
    });
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(calls.some((u) => u.includes('ntfy'))).toBe(true);
    expect(calls.some((u) => u.includes('telegram'))).toBe(true);
  });

  it('uses server-side fallbacks when the client names no channel', async () => {
    const { calls, fetchImpl } = recorder();
    const results = await dispatchAll({
      payload: payload({ channels: {} }),
      vapid: null,
      fetchImpl,
      fallbackNtfyTopic: 'server-topic',
      fallbackTelegram: { bot_token: '3:C', chat_id: '7' },
    });
    expect(results).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  it('does nothing when no channel and no fallback is configured', async () => {
    const { calls, fetchImpl } = recorder();
    const results = await dispatchAll({ payload: payload(), vapid: null, fetchImpl });
    expect(results).toEqual([]);
    expect(calls).toEqual([]);
  });
});
