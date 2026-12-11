import { describe, expect, it } from 'vitest';
import {
  EVENT_NAMES,
  FAULT_NAMES,
  STATE_NAMES,
  TELEM,
  TELEM_LEN,
  TELEM_LAYOUT,
  binSizeM,
  binToMeters,
  decodeTelemetry,
  metersToBin,
  sqiTone,
} from '../wasm/abi';

describe('telemetry ABI', () => {
  it('has TELEM_LEN unique indices in the documented order', () => {
    const values = Object.values(TELEM);
    expect(values).toHaveLength(TELEM_LEN);
    expect(new Set(values).size).toBe(TELEM_LEN);
    expect(Math.min(...values)).toBe(0);
    expect(Math.max(...values)).toBe(TELEM_LEN - 1);
    expect(TELEM_LAYOUT).toHaveLength(TELEM_LEN);
    expect(TELEM_LAYOUT[TELEM.frame]).toBe('frame');
    expect(TELEM_LAYOUT[TELEM.bpm]).toBe('bpm');
    expect(TELEM_LAYOUT[TELEM.paradoxCorr]).toBe('paradox_corr');
    expect(TELEM_LAYOUT[TELEM.frameRateHz]).toBe('frame_rate_hz');
  });

  it('mirrors the Rust enum order', () => {
    expect([...STATE_NAMES]).toEqual([
      'CALIBRATING',
      'MONITORING',
      'MOTION_PAUSE',
      'BED_EMPTY',
      'SENSOR_FAULT',
      'TIERED_ESCALATION',
    ]);
    expect([...EVENT_NAMES]).toEqual([
      'NONE',
      'CALIBRATED',
      'MONITORING',
      'MOTION_PAUSE',
      'BED_EMPTY',
      'RETURNED',
      'FALL_CHECK',
      'TIER1',
      'TIER2',
      'TIER3',
      'CANCELED',
      'FAULT',
      'FAULT_CLEARED',
      'OSA_EVENT',
      'ASTHMA',
      'AGONAL_BYPASS',
      'CPAP_LEAK',
    ]);
    expect([...FAULT_NAMES]).toEqual(['NONE', 'MUTED', 'OCCLUDED', 'ROUTE', 'IMU', 'LOW_SQI']);
  });

  it('decodes a live block field by field', () => {
    const raw = new Float32Array(TELEM_LEN).fill(-1);
    raw[TELEM.frame] = 4711;
    raw[TELEM.state] = 5;
    raw[TELEM.event] = 7;
    raw[TELEM.fault] = 2;
    raw[TELEM.tier] = 3;
    raw[TELEM.sqi] = 82;
    raw[TELEM.bpm] = 14.2;
    raw[TELEM.lockedRangeCm] = 60.4;
    raw[TELEM.lockedBin] = 169;
    raw[TELEM.locked] = 1;
    raw[TELEM.paradoxCorr] = -0.71;
    raw[TELEM.paradoxical] = 1;
    raw[TELEM.arcX] = 0.31;
    raw[TELEM.arcY] = -0.12;
    raw[TELEM.frameRateHz] = 46.875;

    const t = decodeTelemetry(raw);
    expect(t.frame).toBe(4711);
    expect(t.state).toBe('TIERED_ESCALATION');
    expect(t.event).toBe('TIER1');
    expect(t.fault).toBe('OCCLUDED');
    expect(t.tier).toBe(3);
    expect(t.sqi).toBe(82);
    expect(t.bpm).toBeCloseTo(14.2, 5);
    expect(t.lockedRangeCm).toBeCloseTo(60.4, 5);
    expect(t.lockedBin).toBe(169);
    expect(t.locked).toBe(true);
    expect(t.paradoxical).toBe(true);
    expect(t.paradoxCorr).toBeCloseTo(-0.71, 5);
    expect(t.arcX).toBeCloseTo(0.31, 5);
    expect(t.arcY).toBeCloseTo(-0.12, 5);
    expect(t.frameRateHz).toBeCloseTo(46.875, 5);
    expect(t.hypopnea).toBe(false);
  });

  it('rejects a short block', () => {
    expect(() => decodeTelemetry(new Float32Array(10))).toThrow();
  });

  it('maps bins to range exactly like the engine', () => {
    expect(binSizeM(48000)).toBeCloseTo(343 / 96000, 9);
    expect(metersToBin(0.6, 48000)).toBeCloseTo(167.93, 1);
    expect(binToMeters(168, 48000)).toBeCloseTo(0.6, 2);
    expect(binToMeters(metersToBin(1.35, 48000), 48000)).toBeCloseTo(1.35, 6);
  });

  it('tones the SQI dot at the documented thresholds', () => {
    expect(sqiTone(90)).toBe('good');
    expect(sqiTone(65)).toBe('good');
    expect(sqiTone(64)).toBe('warn');
    expect(sqiTone(35)).toBe('warn');
    expect(sqiTone(34)).toBe('bad');
  });
});
