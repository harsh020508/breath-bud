// BreathBud Stage 5 relay. Stateless by design: it validates a scalar payload,
// fans the alert out to Web Push / ntfy / Telegram and forgets it. There is no
// database, no log sink and no storage binding, so nothing can be replayed or
// read back later.
//
//   POST /api/escalate   Tier 3 proof packet (JSON, <= 256 KB, PNG only)
//   POST /api/push/test  one Web Push test message
//   GET  /health         liveness for uptime checks

import { dispatchAll } from './channels';
import type { Env, EscalatePayload, FetchLike } from './types';
import { PayloadError, parseEscalatePayload, parseSubscription, readJsonBody } from './validate';
import { sendWebPush, vapidFromEnv, type VapidConfig } from './vapid';

const MAX_PUSH_TESTS_PER_HOUR = 6;
// Global per-isolate ceiling across all pair codes. A caller who rotates the
// pair_code could otherwise reset the per-code bucket and spam channels; 120
// alerts/hour is far above any real night but caps total outbound fan-out.
// Trust model: pair_code is the bearer capability. Client-supplied channels
// (ntfy/Telegram) are accepted and only used for that request; no state is
// stored. This is best-effort protection without a durable counter binding.
const MAX_ALERTS_GLOBAL_PER_HOUR = 120;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('origin');
    const cors = corsHeaders(env, origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    try {
      if (url.pathname === '/health' && request.method === 'GET') {
        return json({ ok: true, service: 'breathbud-relay', version: 5 }, 200, cors);
      }
      if (url.pathname === '/api/escalate' && request.method === 'POST') {
        return await handleEscalate(request, env, cors);
      }
      if (url.pathname === '/api/push/test' && request.method === 'POST') {
        return await handlePushTest(request, env, cors);
      }
      return json({ ok: false, error: 'not found' }, 404, cors);
    } catch (error) {
      if (error instanceof PayloadError) return json({ ok: false, error: error.message }, error.status, cors);
      return json({ ok: false, error: 'relay error' }, 500, cors);
    }
  },
};

function corsHeaders(env: Env, origin: string | null): Record<string, string> {
  const allowed = (env.ALLOWED_ORIGIN ?? '*').trim();
  let allowOrigin = 'null';
  if (allowed === '*') allowOrigin = '*';
  else if (origin && allowed.split(',').map((s) => s.trim()).includes(origin)) allowOrigin = origin;
  else allowOrigin = allowed.split(',')[0]?.trim() ?? 'null';

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(body: unknown, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// ---------------------------------------------------------------------------
// Burst safety
// ---------------------------------------------------------------------------
// A free Worker has no durable counter and no KV binding here, so the guard is a
// per-isolate sliding window plus a global ceiling. It is best effort: the real
// protection is that the patient app only sends a Tier 3 packet once per episode
// and the caregiver cannot trigger it at all.

const hits = new Map<string, number[]>();

function allow(key: string, limit: number, windowMs = 3_600_000, now = Date.now()): boolean {
  const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (list.length >= limit) {
    hits.set(key, list);
    return false;
  }
  list.push(now);
  hits.set(key, list);
  // Keep the map from growing without bound in a long-lived isolate.
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (v.every((t) => now - t >= windowMs)) hits.delete(k);
  }
  return true;
}

/** Exported for tests so the in-memory window can be reset between cases. */
export function resetRateLimits(): void {
  hits.clear();
}

async function handleEscalate(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const payload = parseEscalatePayload(await readJsonBody(request));
  const limit = clampInt(env.MAX_ALERTS_PER_HOUR, 10, 1, 60);
  if (!allow(`escalate:${payload.pair_code}`, limit)) {
    return json({ ok: false, error: 'alert burst limit reached for this pair code' }, 429, cors);
  }
  if (!allow('escalate:*global*', MAX_ALERTS_GLOBAL_PER_HOUR)) {
    return json({ ok: false, error: 'relay hourly alert ceiling reached' }, 429, cors);
  }

  const vapid = await safeVapid(env);
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as FetchLike;
  const results = await dispatchAll({
    payload,
    vapid,
    fetchImpl,
    fallbackNtfyTopic: env.NTFY_TOPIC?.trim() || undefined,
    fallbackTelegram:
      env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
        ? { bot_token: env.TELEGRAM_BOT_TOKEN, chat_id: env.TELEGRAM_CHAT_ID }
        : undefined,
  });

  const delivered = results.filter((r) => r.ok).length;
  // The response describes channels only. It never echoes the body or any part
  // of the PNG, so a caller cannot use the relay as a data store.
  return json(
    {
      ok: delivered > 0,
      delivered,
      attempted: results.length,
      channels: results.map((r) => ({ channel: r.channel, ok: r.ok, status: r.status ?? null })),
    },
    delivered > 0 ? 200 : 502,
    cors,
  );
}

async function handlePushTest(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  const body = (await readJsonBody(request)) as Record<string, unknown>;
  const subscription = parseSubscription(body.subscription);
  if (!allow(`push-test:${new URL(subscription.endpoint).host}`, MAX_PUSH_TESTS_PER_HOUR)) {
    return json({ ok: false, error: 'push test limit reached' }, 429, cors);
  }

  const vapid = await safeVapid(env);
  if (!vapid) {
    return json({ ok: false, error: 'this deployment has no VAPID keys configured' }, 503, cors);
  }

  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as FetchLike;
  const result = await sendWebPush(
    subscription,
    {
      title: 'BreathBud test alert',
      body: 'Urgent push is working on this device.',
      url: '/',
      tag: 'breathbud-test',
    },
    vapid,
    fetchImpl,
  );
  return json({ ok: result.ok, status: result.status ?? null }, result.ok ? 200 : 502, cors);
}

async function safeVapid(env: Env): Promise<VapidConfig | null> {
  try {
    return await vapidFromEnv(env);
  } catch {
    return null;
  }
}

function clampInt(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(value ?? '');
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export type { Env, EscalatePayload };
