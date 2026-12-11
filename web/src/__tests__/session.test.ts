import { describe, expect, it } from 'vitest';
import { chartPoints, buildReportPdf } from '../session/report';
import { SessionRecorder, WAVE_RING } from '../session/session';
import { decodeTelemetry, type Telemetry } from '../wasm/abi';

function telemetry(over: Record<string, number> = {}): Telemetry {
  const raw = new Float32Array(40);
  raw[1] = 1; // MONITORING
  raw[5] = 80;
  raw[7] = 14;
  for (const [k, v] of Object.entries(over)) raw[Number(k)] = v;
  return decodeTelemetry(raw);
}

describe('session recorder', () => {
  it('tracks min, average and max respiration', () => {
    const rec = new SessionRecorder();
    const bpms = [12, 14, 16, 15, 13];
    bpms.forEach((bpm, i) => rec.push(telemetry({ 7: bpm }), 1000 + i * 1000));
    const s = rec.summary(7000);
    expect(s.bpmMin).toBe(12);
    expect(s.bpmMax).toBe(16);
    expect(s.bpmAvg).toBeCloseTo(14, 5);
    expect(s.avgSqi).toBe(80);
    expect(s.samples).toBe(5);
    expect(s.minutes).toBeCloseTo(0.1, 1);
  });

  it('counts one apnea event per escalation entry, and OSA only with effort', () => {
    const rec = new SessionRecorder();
    rec.push(telemetry(), 0);
    rec.push(telemetry({ 1: 5, 16: 18, 12: -0.72 }), 1000);
    rec.push(telemetry({ 1: 5, 16: 20, 12: -0.72 }), 2000);
    rec.push(telemetry(), 3000);
    rec.push(telemetry({ 1: 5, 16: 16 }), 4000);
    const s = rec.summary(5000);
    expect(s.apneaCount).toBe(2);
    expect(s.osaCount).toBe(1);
  });

  it('counts bed exits and cough spikes once', () => {
    const rec = new SessionRecorder();
    rec.push(telemetry(), 0);
    rec.push(telemetry({ 1: 3 }), 1000);
    rec.push(telemetry({ 1: 3 }), 2000);
    rec.push(telemetry({ 1: 1, 30: 1 }), 3000);
    rec.push(telemetry({ 1: 1, 30: 1 }), 4000);
    const s = rec.summary(5000);
    expect(s.bedExits).toBe(1);
    expect(s.coughCount).toBe(1);
  });

  it('keeps only the newest displacement in the ring', () => {
    const rec = new SessionRecorder();
    for (let i = 0; i < WAVE_RING + 50; i++) rec.push(telemetry({ 9: i }), i * 40);
    const wave = rec.waveform();
    expect(wave).toHaveLength(WAVE_RING);
    expect(wave[wave.length - 1]).toBe(WAVE_RING + 49);
    expect(wave[0]).toBe(50);
  });

  it('ignores respiration while calibrating', () => {
    const rec = new SessionRecorder();
    rec.push(telemetry({ 1: 0, 7: 40 }), 0);
    const s = rec.summary(1000);
    expect(s.bpmAvg).toBe(0);
    expect(s.bpmMax).toBe(0);
  });
});

describe('morning report PDF', () => {
  const summary = new SessionRecorder().summary(1000);

  it('maps a series into the chart rectangle', () => {
    const pts = chartPoints(Float32Array.from([0, 5, 10]), 10, 100, 200, 50, { min: 0, max: 10 });
    expect(pts).toHaveLength(3);
    expect(pts[0]).toEqual([10, 100]);
    expect(pts[1][0]).toBeCloseTo(110, 5);
    // PDF space grows downward, so the maximum lands at the bottom edge
    expect(pts[2][1]).toBeCloseTo(150, 5);
    const up = chartPoints(Float32Array.from([0, 10]), 0, 0, 100, 100, { min: 0, max: 10 });
    expect(up[1][1]).toBeCloseTo(100, 5);
    expect(chartPoints(new Float32Array(0), 0, 0, 10, 10)).toEqual([]);
  });

  it('writes a structurally valid single page', () => {
    const bytes = buildReportPdf({
      summary: { ...summary, minutes: 420, bpmMin: 9, bpmAvg: 14.2, bpmMax: 22, apneaCount: 3, osaCount: 1, avgSqi: 78 },
      waveform: Float32Array.from([0, 1, -1, 0.4, -0.2]),
      bpmTrend: Float32Array.from([12, 14, 13, 16, 15]),
      generatedAt: new Date('2026-12-11T06:30:00Z'),
      profile: 'Adult (CPAP)',
    });
    const text = new TextDecoder().decode(bytes);

    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('/Type /Catalog');
    expect(text).toContain('Morning Respiratory Summary');
    expect(text).toContain('420');
    expect(text).toContain('Adult \\(CPAP\\)');

    // `lastIndexOf('xref')` would hit the "startxref" keyword, so anchor on newlines
    const xrefAt = text.indexOf('\nxref\n') + 1;
    const startxref = Number(text.slice(text.lastIndexOf('startxref')).split('\n')[1]);
    expect(startxref).toBe(xrefAt);

    const entries = text
      .slice(xrefAt)
      .split('\n')
      .filter((l) => /^\d{10} \d{5} [nf] $/.test(l));
    // one free entry plus one entry per object
    expect(entries).toHaveLength(7);
    expect(entries[0].trim().endsWith('f')).toBe(true);
    entries.slice(1).forEach((line, i) => {
      const offset = Number(line.slice(0, 10));
      expect(text.slice(offset, offset + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`);
    });

    const stream = /\/Length (\d+) >>\nstream\n/.exec(text);
    expect(stream).not.toBeNull();
    if (stream) {
      const declared = Number(stream[1]);
      const start = (stream.index ?? 0) + stream[0].length;
      expect(text.slice(start + declared, start + declared + 10)).toBe('\nendstream');
    }
  });
});
