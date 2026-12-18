import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { resetRateLimits } from './index';
import type { Env } from './types';

const ENV: Env = {
  ALLOWED_ORIGIN: '*',
  MAX_ALERTS_PER_HOUR: '10',
  NTFY_TOPIC: 'server-fallback-topic',
};

function escalateBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pair_code: 'AbCdEfGhIjKlMnOpQrStUv',
    trigger: 'No breath for 22 s',
    state: 'TIERED_ESCALATION',
    bpm: 11,
    sqi: 58,
    apnea_s: 22,
    channels: { ntfy: { topic: 'breathbud-demo' } },
    demo: true,
    ...overrides,
  };
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://relay.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://app.test', ...headers },
    body: JSON.stringify(body),
  });
}

const calls: string[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  calls.push(String(input));
  return new Response('{}', { status: 200 });
});

afterEach(() => {
  resetRateLimits();
  calls.length = 0;
  fetchMock.mockClear();
  vi.unstubAllGlobals();
});

describe('relay router', () => {
  it('answers CORS preflight', async () => {
    const res = await worker.fetch(
      new Request('https://relay.test/api/escalate', { method: 'OPTIONS', headers: { Origin: 'https://app.test' } }),
      ENV,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
  });

  it('serves health', async () => {
    const res = await worker.fetch(new Request('https://relay.test/health'), ENV);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, version: 5 });
  });

  it('404s unknown paths', async () => {
    const res = await worker.fetch(new Request('https://relay.test/nope', { method: 'POST' }), ENV);
    expect(res.status).toBe(404);
  });

  it('dispatches an escalation and reports channel counts without echoing the body', async () => {
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(post('/api/escalate', escalateBody()), ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, delivered: 1, attempted: 1 });
    expect(JSON.stringify(body)).not.toContain('No breath for 22 s');
    expect(calls[0]).toContain('ntfy.sh');
  });

  it('rejects audio loudly', async () => {
    const res = await worker.fetch(post('/api/escalate', escalateBody({ audio: 'AAAA' })), ENV);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false });
  });

  it('rejects a non-JSON content type', async () => {
    const req = new Request('https://relay.test/api/escalate', {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: 'x',
    });
    const res = await worker.fetch(req, ENV);
    expect(res.status).toBe(415);
  });

  it('enforces the per-pair burst limit', async () => {
    vi.stubGlobal('fetch', fetchMock);
    const env: Env = { ...ENV, MAX_ALERTS_PER_HOUR: '2' };
    const first = await worker.fetch(post('/api/escalate', escalateBody()), env);
    const second = await worker.fetch(post('/api/escalate', escalateBody()), env);
    const third = await worker.fetch(post('/api/escalate', escalateBody()), env);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
  });

  it('caps total hourly alerts across rotating pair codes', async () => {
    vi.stubGlobal('fetch', fetchMock);
    let last = 0;
    for (let i = 0; i < 121; i++) {
      const code = 'AbCdEfGhIjKlMnOpQrSt' + i.toString(36).padStart(2, '0').toUpperCase();
      const res = await worker.fetch(
        post('/api/escalate', escalateBody({ pair_code: code })),
        ENV,
      );
      last = res.status;
      if (i < 120) expect(res.status).toBe(200);
    }
    expect(last).toBe(429);
  });

  it('returns 503 on push test without VAPID keys', async () => {
    const res = await worker.fetch(
      post('/api/push/test', {
        subscription: { endpoint: 'https://push.example.test/x', keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } },
      }),
      ENV,
    );
    expect(res.status).toBe(503);
  });
});
