import { describe, expect, it } from 'vitest';
import { bandSnrDb, lbtFromSpectrum, mergeLbt, runSweep, type SweepProbe } from '../calibration/measure';
import { checkRoute } from '../calibration/route';
import { selectBand, sweepFrequencies } from '../calibration/sweep';

const SR = 48000;
const FFT = 4096;

function spectrum(): Float32Array {
  return new Float32Array(FFT / 2).fill(-100);
}

function setBand(data: Float32Array, f0: number, f1: number, db: number): void {
  const binHz = SR / (data.length * 2);
  for (let i = Math.floor(f0 / binHz); i <= Math.ceil(f1 / binHz); i++) data[i] = db;
}

describe('audio route guard', () => {
  it('blocks Bluetooth earbuds on the output', () => {
    const r = checkRoute([
      { kind: 'audioinput', label: 'Default - Microphone (Realtek)' },
      { kind: 'audiooutput', label: 'Headphones (AirPods Pro)' },
    ]);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/AirPods/);
  });

  it('blocks a headset microphone', () => {
    const r = checkRoute([
      { kind: 'audioinput', label: 'Headset Microphone (Jabra Evolve)' },
      { kind: 'audiooutput', label: 'Speakers (Realtek)' },
    ]);
    expect(r.ok).toBe(false);
  });

  it('allows the built-in speaker and microphone', () => {
    const r = checkRoute([
      { kind: 'audioinput', label: 'MacBook Pro Microphone' },
      { kind: 'audiooutput', label: 'MacBook Pro Speakers' },
    ]);
    expect(r.ok).toBe(true);
    expect(r.label).toBe('MacBook Pro Speakers');
  });

  it('accepts hidden labels after permission is granted', () => {
    const r = checkRoute([
      { kind: 'audioinput', label: '' },
      { kind: 'audiooutput', label: '' },
    ]);
    expect(r.ok).toBe(true);
    expect(r.reason).toMatch(/hidden/i);
  });

  it('does not claim the listed headset is the active output', () => {
    const r = checkRoute([
      { kind: 'audioinput', label: 'Default - Microphone' },
      { kind: 'audiooutput', label: 'Headphones (AirPods Pro)' },
    ]);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/connected/i);
    expect(r.reason).not.toMatch(/is routing audio away/i);
  });
});

describe('LBT sub-band hopping', () => {
  const points = sweepFrequencies().map((freqHz) => ({
    freqHz,
    snrDb: freqHz <= 17500 || freqHz >= 19500 ? 25 : 5,
  }));

  it('skips a sub-band that overlaps an occupied frequency', () => {
    const busy = selectBand(points, { sampleRate: 48000, occupiedHz: [18500] });
    expect(busy.mode).toBe('lucky_chirp');
    expect(busy.fHigh <= 18000 || busy.fLow >= 19000).toBe(true);
    const quiet = selectBand(points, { sampleRate: 48000, occupiedHz: [] });
    expect(quiet.mode).toBe('lucky_chirp');
  });

  it('falls back to white noise when a busy band blocks the only good window', () => {
    const only = sweepFrequencies().map((freqHz) => ({ freqHz, snrDb: freqHz >= 17500 && freqHz <= 19500 ? 25 : 5 }));
    const choice = selectBand(only, { sampleRate: 48000, occupiedHz: [17500, 18000, 18500, 19000, 19500] });
    expect(choice.mode).toBe('white_noise');
  });
});

describe('listen before talk', () => {
  it('detects a foreign ultrasonic source', () => {
    const data = spectrum();
    setBand(data, 18500, 19000, -45);
    const report = lbtFromSpectrum(data, SR);
    expect(report.occupied).toBe(true);
    expect(report.marginDb).toBeGreaterThan(12);
  });

  it('passes a quiet room', () => {
    const report = lbtFromSpectrum(spectrum(), SR);
    expect(report.occupied).toBe(false);
  });

  it('takes the worst of several snapshots and reports the peak frequency', () => {
    const quiet = lbtFromSpectrum(spectrum(), SR);
    const loud = spectrum();
    setBand(loud, 18500, 19000, -30);
    const busy = lbtFromSpectrum(loud, SR);
    expect(mergeLbt([quiet, busy]).occupied).toBe(true);
    expect(mergeLbt([]).occupied).toBe(false);
    expect(mergeLbt([]).peakHz).toBe(0);
    expect(busy.peakHz).toBeGreaterThan(18300);
    expect(busy.peakHz).toBeLessThan(19100);
  });
});

describe('loopback sweep measurement', () => {
  it('reports the band level above the microphone floor', () => {
    const data = spectrum();
    setBand(data, 3000, 8000, -85);
    setBand(data, 18250, 18750, -55);
    expect(bandSnrDb(data, SR, 18500)).toBeCloseTo(30, 0);
  });

  it('plays every step of the sweep and records it', async () => {
    const played: number[] = [];
    let loud = false;
    const probe: SweepProbe = {
      sampleRate: SR,
      spectrum: () => {
        const data = spectrum();
        setBand(data, 3000, 8000, -90);
        // headroom above 21.5 kHz so the last step's +/-250 Hz window is inside
        if (loud) setBand(data, 16000, 22500, -50);
        return data;
      },
      play: async (freqHz) => {
        played.push(freqHz);
        loud = true;
      },
    };
    const points = await runSweep(probe, { toneMs: 0 });
    expect(played).toEqual(sweepFrequencies());
    expect(points).toHaveLength(played.length);
    expect(points.every((p) => p.snrDb > 20)).toBe(true);
    expect(points[0].freqHz).toBe(16500);
    expect(points[points.length - 1].freqHz).toBe(21500);
  });

  it('captures mid-tone spectrum via onToneActive before oscillator stops', async () => {
    const probe: SweepProbe = {
      sampleRate: SR,
      spectrum: () => {
        const data = spectrum();
        setBand(data, 3000, 8000, -90);
        if (active) setBand(data, 16000, 22500, -48);
        return data;
      },
      play: async (_freqHz, _ms, onToneActive) => {
        active = true;
        onToneActive?.();
        active = false;
      },
    };
    let active = false;
    const points = await runSweep(probe, { toneMs: 10 });
    expect(points.every((p) => p.snrDb > 25)).toBe(true);
  });
});
