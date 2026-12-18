// Event-driven HeAR verifier client.
//
// Only a worker-owned 2 s clip may leave the device, and only after YAMNet has
// already flagged an anomaly. A 2.5 s timeout, a 15 s anomaly cooldown and a
// breaker that opens after two consecutive failures keep a flaky free endpoint
// from ever touching the escalation path. The response buffer is zeroed after
// the request and nothing is logged or persisted.
import type { HearState } from './types';
import { SAMPLE_RATE_16K } from './ringbuffer';

export interface HearResult {
  wheezeProb: number;
  coughProb: number;
  abnormalRespProb: number;
  latencyMs: number;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HearOptions {
  timeoutMs?: number;
  cooldownMs?: number;
  breakerMs?: number;
  maxFailures?: number;
  /** Optional shared secret; sent as X-Hear-Token when the service requires it. */
  token?: string;
}

export const HEAR_TIMEOUT_MS = 2500;
export const HEAR_COOLDOWN_MS = 15_000;
export const HEAR_BREAKER_MS = 60_000;
export const HEAR_SAMPLES = 32_000;

const clamp01 = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  return Math.min(1, Math.max(0, n));
};

export class HearClient {
  readonly endpoint: string;
  readonly timeoutMs: number;
  readonly cooldownMs: number;
  readonly breakerMs: number;
  readonly maxFailures: number;
  readonly token: string;

  state: HearState = 'off';
  private lastAttempt = Number.NEGATIVE_INFINITY;
  private failures = 0;
  private openUntil = 0;
  lastError = '';

  constructor(endpoint: string, opts: HearOptions = {}) {
    this.endpoint = endpoint.trim();
    this.timeoutMs = opts.timeoutMs ?? HEAR_TIMEOUT_MS;
    this.cooldownMs = opts.cooldownMs ?? HEAR_COOLDOWN_MS;
    this.breakerMs = opts.breakerMs ?? HEAR_BREAKER_MS;
    this.maxFailures = opts.maxFailures ?? 2;
    this.token = (opts.token ?? '').trim();
    if (!this.endpoint) this.state = 'off';
  }

  get enabled(): boolean {
    return this.endpoint.length > 0;
  }

  /** True when the breaker is open at `nowMs`. */
  circuitOpen(nowMs: number): boolean {
    return nowMs < this.openUntil;
  }

  canRequest(nowMs: number): boolean {
    if (!this.enabled) return false;
    if (this.circuitOpen(nowMs)) return false;
    return nowMs - this.lastAttempt >= this.cooldownMs;
  }

  /**
   * Verify one 2 s clip. Returns null (never throws) when disabled, cooling
   * down, breaker-open or on any failure.
   */
  async verify(
    samples: Float32Array,
    nowMs: number = Date.now(),
    fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ): Promise<HearResult | null> {
    if (!this.canRequest(nowMs)) return null;
    this.lastAttempt = nowMs;
    this.state = 'pending';

    // Send a fixed-size copy; the worker's ring is never transferred.
    const copy = new Float32Array(HEAR_SAMPLES);
    copy.set(samples.subarray(0, Math.min(samples.length, HEAR_SAMPLES)));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const started = Date.now();
    try {
      const res = await fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-sample-rate': String(SAMPLE_RATE_16K),
          'x-samples': String(copy.length),
          'x-breathbud-stage': '4',
          ...(this.token ? { 'x-hear-token': this.token } : {}),
        },
        body: copy.buffer,
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit',
        keepalive: false,
      });
      if (!res.ok) throw new Error(`HeAR HTTP ${res.status}`);
      const body = (await res.json()) as Record<string, unknown>;
      const latency = typeof body.latency_ms === 'number' ? body.latency_ms : Date.now() - started;
      const result: HearResult = {
        wheezeProb: clamp01(body.wheeze_prob),
        coughProb: clamp01(body.cough_prob),
        abnormalRespProb: clamp01(body.abnormal_resp_prob),
        latencyMs: latency,
      };
      this.failures = 0;
      this.state = 'ok';
      this.lastError = '';
      return result;
    } catch (err) {
      this.failures += 1;
      this.state = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      if (this.failures >= this.maxFailures) {
        this.openUntil = nowMs + this.breakerMs;
        this.failures = 0;
      }
      return null;
    } finally {
      clearTimeout(timer);
      copy.fill(0);
    }
  }

  reset(): void {
    this.lastAttempt = Number.NEGATIVE_INFINITY;
    this.failures = 0;
    this.openUntil = 0;
    this.state = this.enabled ? 'idle' : 'off';
    this.lastError = '';
  }
}
