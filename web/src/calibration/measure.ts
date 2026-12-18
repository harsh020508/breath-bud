// Spectra -> numbers. Pure functions so the pre-flight checks are testable
// without a microphone.

import { sweepFrequencies, type SweepPoint } from './sweep';

export interface LbtReport {
  occupied: boolean;
  peakDb: number;
  floorDb: number;
  marginDb: number;
  /** Frequency of the strongest in-band peak, Hz, for sub-band hopping. */
  peakHz: number;
}

export interface SweepProbe {
  sampleRate: number;
  /** Latest `getFloatFrequencyData` block, dBFS per bin. */
  spectrum(): Float32Array;
  /** Play one gated tone, optionally sampling mid-tone while active, and resolve after stop. */
  play(freqHz: number, ms: number, onToneActive?: () => void): Promise<void>;
}

const binHz = (spectrum: Float32Array, sampleRate: number): number => sampleRate / (spectrum.length * 2);

function meanBand(spectrum: Float32Array, sampleRate: number, f0: number, f1: number): number {
  const df = binHz(spectrum, sampleRate);
  const lo = Math.max(0, Math.floor(f0 / df));
  const hi = Math.min(spectrum.length - 1, Math.ceil(f1 / df));
  let sum = 0;
  let n = 0;
  for (let i = lo; i <= hi; i++) {
    const v = spectrum[i];
    if (Number.isFinite(v) && v > -200) {
      sum += v;
      n += 1;
    }
  }
  return n > 0 ? sum / n : -120;
}

function peakInBand(spectrum: Float32Array, sampleRate: number, f0: number, f1: number): number {
  const df = binHz(spectrum, sampleRate);
  const lo = Math.max(0, Math.floor(f0 / df));
  const hi = Math.min(spectrum.length - 1, Math.ceil(f1 / df));
  let peak = -200;
  for (let i = lo; i <= hi; i++) {
    const v = spectrum[i];
    if (Number.isFinite(v) && v > peak) peak = v;
  }
  return peak;
}

/** Band level of one sweep step above the 3-8 kHz microphone floor. */
export function bandSnrDb(spectrum: Float32Array, sampleRate: number, freqHz: number): number {
  const band = meanBand(spectrum, sampleRate, freqHz - 250, freqHz + 250);
  const floor = meanBand(spectrum, sampleRate, 3000, 8000);
  return Math.round((band - floor) * 10) / 10;
}

/**
 * 500 ms passive Listen-Before-Talk: is another ultrasonic source already
 * running in 16.5-21.5 kHz? A 12 dB margin over the 8-14 kHz room floor counts
 * as occupied, and the wizard then skips that sub-band.
 */
export function lbtFromSpectrum(spectrum: Float32Array, sampleRate: number): LbtReport {
  const floorDb = meanBand(spectrum, sampleRate, 8000, 14000);
  const peakDb = peakInBand(spectrum, sampleRate, 16500, 21500);
  const marginDb = Math.round((peakDb - floorDb) * 10) / 10;
  // Peak frequency in 16.5-21.5 kHz, used to pick a clean sub-band to hop to.
  const df = binHz(spectrum, sampleRate);
  const lo = Math.max(0, Math.floor(16500 / df));
  const hi = Math.min(spectrum.length - 1, Math.ceil(21500 / df));
  let bestBin = lo;
  let bestVal = -200;
  for (let i = lo; i <= hi; i++) {
    const v = spectrum[i];
    if (Number.isFinite(v) && v > bestVal) {
      bestVal = v;
      bestBin = i;
    }
  }
  const peakHz = Math.round((bestBin + 0.5) * df);
  return { occupied: marginDb >= 12, peakDb, floorDb, marginDb, peakHz };
}

/** Accumulate several LBT snapshots: the loudest one wins. */
export function mergeLbt(reports: LbtReport[]): LbtReport {
  if (reports.length === 0) {
    return { occupied: false, peakDb: -120, floorDb: -120, marginDb: 0, peakHz: 0 };
  }
  return reports.reduce((a, b) => (b.marginDb > a.marginDb ? b : a));
}

/** Run the 16.5-21.5 kHz stepped sweep. Real tones, real microphone. */
export async function runSweep(
  probe: SweepProbe,
  opts: { onStep?: (done: number, total: number, point: SweepPoint) => void; toneMs?: number } = {},
): Promise<SweepPoint[]> {
  const freqs = sweepFrequencies();
  const toneMs = opts.toneMs ?? 120;
  const points: SweepPoint[] = [];
  for (const f of freqs) {
    let midSpectrum: Float32Array | null = null;
    await probe.play(f, toneMs, () => {
      midSpectrum = probe.spectrum();
    });
    const point: SweepPoint = {
      freqHz: f,
      snrDb: bandSnrDb(midSpectrum ?? probe.spectrum(), probe.sampleRate, f),
    };
    points.push(point);
    opts.onStep?.(points.length, freqs.length, point);
  }
  return points;
}
