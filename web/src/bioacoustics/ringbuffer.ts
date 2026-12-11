// Fixed-size, volatile-only audio ring. 32,000 float32 samples (128 KB) is
// exactly two seconds at 16 kHz. Nothing here touches localStorage, IndexedDB,
// the Cache API or the network: the buffer dies with the worker.
export const RING_SAMPLES = 32_000;
export const RING_BYTES = RING_SAMPLES * Float32Array.BYTES_PER_ELEMENT;
export const SAMPLE_RATE_16K = 16_000;
export const RING_SECONDS = RING_SAMPLES / SAMPLE_RATE_16K;

/** Circular buffer that overwrites the oldest sample. */
export class VolatileRing {
  readonly capacity: number;
  private readonly buf: Float32Array;
  private head = 0;
  private filled = 0;

  constructor(capacity: number = RING_SAMPLES) {
    if (!Number.isInteger(capacity) || capacity <= 0) throw new Error('ring capacity must be a positive integer');
    this.capacity = capacity;
    this.buf = new Float32Array(capacity);
  }

  /** Number of live samples, at most `capacity`. */
  get size(): number {
    return this.filled;
  }

  get bytes(): number {
    return this.buf.byteLength;
  }

  push(samples: Float32Array): void {
    const cap = this.capacity;
    let head = this.head;
    for (let i = 0; i < samples.length; i++) {
      this.buf[head] = samples[i];
      head += 1;
      if (head === cap) head = 0;
    }
    this.head = head;
    this.filled = Math.min(cap, this.filled + samples.length);
  }

  /** Copy the newest `n` samples, oldest first, into `out`. Returns the count. */
  readLast(n: number, out: Float32Array): number {
    const want = Math.max(0, Math.min(n, this.filled, out.length));
    const cap = this.capacity;
    let start = (this.head - want + cap) % cap;
    for (let i = 0; i < want; i++) {
      out[i] = this.buf[start];
      start += 1;
      if (start === cap) start = 0;
    }
    return want;
  }

  /** Allocate a copy of the newest `n` samples. Worker-scope only. */
  snapshot(n: number = this.filled): Float32Array {
    const out = new Float32Array(Math.max(0, Math.min(n, this.filled)));
    const got = this.readLast(out.length, out);
    return got === out.length ? out : out.subarray(0, got);
  }

  clear(): void {
    this.buf.fill(0);
    this.head = 0;
    this.filled = 0;
  }
}
