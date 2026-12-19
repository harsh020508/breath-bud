import { describe, expect, it } from 'vitest';
import type { EscalationPacket } from '../hooks';
import {
  CHECK_IN_TEXT,
  LocalEscalation,
  VOCAL_FLOOR_RMS,
  type EscalationDeps,
  type EscalationObservable,
} from '../escalation/localEscalation';

const calm = (over: Partial<EscalationObservable> = {}): EscalationObservable => ({
  state: 'MONITORING',
  tier: 0,
  micRms: 0.001,
  bpm: 14,
  sqi: 82,
  apneaS: 0,
  bodyPresent: true,
  ...over,
});

const FIRING = (tier: number, over: Partial<EscalationObservable> = {}) =>
  calm({ state: 'TIERED_ESCALATION', tier, apneaS: 18, bpm: 0, ...over });

function makeDeps() {
  const calls = {
    spoken: [] as string[],
    speechStops: 0,
    sirenStarts: 0,
    sirenStops: 0,
    packets: [] as EscalationPacket[],
    logs: [] as string[],
  };
  const deps: EscalationDeps = {
    speak: (t) => calls.spoken.push(t),
    stopSpeech: () => {
      calls.speechStops += 1;
    },
    startSiren: () => {
      calls.sirenStarts += 1;
    },
    stopSiren: () => {
      calls.sirenStops += 1;
    },
    renderPng: async () => new Blob(['png'], { type: 'image/png' }),
    onTier3: (p) => calls.packets.push(p),
    log: (m) => calls.logs.push(m),
  };
  return { calls, deps };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe('local escalation ladder', () => {
  it('speaks once on tier 1, sirens on tier 2, packets on tier 3', async () => {
    const { calls, deps } = makeDeps();
    let acks = 0;
    const esc = new LocalEscalation(deps, () => {
      acks += 1;
    });

    esc.observe(FIRING(0), 1000);
    expect(calls.spoken).toHaveLength(0);
    expect(esc.activeTier).toBe(0);

    esc.observe(FIRING(1), 1040);
    expect(calls.spoken).toEqual([CHECK_IN_TEXT]);
    esc.observe(FIRING(1, { apneaS: 20 }), 1080);
    expect(calls.spoken).toHaveLength(1);
    expect(calls.sirenStarts).toBe(0);

    esc.observe(FIRING(2, { apneaS: 25 }), 1120);
    expect(calls.sirenStarts).toBe(1);

    esc.observe(FIRING(3, { apneaS: 35 }), 1160);
    await flush();
    expect(calls.packets).toHaveLength(1);
    expect(calls.packets[0].tier).toBe(3);
    expect(calls.packets[0].apneaS).toBe(35);
    expect(calls.packets[0].waveformPng).not.toBeNull();
    expect(calls.packets[0].trigger).toMatch(/No breath for 35 s, body in bed/);
    expect(acks).toBe(0);
    expect(esc.activeTier).toBe(3);
  });

  it('omits the body-in-bed phrase when bodyPresent is false', async () => {
    const { calls, deps } = makeDeps();
    const esc = new LocalEscalation(deps, () => undefined);
    esc.observe(FIRING(3, { bodyPresent: false }), 100);
    await flush();
    expect(calls.packets).toHaveLength(1);
    expect(calls.packets[0].trigger).not.toContain('body in bed');
  });

  it('stops everything when the sentinel leaves escalation', () => {
    const { calls, deps } = makeDeps();
    const esc = new LocalEscalation(deps, () => undefined);
    esc.observe(FIRING(2), 100);
    expect(calls.sirenStarts).toBe(1);
    esc.observe(calm(), 200);
    expect(calls.sirenStops).toBe(1);
    expect(calls.speechStops).toBe(1);
    expect(esc.activeTier).toBe(0);
    expect(calls.logs.some((l) => /closed/i.test(l))).toBe(true);
  });

  it('re-arms the ladder on a second escalation', () => {
    const { calls, deps } = makeDeps();
    const esc = new LocalEscalation(deps, () => undefined);
    esc.observe(FIRING(1), 100);
    esc.observe(calm(), 200);
    esc.observe(FIRING(1), 300);
    expect(calls.spoken).toHaveLength(2);
  });

  it('cancels on sustained vocal energy, not on a single loud frame', () => {
    const { calls, deps } = makeDeps();
    let acks = 0;
    const esc = new LocalEscalation(deps, () => {
      acks += 1;
    });

    // learn the quiet baseline first
    for (let i = 0; i < 10; i++) esc.observe(calm({ micRms: 0.001 }), i * 46);

    esc.observe(FIRING(1, { micRms: 0.02 }), 500);
    expect(acks).toBe(0);
    esc.observe(FIRING(1, { micRms: 0.001 }), 540);
    esc.observe(FIRING(1, { micRms: 0.02 }), 580);
    expect(acks).toBe(0);
    esc.observe(FIRING(1, { micRms: 0.02 }), 900);
    expect(acks).toBe(1);
    expect(calls.logs.some((l) => /Vocal reply/i.test(l))).toBe(true);
    expect(calls.sirenStops).toBeGreaterThanOrEqual(1);
  });

  it('needs an audible shout, not the sonar echo', () => {
    const { deps } = makeDeps();
    let acks = 0;
    const esc = new LocalEscalation(deps, () => {
      acks += 1;
    });
    for (let i = 0; i < 10; i++) esc.observe(calm({ micRms: 0.0005 }), i * 46);
    esc.observe(FIRING(1, { micRms: VOCAL_FLOOR_RMS * 0.9 }), 500);
    esc.observe(FIRING(1, { micRms: VOCAL_FLOOR_RMS * 0.9 }), 900);
    expect(acks).toBe(0);
  });

  it('acknowledge is a no-op when nothing is running', () => {
    const { deps, calls } = makeDeps();
    let acks = 0;
    const esc = new LocalEscalation(deps, () => {
      acks += 1;
    });
    esc.acknowledge();
    expect(acks).toBe(0);
    expect(calls.logs).toHaveLength(0);
  });

  it('drops a packet whose escalation was cancelled while the PNG rendered', async () => {
    const { deps, calls } = makeDeps();
    let resolvePng: (b: Blob) => void = () => undefined;
    deps.renderPng = () =>
      new Promise<Blob>((resolve) => {
        resolvePng = resolve;
      });
    const esc = new LocalEscalation(deps, () => undefined);
    esc.observe(FIRING(3), 100);
    esc.observe(calm(), 200);
    resolvePng(new Blob(['late']));
    await flush();
    expect(calls.packets).toHaveLength(0);
  });

  it('suppresses vocal auto-cancel while self-audio (TTS or siren) is playing', () => {
    const { deps } = makeDeps();
    let playing = true;
    deps.isSelfAudioPlaying = () => playing;
    let acks = 0;
    const esc = new LocalEscalation(deps, () => {
      acks += 1;
    });
    for (let i = 0; i < 10; i++) esc.observe(calm({ micRms: 0.001 }), i * 46);
    esc.observe(FIRING(2, { micRms: 0.08 }), 500);
    esc.observe(FIRING(2, { micRms: 0.08 }), 950);
    expect(acks).toBe(0);

    playing = false;
    esc.observe(FIRING(1, { micRms: 0.02 }), 1100);
    esc.observe(FIRING(1, { micRms: 0.02 }), 1450);
    expect(acks).toBe(1);
  });
});
