// Streaming anti-aliased resampler for the passive bioacoustics tap.
//
// The sonar engine runs at the AudioContext rate (48 kHz, or 44.1 kHz on some
// devices). YAMNet expects 16 kHz mono, so every block is low-passed with a
// windowed-sinc FIR whose cutoff is just under the 8 kHz output Nyquist, then
// evaluated at 16 kHz output positions. A 48 kHz block therefore drops to every
// third sample; 44.1 kHz uses the same FIR with a fractional read position.
//
// This runs in the Web Worker, never on the AudioWorklet render thread.
import { SAMPLE_RATE_16K } from './ringbuffer';

const TAPS = 63;

/** Hamming-windowed sinc low-pass, unity DC gain. */
export function lowpassKernel(cutoffHz: number, inputRate: number, taps = TAPS): Float32Array {
  if (taps % 2 === 0) throw new Error('taps must be odd');
  const fc = Math.max(1e-4, Math.min(0.499, cutoffHz / inputRate)); // cycles / sample
  const m = taps - 1;
  const h = new Float32Array(taps);
  let sum = 0;
  for (let n = 0; n < taps; n++) {
    const x = n - m / 2;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / m);
    h[n] = sinc * w;
    sum += h[n];
  }
  if (sum !== 0) for (let n = 0; n < taps; n++) h[n] /= sum;
  return h;
}

/**
 * Low-pass then resample to 16 kHz with linear interpolation between the
 * filtered samples. Stateful: feed consecutive input blocks, receive the
 * matching output blocks. Not used by the worklet.
 */
export class StreamResampler {
  readonly inputRate: number;
  readonly outputRate: number;
  private readonly kernel: Float32Array;
  private readonly tail: Float32Array;
  private readonly ratio: number;
  private blockStart = 0;
  private nextOut = 0;

  constructor(inputRate: number, outputRate: number = SAMPLE_RATE_16K) {
    if (!Number.isFinite(inputRate) || inputRate < 8000) throw new Error(`unsupported input rate ${inputRate}`);
    if (!Number.isFinite(outputRate) || outputRate <= 0) throw new Error(`unsupported output rate ${outputRate}`);
    this.inputRate = inputRate;
    this.outputRate = outputRate;
    this.ratio = inputRate / outputRate;
    // Cut at 45% of the output Nyquist (7.2 kHz for 16 kHz) so nothing folds.
    this.kernel = lowpassKernel(outputRate * 0.45, inputRate);
    this.tail = new Float32Array(this.kernel.length - 1);
  }

  /** True when the context rate already matches the target. */
  get bypass(): boolean {
    return Math.abs(this.inputRate - this.outputRate) < 1e-6;
  }

  process(input: Float32Array): Float32Array {
    if (this.bypass) return input.slice();

    const taps = this.kernel.length;
    const tailLen = taps - 1;
    const combined = new Float32Array(tailLen + input.length);
    combined.set(this.tail, 0);
    combined.set(input, tailLen);

    const filtered = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const c = tailLen + i;
      let acc = 0;
      for (let k = 0; k < taps; k++) acc += this.kernel[k] * combined[c - k];
      filtered[i] = acc;
    }
    this.tail.set(combined.subarray(combined.length - tailLen));

    const maxOut = Math.ceil(input.length / this.ratio) + 2;
    const out = new Float32Array(maxOut);
    let n = 0;
    const end = this.blockStart + input.length;
    while (this.nextOut <= end - 1 && n < maxOut) {
      const local = this.nextOut - this.blockStart;
      const i0 = Math.floor(local);
      const frac = local - i0;
      const a = filtered[i0] ?? 0;
      const b = filtered[i0 + 1] ?? a;
      out[n++] = a + (b - a) * frac;
      this.nextOut += this.ratio;
    }
    this.blockStart = end;
    return out.subarray(0, n);
  }

  /** Output samples that one input block of `n` samples will yield. */
  outputCount(n: number): number {
    return Math.ceil(n / this.ratio);
  }

  reset(): void {
    this.tail.fill(0);
    this.blockStart = 0;
    this.nextOut = 0;
  }
}
