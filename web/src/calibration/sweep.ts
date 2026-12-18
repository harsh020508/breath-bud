// Pre-flight calibration logic that does not touch audio hardware, so Vitest can
// cover every decision the wizard takes.

export interface SweepPoint {
  freqHz: number;
  /** Band level above the 3-8 kHz microphone floor, dB. */
  snrDb: number;
}

export type EmitterMode = 'lucky_chirp' | 'white_noise';

export interface BandChoice {
  mode: EmitterMode;
  fLow: number;
  fHigh: number;
  /** Worst step inside the chosen window, dB. */
  snrDb: number;
  reason: string;
}

export const SWEEP_START_HZ = 16500;
export const SWEEP_STOP_HZ = 21500;
export const SWEEP_STEP_HZ = 500;
/** Maximum useful SNR window is 2.0-2.5 kHz wide (PRD 5.1). */
export const WINDOW_HZ = 2000;
export const MIN_USABLE_SNR_DB = 10;
/** Below this, the 44.1 kHz fallback band is no longer reachable. */
export const MIN_CARRIER_HZ = 17000;

export function sweepFrequencies(): number[] {
  const out: number[] = [];
  for (let f = SWEEP_START_HZ; f <= SWEEP_STOP_HZ + 1; f += SWEEP_STEP_HZ) out.push(f);
  return out;
}

interface Window {
  start: number;
  min: number;
  mean: number;
  score: number;
}

function windowsFor(points: SweepPoint[], minStart: number, maxStart: number): Window[] {
  const out: Window[] = [];
  for (const p of points) {
    const start = p.freqHz;
    if (start < minStart - 0.5 || start > maxStart + 0.5) continue;
    const inside = points.filter((q) => q.freqHz >= start - 0.5 && q.freqHz <= start + WINDOW_HZ + 0.5);
    if (inside.length < 3) continue;
    const min = Math.min(...inside.map((q) => q.snrDb));
    const mean = inside.reduce((a, q) => a + q.snrDb, 0) / inside.length;
    // flat high windows beat one sharp spike: weight the worst step heavily
    out.push({ start, min, mean, score: 0.7 * min + 0.3 * mean });
  }
  return out;
}

/**
 * Pick the carrier band from a real loopback sweep.
 *
 * 1. Score every 2.0 kHz window above 17 kHz by its worst and mean step.
 * 2. Take the best one. If its worst step is `< 10 dB`, the speaker or the OS
 *    (Windows Audio Enhancements, budget Android mic) cannot carry ultrasound:
 *    switch to the 6-16 kHz white-noise mode.
 * 3. On a 44.1 kHz device the window must stay below 19.5 kHz.
 */
export function selectBand(
  points: SweepPoint[],
  opts: { sampleRate?: number; minSnrDb?: number; minCarrierHz?: number; occupiedHz?: number[] } = {},
): BandChoice {
  const sampleRate = opts.sampleRate ?? 48000;
  const minSnr = opts.minSnrDb ?? MIN_USABLE_SNR_DB;
  const minCarrier = opts.minCarrierHz ?? MIN_CARRIER_HZ;
  const maxCarrier = sampleRate < 46000 ? 19500 : 21500;

  const clean = points
    .filter((p) => Number.isFinite(p.freqHz) && Number.isFinite(p.snrDb))
    .slice()
    .sort((a, b) => a.freqHz - b.freqHz);

  const fallback = (reason: string): BandChoice => ({
    mode: 'white_noise',
    fLow: 6000,
    fHigh: 16000,
    snrDb: 0,
    reason,
  });

  if (clean.length < 3) return fallback('The sweep did not return enough points. Using 6-16 kHz white noise.');

  const candidates = windowsFor(clean, minCarrier, maxCarrier - WINDOW_HZ);
  if (candidates.length === 0) {
    return fallback(`No 2.0 kHz window fits between ${minCarrier / 1000} and ${maxCarrier / 1000} kHz.`);
  }

  // LBT sub-band hopping: a window that overlaps an occupied frequency (with
  // 500 Hz guard on each side) is skipped when a free window exists.
  const occupied = (opts.occupiedHz ?? []).filter((f) => Number.isFinite(f) && f > 0);
  const isBusy = (start: number) =>
    occupied.some((f) => f >= start - 500 && f <= start + WINDOW_HZ + 500);
  const free = candidates.filter((c) => !isBusy(c.start));

  if (free.length === 0 && occupied.length > 0) {
    return fallback(
      'Every ultrasonic sub-band is occupied by another source. Hopped to 6-16 kHz white noise.',
    );
  }
  const usable = free.length > 0 ? free : candidates;
  usable.sort((a, b) => b.score - a.score || a.start - b.start);
  const best = usable[0];

  if (best.min < minSnr) {
    return fallback(
      `Ultrasonic SNR is ${best.min.toFixed(1)} dB at ${(best.start / 1000).toFixed(1)} kHz (needs ${minSnr} dB). ` +
        'Switched to 6-16 kHz white noise.',
    );
  }

  return {
    mode: 'lucky_chirp',
    fLow: best.start,
    fHigh: best.start + WINDOW_HZ,
    snrDb: best.min,
    reason: `Chirp ${(best.start / 1000).toFixed(1)}-${((best.start + WINDOW_HZ) / 1000).toFixed(1)} kHz at ${best.min.toFixed(1)} dB.`,
  };
}

/** Last-resort band when the user skips the sweep (never in the wizard flow). */
export function defaultBand(sampleRate: number, mode: EmitterMode = 'lucky_chirp'): BandChoice {
  if (mode === 'white_noise') {
    return { mode, fLow: 6000, fHigh: 16000, snrDb: 0, reason: 'White-noise mode selected by the profile.' };
  }
  const wide = sampleRate >= 46000;
  const lo = wide ? 18200 : 17500;
  return {
    mode,
    fLow: lo,
    fHigh: lo + (wide ? 2300 : 2000),
    snrDb: 0,
    reason: 'Default chirp band, sweep skipped.',
  };
}
