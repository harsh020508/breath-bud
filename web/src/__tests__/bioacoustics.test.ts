import { describe, expect, it } from 'vitest';
import { HearClient } from '../bioacoustics/hearClient';
import {
  CpapHissDetector,
  O2ImpulseMasker,
  SnoreDropoutTracker,
  WheezeCorroborator,
} from '../bioacoustics/prefilter';
import { RING_BYTES, RING_SAMPLES, SAMPLE_RATE_16K, VolatileRing } from '../bioacoustics/ringbuffer';
import { StreamResampler, lowpassKernel } from '../bioacoustics/resampler';
import { emptyScores } from '../bioacoustics/types';
import { EMPTY_YAMNET, speechMusicGate } from '../bioacoustics/yamnet';

const sine = (freq: number, rate: number, n: number, amp = 0.5): Float32Array => {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
};

const rmsFrom = (data: Float32Array, skip = 0): number => {
  let acc = 0;
  let n = 0;
  for (let i = skip; i < data.length; i++) {
    acc += data[i] * data[i];
    n += 1;
  }
  return n === 0 ? 0 : Math.sqrt(acc / n);
};

describe('volatile ring buffer', () => {
  it('is exactly 32,000 samples / 128 KB and overwrites the oldest audio', () => {
    const ring = new VolatileRing(RING_SAMPLES);
    expect(RING_SAMPLES).toBe(32_000);
    expect(RING_BYTES).toBe(128_000);
    expect(ring.bytes).toBe(128_000);

    ring.push(Float32Array.from({ length: RING_SAMPLES }, (_, i) => i));
    const last = new Float32Array(4);
    expect(ring.readLast(4, last)).toBe(4);
    expect(Array.from(last)).toEqual([31_996, 31_997, 31_998, 31_999]);

    ring.push(Float32Array.from([-1, -2]));
    const newest = new Float32Array(3);
    ring.readLast(3, newest);
    expect(Array.from(newest)).toEqual([31_999, -1, -2]);
    expect(ring.size).toBe(RING_SAMPLES);
  });

  it('snapshots oldest first and clears without leaving data behind', () => {
    const ring = new VolatileRing(8);
    ring.push(Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    expect(Array.from(ring.snapshot(4))).toEqual([7, 8, 9, 10]);
    ring.clear();
    expect(ring.size).toBe(0);
    expect(ring.snapshot(4).length).toBe(0);
  });
});

describe('anti-aliased resampler', () => {
  it('uses each output sample and preserves a passband tone', () => {
    const r = new StreamResampler(48_000);
    expect(r.bypass).toBe(false);
    const out = r.process(sine(1000, 48_000, 4800));
    expect(out.length).toBeGreaterThanOrEqual(1598);
    expect(out.length).toBeLessThanOrEqual(1602);
    const amp = rmsFrom(out, 120) * Math.SQRT2;
    expect(amp).toBeGreaterThan(0.42);
    expect(amp).toBeLessThan(0.58);
  });

  it('attenuates content above the 16 kHz Nyquist', () => {
    const r = new StreamResampler(48_000);
    const out = r.process(sine(12_000, 48_000, 4800, 0.5));
    const amp = rmsFrom(out, 120) * Math.SQRT2;
    expect(amp).toBeLessThan(0.12);
  });

  it('handles a 44.1 kHz context at the same 16 kHz target', () => {
    const r = new StreamResampler(44_100);
    const out = r.process(sine(1000, 44_100, 4410));
    expect(out.length).toBeGreaterThanOrEqual(1596);
    expect(out.length).toBeLessThanOrEqual(1604);
    expect(rmsFrom(out, 120)).toBeGreaterThan(0.2);
  });

  it('builds a unity-gain low-pass kernel', () => {
    const h = lowpassKernel(7200, 48000, 63);
    const sum = h.reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 5);
  });
});

describe('speech / music gate', () => {
  it('rejects TV, podcast and music classes', () => {
    expect(speechMusicGate({ ...EMPTY_YAMNET, speechMusic: 0.82 })).toBe(true);
    expect(speechMusicGate({ ...EMPTY_YAMNET, speechMusic: 0.49, gasp: 0.9 })).toBe(false);
  });

  it('starts with no saved audio', () => {
    expect(emptyScores(1).audioSavedBytes).toBe(0);
  });
});

describe('O2 concentrator impulse masker', () => {
  it('zeroes a sub-80 ms click in a quiet room and respects the 4.5 s refractory', () => {
    const m = new O2ImpulseMasker(SAMPLE_RATE_16K);
    const quiet = new Float32Array(SAMPLE_RATE_16K).fill(0.001);
    for (let i = 0; i < 5; i++) m.process(quiet.slice());

    const click = new Float32Array(SAMPLE_RATE_16K).fill(0.001);
    click[500] = 0.6;
    m.process(click);
    expect(m.maskedCount).toBe(1);
    expect(click[500]).toBe(0);
    expect(click[600]).toBe(0);

    // One second later: still inside the refractory window, so nothing is cut.
    const early = new Float32Array(SAMPLE_RATE_16K).fill(0.001);
    early[500] = 0.6;
    m.process(early);
    expect(m.maskedCount).toBe(1);
    expect(early[500]).toBeCloseTo(0.6, 5);
  });
});

describe('CPAP mask-leak hiss detector', () => {
  it('latches after sustained 4.0-7.5 kHz hiss', () => {
    const d = new CpapHissDetector(SAMPLE_RATE_16K);
    const block = sine(5200, SAMPLE_RATE_16K, 1600);
    let leak = false;
    for (let i = 0; i < 20; i++) leak = d.process(block, 0.1);
    expect(leak).toBe(true);
    expect(d.lastRatio).toBeGreaterThan(0.38);
  });

  it('does not fire on low-frequency room noise', () => {
    const d = new CpapHissDetector(SAMPLE_RATE_16K);
    const block = sine(300, SAMPLE_RATE_16K, 1600);
    for (let i = 0; i < 30; i++) d.process(block, 0.1);
    expect(d.leak).toBe(false);
  });
});

describe('spectral wheeze corroborator', () => {
  it('marks a sustained 200-1200 Hz tone as sustained', () => {
    const w = new WheezeCorroborator(SAMPLE_RATE_16K);
    const block = sine(700, SAMPLE_RATE_16K, 1600);
    let state = w.process(block, 0.1);
    for (let i = 0; i < 8; i++) state = w.process(block, 0.1);
    expect(state.sustained).toBe(true);
    expect(state.ratio).toBeGreaterThan(0.25);
  });

  it('rejects a low hum', () => {
    const w = new WheezeCorroborator(SAMPLE_RATE_16K);
    const block = sine(60, SAMPLE_RATE_16K, 1600);
    let state = w.process(block, 0.1);
    for (let i = 0; i < 20; i++) state = w.process(block, 0.1);
    expect(state.sustained).toBe(false);
  });
});

describe('OSA snore-dropout tracker', () => {
  it('requires snore -> >=10 s silence -> recovery gasp', () => {
    const t = new SnoreDropoutTracker();
    t.update(0.8, false, 1);
    let dropout = 0;
    for (let i = 0; i < 10; i++) dropout = t.update(0.02, false, 1).dropoutS;
    expect(dropout).toBeGreaterThanOrEqual(10);
    const recovery = t.update(0.02, true, 1);
    expect(recovery.recoveryGasp).toBe(true);
    expect(recovery.dropoutS).toBe(0);
  });

  it('ignores a gasp from a sleeper who never snored', () => {
    const t = new SnoreDropoutTracker();
    for (let i = 0; i < 12; i++) t.update(0.01, false, 1);
    const out = t.update(0.01, true, 1);
    expect(out.recoveryGasp).toBe(false);
  });

  it('does not close the dropout early', () => {
    const t = new SnoreDropoutTracker();
    t.update(0.8, false, 1);
    for (let i = 0; i < 5; i++) t.update(0.02, false, 1);
    const out = t.update(0.02, true, 1);
    expect(out.recoveryGasp).toBe(false);
  });
});

describe('HeAR verifier circuit breaker', () => {
  const okResponse = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

  it('is inert when no endpoint is configured', async () => {
    const c = new HearClient('');
    expect(c.enabled).toBe(false);
    await expect(c.verify(new Float32Array(32_000), 1000)).resolves.toBeNull();
  });

  it('sends exactly 128 KB and clamps the probabilities', async () => {
    const c = new HearClient('https://hear.test/verify-audio');
    let sent = 0;
    let headers: Record<string, string> = {};
    const res = await c.verify(
      Float32Array.from({ length: 32_000 }, (_, i) => Math.sin(i / 10)),
      1000,
      async (_input, init) => {
        sent = (init?.body as ArrayBuffer).byteLength;
        headers = init?.headers as Record<string, string>;
        return okResponse({ wheeze_prob: 1.4, cough_prob: -0.2, abnormal_resp_prob: 0.61, latency_ms: 42 });
      },
    );
    expect(sent).toBe(RING_BYTES);
    expect(headers['x-sample-rate']).toBe('16000');
    expect(headers['x-samples']).toBe('32000');
    expect(res).toEqual({ wheezeProb: 1, coughProb: 0, abnormalRespProb: 0.61, latencyMs: 42 });
    expect(c.state).toBe('ok');
  });

  it('enforces a 15 s anomaly cooldown', async () => {
    const c = new HearClient('https://hear.test/verify-audio');
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return okResponse({ wheeze_prob: 0.7, cough_prob: 0.1, abnormal_resp_prob: 0.8 });
    };
    await c.verify(new Float32Array(32_000), 10_000, fetchImpl);
    await expect(c.verify(new Float32Array(32_000), 20_000, fetchImpl)).resolves.toBeNull();
    expect(calls).toBe(1);
    await expect(c.verify(new Float32Array(32_000), 25_000, fetchImpl)).resolves.toBeTruthy();
    expect(calls).toBe(2);
  });

  it('opens after two consecutive failures and closes after 60 s', async () => {
    const c = new HearClient('https://hear.test/verify-audio');
    const fail = async () => {
      throw new Error('offline');
    };
    await expect(c.verify(new Float32Array(32_000), 1000, fail)).resolves.toBeNull();
    await expect(c.verify(new Float32Array(32_000), 20_000, fail)).resolves.toBeNull();
    expect(c.circuitOpen(20_001)).toBe(true);
    expect(c.canRequest(70_000)).toBe(false);
    expect(c.canRequest(80_000)).toBe(true);
  });

  it('aborts a slow request after 2.5 s and never invents a score', async () => {
    const c = new HearClient('https://hear.test/verify-audio', { timeoutMs: 20 });
    const fetchImpl = (_input: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    await expect(c.verify(new Float32Array(32_000), 1000, fetchImpl)).resolves.toBeNull();
    expect(c.state).toBe('error');
    expect(c.lastError.length).toBeGreaterThan(0);
  });
});
