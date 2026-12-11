import { describe, expect, it } from 'vitest';
import {
  SWEEP_STEP_HZ,
  defaultBand,
  selectBand,
  sweepFrequencies,
  type SweepPoint,
} from '../calibration/sweep';

function sweep(snr: (f: number) => number): SweepPoint[] {
  return sweepFrequencies().map((f) => ({ freqHz: f, snrDb: snr(f) }));
}

describe('loopback sweep', () => {
  it('steps 16.5 to 21.5 kHz in 500 Hz steps', () => {
    const f = sweepFrequencies();
    expect(f[0]).toBe(16500);
    expect(f[f.length - 1]).toBe(21500);
    expect(f).toHaveLength(11);
    expect(f[1] - f[0]).toBe(SWEEP_STEP_HZ);
  });

  it('chooses a 2.0 kHz window above 17 kHz when the band is strong', () => {
    const choice = selectBand(sweep(() => 22));
    expect(choice.mode).toBe('lucky_chirp');
    expect(choice.fLow).toBeGreaterThanOrEqual(17000);
    expect(choice.fHigh - choice.fLow).toBe(2000);
    expect(choice.snrDb).toBeCloseTo(22, 5);
  });

  it('skips a window with one dead step', () => {
    // 17-18.5 kHz is deaf, 19 kHz and up is clean
    const choice = selectBand(sweep((f) => (f >= 19000 ? 16 : 3)));
    expect(choice.mode).toBe('lucky_chirp');
    expect(choice.fLow).toBe(19000);
    expect(choice.fHigh).toBe(21000);
    expect(choice.snrDb).toBeCloseTo(16, 5);
  });

  it('falls back to 6-16 kHz white noise when ultrasound dies', () => {
    const choice = selectBand(sweep((f) => (f < 18000 ? 18 : 4)));
    expect(choice.mode).toBe('white_noise');
    expect(choice.fLow).toBe(6000);
    expect(choice.fHigh).toBe(16000);
    expect(choice.reason).toMatch(/white noise/i);
  });

  it('honours the 44.1 kHz ceiling', () => {
    const points = sweep((f) => (f >= 19500 ? 25 : 3));
    const wide = selectBand(points, { sampleRate: 48000 });
    expect(wide.mode).toBe('lucky_chirp');
    expect(wide.fLow).toBe(19500);

    const narrow = selectBand(points, { sampleRate: 44100 });
    expect(narrow.mode).toBe('white_noise');
    expect(narrow.fLow).toBe(6000);
  });

  it('refuses to guess from a short sweep', () => {
    const choice = selectBand([{ freqHz: 18000, snrDb: 30 }]);
    expect(choice.mode).toBe('white_noise');
    expect(choice.reason).toMatch(/not return enough/i);
  });

  it('ignores non-finite points', () => {
    const points = sweep(() => 20);
    points[0].snrDb = Number.NaN;
    const choice = selectBand(points);
    expect(choice.mode).toBe('lucky_chirp');
  });

  it('has a documented default band for a skipped sweep', () => {
    expect(defaultBand(48000)).toMatchObject({ mode: 'lucky_chirp', fLow: 18200, fHigh: 20500 });
    expect(defaultBand(44100)).toMatchObject({ mode: 'lucky_chirp', fLow: 17500, fHigh: 19500 });
    expect(defaultBand(48000).fHigh).toBe(20500);
    expect(defaultBand(48000, 'white_noise')).toMatchObject({ mode: 'white_noise', fLow: 6000, fHigh: 16000 });
  });
});
