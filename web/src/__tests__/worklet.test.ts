import { describe, expect, it } from 'vitest';
import {
  FRAME_N,
  QUANTA_PER_FRAME,
  QUANTUM,
  FrameFramer,
  TelemetryThrottle,
} from '../audio/breathbud-worklet.js';

function quantum(value: number): Float32Array {
  const q = new Float32Array(QUANTUM);
  q.fill(value);
  return q;
}

describe('AudioWorklet 128 -> 1024 framing', () => {
  it('uses 8 render quanta per engine frame', () => {
    expect(QUANTA_PER_FRAME).toBe(8);
    expect(FRAME_N).toBe(1024);
    expect(QUANTUM).toBe(128);
  });

  it('assembles exactly one frame from eight quanta', () => {
    const framer = new FrameFramer();
    let full = 0;
    for (let i = 0; i < QUANTA_PER_FRAME; i++) {
      if (framer.writeQuantum(quantum(i))) full += 1;
    }
    expect(full).toBe(1);
    expect(framer.frameCount).toBe(1);
    expect(framer.writeAt).toBe(0);
    // quantum i must land at sample i*128
    expect(framer.rx[0]).toBe(0);
    expect(framer.rx[127]).toBe(0);
    expect(framer.rx[128]).toBe(1);
    expect(framer.rx[7 * 128]).toBe(7);
    expect(framer.rx[FRAME_N - 1]).toBe(7);
  });

  it('reports a full frame only on the eighth quantum', () => {
    const framer = new FrameFramer();
    const flags = Array.from({ length: 16 }, (_, i) => framer.writeQuantum(quantum(i % 8)));
    expect(flags.slice(0, 7).every((f) => f === false)).toBe(true);
    expect(flags[7]).toBe(true);
    expect(flags[8]).toBe(false);
    expect(flags[15]).toBe(true);
    expect(framer.frameCount).toBe(2);
  });

  it('writes silence when the microphone gives no channel', () => {
    const framer = new FrameFramer();
    framer.writeQuantum(quantum(9));
    framer.writeQuantum(null);
    expect(framer.rx[0]).toBe(9);
    expect(framer.rx[128]).toBe(0);
    expect(framer.rx[255]).toBe(0);
  });

  it('serves the transmit frame back in eight quanta, then silence', () => {
    const framer = new FrameFramer();
    const tx = new Float32Array(FRAME_N);
    for (let i = 0; i < FRAME_N; i++) tx[i] = i / 1000;
    framer.loadTx(tx);

    const left = new Float32Array(QUANTUM);
    const right = new Float32Array(QUANTUM);
    const seen: number[] = [];
    for (let i = 0; i < QUANTA_PER_FRAME; i++) {
      framer.readQuantum(left, right);
      seen.push(left[0]);
      expect(right[0]).toBe(left[0]);
    }
    expect(seen.map((v) => Math.round(v * 1000))).toEqual([0, 128, 256, 384, 512, 640, 768, 896]);

    framer.readQuantum(left, right);
    expect(Array.from(left).every((v) => v === 0)).toBe(true);
  });

  it('resets cleanly between sessions', () => {
    const framer = new FrameFramer();
    for (let i = 0; i < QUANTA_PER_FRAME; i++) framer.writeQuantum(quantum(3));
    framer.loadTx(new Float32Array(FRAME_N).fill(1));
    framer.reset();
    expect(framer.writeAt).toBe(0);
    expect(framer.frameCount).toBe(0);
    expect(framer.rx.every((v) => v === 0)).toBe(true);
    const left = new Float32Array(QUANTUM);
    framer.readQuantum(left, null);
    expect(left.every((v) => v === 0)).toBe(true);
  });

  it('rejects a frame size that is not a multiple of the quantum', () => {
    expect(() => new FrameFramer(1000, 128)).toThrow();
    expect(() => new FrameFramer().loadTx(new Float32Array(64))).toThrow();
  });

  it('throttles telemetry to about 25 Hz', () => {
    const throttle = new TelemetryThrottle(2);
    const posts = Array.from({ length: 10 }, () => throttle.tick());
    expect(posts.filter(Boolean)).toHaveLength(5);
    expect(posts[1]).toBe(true);
    expect(posts[9]).toBe(true);
    const slow = new TelemetryThrottle(0);
    expect(slow.every).toBe(1);
  });
});
