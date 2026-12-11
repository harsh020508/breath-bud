// Deterministic pre-filters that run before YAMNet on the 16 kHz stream.
//
// These are plain signal-processing rules, not models: an O2 concentrator
// transient masker, a CPAP mask-leak hiss detector, a spectral wheeze
// corroborator and the OSA snore-dropout tracker. They run in the worker and
// never persist a sample.
import { SAMPLE_RATE_16K } from './ringbuffer';

/** RBJ biquad, transposed direct form II. */
export class Biquad {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  setBandpass(freqHz: number, q: number, sampleRate: number): void {
    const w0 = (2 * Math.PI * Math.min(freqHz, sampleRate * 0.49)) / sampleRate;
    const alpha = Math.sin(w0) / (2 * Math.max(0.05, q));
    const a0 = 1 + alpha;
    this.b0 = alpha / a0;
    this.b1 = 0;
    this.b2 = -alpha / a0;
    this.a1 = (-2 * Math.cos(w0)) / a0;
    this.a2 = (1 - alpha) / a0;
    this.reset();
  }

  /** Band-pass between `lowHz` and `highHz`. */
  setBand(lowHz: number, highHz: number, sampleRate: number): void {
    const center = Math.sqrt(lowHz * highHz);
    const q = center / Math.max(1, highHz - lowHz);
    this.setBandpass(center, q, sampleRate);
  }

  process(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }

  reset(): void {
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
}

export function rms(block: Float32Array): number {
  if (block.length === 0) return 0;
  let acc = 0;
  for (let i = 0; i < block.length; i++) acc += block[i] * block[i];
  return Math.sqrt(acc / block.length);
}

/** Band power over total power ratio of one block. */
function bandRatio(filter: Biquad, block: Float32Array): number {
  let total = 0;
  let band = 0;
  for (let i = 0; i < block.length; i++) {
    const x = block[i];
    const y = filter.process(x);
    total += x * x;
    band += y * y;
  }
  if (total < 1e-12) return 0;
  return band / total;
}

// ---------------------------------------------------------------------------
// O2 concentrator impulse masker
// ---------------------------------------------------------------------------

export const O2_MIN_GAP_S = 4.5;
export const O2_IMPULSE_S = 0.08;

/**
 * Oxygen concentrators purge their sieve every 5-10 s with a <80 ms click.
 * A click is a huge peak over a quiet baseline, so we zero the pulse (and only
 * the pulse) to keep it out of YAMNet. The 4.5 s refractory (just under the
 * documented 5 s minimum) stops speech and coughs from being chewed up.
 */
export class O2ImpulseMasker {
  private readonly rate: number;
  private readonly sustain: number;
  private env = 0;
  private envAlpha: number;
  private sampleIndex = 0;
  private lastImpulse = -1e9;
  private maskLeft = 0;
  maskedCount = 0;
  lastMaskAtS = -1;

  constructor(sampleRate: number = SAMPLE_RATE_16K) {
    this.rate = sampleRate;
    // ~120 ms slow envelope so a click does not raise the baseline.
    this.envAlpha = 1 - Math.exp(-1 / (0.12 * sampleRate));
    this.sustain = Math.max(1, Math.round(O2_IMPULSE_S * sampleRate));
  }

  /** Mask impulses in place. Returns the number of samples zeroed. */
  process(block: Float32Array): number {
    let masked = 0;
    for (let i = 0; i < block.length; i++) {
      const x = block[i];
      const a = Math.abs(x);
      this.env += (a - this.env) * this.envAlpha;
      this.sampleIndex += 1;
      if (this.maskLeft > 0) {
        block[i] = 0;
        this.maskLeft -= 1;
        masked += 1;
        continue;
      }
      const gapS = (this.sampleIndex - this.lastImpulse) / this.rate;
      const quiet = this.env < 0.012;
      const impulsive = a > Math.max(0.035, this.env * 10);
      if (quiet && impulsive && gapS >= O2_MIN_GAP_S) {
        this.lastImpulse = this.sampleIndex;
        this.maskLeft = this.sustain - 1;
        this.maskedCount += 1;
        this.lastMaskAtS = this.sampleIndex / this.rate;
        block[i] = 0;
        masked += 1;
      }
    }
    return masked;
  }

  reset(): void {
    this.env = 0;
    this.sampleIndex = 0;
    this.lastImpulse = -1e9;
    this.maskLeft = 0;
    this.maskedCount = 0;
    this.lastMaskAtS = -1;
  }
}

// ---------------------------------------------------------------------------
// CPAP mask-leak hiss detector
// ---------------------------------------------------------------------------

export const CPAP_LEAK_RATIO = 0.38;
export const CPAP_LEAK_HOLD_S = 1.5;

/**
 * A CPAP/BiPAP blower and a leaking mask push a steady hiss into 4.0-7.5 kHz.
 * We watch the energy fraction of that band; a sustained fraction above the
 * threshold is a leak, which suppresses the snore-dropout OSA rule because the
 * blower masks snoring anyway.
 */
export class CpapHissDetector {
  private readonly filter = new Biquad();
  private holdS = 0;
  private quietS = 0;
  leak = false;
  lastRatio = 0;

  constructor(sampleRate: number = SAMPLE_RATE_16K) {
    this.filter.setBand(4000, 7500, sampleRate);
  }

  /** Feed one 16 kHz block; `dtS` is the block duration. */
  process(block: Float32Array, dtS: number): boolean {
    const energy = rms(block);
    const ratio = energy < 1e-4 ? 0 : bandRatio(this.filter, block);
    this.lastRatio = ratio;
    if (ratio >= CPAP_LEAK_RATIO && energy >= 1e-4) {
      this.holdS += dtS;
      this.quietS = 0;
      if (this.holdS >= CPAP_LEAK_HOLD_S) this.leak = true;
    } else {
      this.quietS += dtS;
      this.holdS = 0;
      if (this.quietS >= 1.0) this.leak = false;
    }
    return this.leak;
  }

  reset(): void {
    this.filter.reset();
    this.holdS = 0;
    this.quietS = 0;
    this.leak = false;
    this.lastRatio = 0;
  }
}

// ---------------------------------------------------------------------------
// Spectral wheeze corroborator
// ---------------------------------------------------------------------------

export const WHEEZE_BAND_RATIO = 0.25;

/**
 * Asthma wheeze is a tonal 200-1200 Hz whistle. YAMNet can be fooled by a
 * broadband cough or a fan; requiring a sustained fraction of the block's
 * energy inside the wheeze band rejects most of those.
 */
export class WheezeCorroborator {
  private readonly filter = new Biquad();
  private sustain = 0;
  lastRatio = 0;

  constructor(sampleRate: number = SAMPLE_RATE_16K) {
    this.filter.setBand(200, 1200, sampleRate);
  }

  /** Returns the smoothed band ratio and whether it is sustained. */
  process(block: Float32Array, dtS: number): { ratio: number; sustained: boolean } {
    const ratio = bandRatio(this.filter, block);
    this.lastRatio = ratio;
    if (ratio >= WHEEZE_BAND_RATIO) this.sustain += dtS;
    else this.sustain = Math.max(0, this.sustain - 2 * dtS);
    return { ratio, sustained: this.sustain >= 0.5 };
  }

  reset(): void {
    this.filter.reset();
    this.sustain = 0;
    this.lastRatio = 0;
  }
}

// ---------------------------------------------------------------------------
// OSA snore-dropout tracker
// ---------------------------------------------------------------------------

export const SNORE_ON = 0.35;
export const SNORE_OFF = 0.15;
export const OSA_DROPOUT_S = 10;

export interface DropoutState {
  /** Silence since snoring stopped, seconds. */
  dropoutS: number;
  /** Snort/gasp closed a >=10 s dropout on this hop. One shot. */
  recoveryGasp: boolean;
  inDropout: boolean;
  snoring: boolean;
}

/**
 * Classic OSA signature: rhythmic snoring, then a >=10 s silence (the
 * obstruction), then a snort/gasp as the sleeper recovers. The tracker only
 * counts the dropout after it has actually heard snoring, so a quiet sleeper
 * who never snores cannot manufacture an OSA event.
 */
export class SnoreDropoutTracker {
  private heardSnore = false;
  private silenceS = 0;
  private sawRecovery = false;
  snoring = false;

  update(snoreProb: number, snortOrGasp: boolean, dtS: number): DropoutState {
    this.sawRecovery = false;
    if (snoreProb >= SNORE_ON) {
      this.heardSnore = true;
      this.snoring = true;
      this.silenceS = 0;
    } else if (this.snoring) {
      if (snoreProb < SNORE_OFF) {
        this.silenceS += dtS;
      } else {
        this.silenceS = 0;
      }
    }

    if (snortOrGasp && this.heardSnore) {
      if (this.silenceS >= OSA_DROPOUT_S) this.sawRecovery = true;
      this.silenceS = 0;
      this.snoring = snoreProb >= SNORE_ON;
    }

    return {
      dropoutS: this.snoring ? this.silenceS : 0,
      recoveryGasp: this.sawRecovery,
      inDropout: this.snoring && this.silenceS >= OSA_DROPOUT_S,
      snoring: this.snoring,
    };
  }

  reset(): void {
    this.heardSnore = false;
    this.silenceS = 0;
    this.sawRecovery = false;
    this.snoring = false;
  }
}
