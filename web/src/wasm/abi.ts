// Mirror of crates/breathbud-wasm/src/lib.rs. Every index here must match the
// Rust constant with the same name; src/__tests__/abi.test.ts checks the order.
export const ABI_VERSION = 4;

export const FRAME_N = 1024;
export const QUANTUM = 128;
export const QUANTA_PER_FRAME = FRAME_N / QUANTUM;
export const WATERFALL_BINS = 512;
export const WAVEFORM_LEN = 256;

export const TELEM_LEN = 40;

export const TELEM = {
  frame: 0,
  state: 1,
  event: 2,
  fault: 3,
  tier: 4,
  sqi: 5,
  snrDb: 6,
  bpm: 7,
  breathIntervals: 8,
  displacementMm: 9,
  tidalPct: 10,
  hilbert: 11,
  paradoxCorr: 12,
  paradoxical: 13,
  hypopnea: 14,
  agonal: 15,
  apneaS: 16,
  motionMmS: 17,
  lockedRangeCm: 18,
  lockedBin: 19,
  locked: 20,
  k0Bin: 21,
  k0LevelDb: 22,
  k0CalDb: 23,
  k0Jitter: 24,
  nearDb: 25,
  farDb: 26,
  nearCalDb: 27,
  farCalDb: 28,
  bcg: 29,
  coughCount: 30,
  bgDelta: 31,
  bodyPresent: 32,
  p2pMm: 33,
  arcX: 34,
  arcY: 35,
  arcRadius: 36,
  arcRms: 37,
  arcConverged: 38,
  frameRateHz: 39,
} as const;

/** Names in index order, identical to `TELEM_LAYOUT` in Rust. */
export const TELEM_LAYOUT = [
  'frame',
  'state',
  'event',
  'fault',
  'tier',
  'sqi',
  'snr_db',
  'bpm',
  'breath_intervals',
  'displacement_mm',
  'tidal_pct',
  'hilbert',
  'paradox_corr',
  'paradoxical',
  'hypopnea',
  'agonal',
  'apnea_s',
  'motion_mm_s',
  'locked_range_cm',
  'locked_bin',
  'locked',
  'k0_bin',
  'k0_level_db',
  'k0_cal_db',
  'k0_jitter',
  'near_db',
  'far_db',
  'near_cal_db',
  'far_cal_db',
  'bcg',
  'cough_count',
  'bg_delta',
  'body_present',
  'p2p_mm',
  'arc_x',
  'arc_y',
  'arc_radius',
  'arc_rms',
  'arc_converged',
  'frame_rate_hz',
] as const;

// SentinelState enum order in crates/breathbud-core/src/state_machine.rs.
export const STATE_NAMES = [
  'CALIBRATING',
  'MONITORING',
  'MOTION_PAUSE',
  'BED_EMPTY',
  'SENSOR_FAULT',
  'TIERED_ESCALATION',
] as const;
export type SentinelState = (typeof STATE_NAMES)[number];

// Event enum order.
export const EVENT_NAMES = [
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
] as const;

// FaultCode enum order.
export const FAULT_NAMES = ['NONE', 'MUTED', 'OCCLUDED', 'ROUTE', 'IMU', 'LOW_SQI'] as const;

export interface Telemetry {
  frame: number;
  state: SentinelState;
  event: string;
  fault: string;
  tier: number;
  sqi: number;
  snrDb: number;
  bpm: number;
  breathIntervals: number;
  displacementMm: number;
  tidalPct: number;
  hilbert: number;
  paradoxCorr: number;
  paradoxical: boolean;
  hypopnea: boolean;
  agonal: boolean;
  apneaS: number;
  motionMmS: number;
  lockedRangeCm: number;
  lockedBin: number;
  locked: boolean;
  k0Bin: number;
  k0LevelDb: number;
  k0CalDb: number;
  k0Jitter: number;
  nearDb: number;
  farDb: number;
  nearCalDb: number;
  farCalDb: number;
  bcg: boolean;
  coughCount: number;
  bgDelta: number;
  bodyPresent: boolean;
  p2pMm: number;
  arcX: number;
  arcY: number;
  arcRadius: number;
  arcRms: number;
  arcConverged: boolean;
  frameRateHz: number;
}

const pair = (v: number): number => (Number.isFinite(v) ? v : 0);
const flag = (v: number): boolean => v > 0.5;

/** Decode one telemetry block straight out of the WASM linear memory. */
export function decodeTelemetry(t: Float32Array): Telemetry {
  if (t.length < TELEM_LEN) throw new Error(`telemetry block is ${t.length}, expected ${TELEM_LEN}`);
  const stateIdx = Math.round(t[TELEM.state]);
  const eventIdx = Math.round(t[TELEM.event]);
  const faultIdx = Math.round(t[TELEM.fault]);
  return {
    frame: pair(t[TELEM.frame]),
    state: STATE_NAMES[stateIdx] ?? 'CALIBRATING',
    event: EVENT_NAMES[eventIdx] ?? 'NONE',
    fault: FAULT_NAMES[faultIdx] ?? 'NONE',
    tier: pair(t[TELEM.tier]),
    sqi: pair(t[TELEM.sqi]),
    snrDb: pair(t[TELEM.snrDb]),
    bpm: pair(t[TELEM.bpm]),
    breathIntervals: pair(t[TELEM.breathIntervals]),
    displacementMm: pair(t[TELEM.displacementMm]),
    tidalPct: pair(t[TELEM.tidalPct]),
    hilbert: pair(t[TELEM.hilbert]),
    paradoxCorr: pair(t[TELEM.paradoxCorr]),
    paradoxical: flag(t[TELEM.paradoxical]),
    hypopnea: flag(t[TELEM.hypopnea]),
    agonal: flag(t[TELEM.agonal]),
    apneaS: pair(t[TELEM.apneaS]),
    motionMmS: pair(t[TELEM.motionMmS]),
    lockedRangeCm: pair(t[TELEM.lockedRangeCm]),
    lockedBin: pair(t[TELEM.lockedBin]),
    locked: flag(t[TELEM.locked]),
    k0Bin: pair(t[TELEM.k0Bin]),
    k0LevelDb: pair(t[TELEM.k0LevelDb]),
    k0CalDb: pair(t[TELEM.k0CalDb]),
    k0Jitter: pair(t[TELEM.k0Jitter]),
    nearDb: pair(t[TELEM.nearDb]),
    farDb: pair(t[TELEM.farDb]),
    nearCalDb: pair(t[TELEM.nearCalDb]),
    farCalDb: pair(t[TELEM.farCalDb]),
    bcg: flag(t[TELEM.bcg]),
    coughCount: pair(t[TELEM.coughCount]),
    bgDelta: pair(t[TELEM.bgDelta]),
    bodyPresent: flag(t[TELEM.bodyPresent]),
    p2pMm: pair(t[TELEM.p2pMm]),
    arcX: pair(t[TELEM.arcX]),
    arcY: pair(t[TELEM.arcY]),
    arcRadius: pair(t[TELEM.arcRadius]),
    arcRms: pair(t[TELEM.arcRms]),
    arcConverged: flag(t[TELEM.arcConverged]),
    frameRateHz: pair(t[TELEM.frameRateHz]),
  };
}

/** One-way range of one CIR bin, metres. Same formula as range_engine::bin_size_m. */
export function binSizeM(sampleRate: number): number {
  return 343.0 / (2.0 * sampleRate);
}

export function binToMeters(bin: number, sampleRate: number): number {
  return bin * binSizeM(sampleRate);
}

export function metersToBin(m: number, sampleRate: number): number {
  return m / binSizeM(sampleRate);
}

/** True when the engine has no reliable rate because chest motion is too weak. */
export function isWeakSignal(t: { state: SentinelState; bpm: number; sqi: number }): boolean {
  return t.state === 'MONITORING' && t.bpm <= 0 && t.sqi < 35;
}

/** Colour classes for the SQI dot: green, amber, red. */
export function sqiTone(sqi: number): 'good' | 'warn' | 'bad' {
  if (sqi >= 65) return 'good';
  if (sqi >= 35) return 'warn';
  return 'bad';
}

export const STATE_LABEL: Record<SentinelState, string> = {
  CALIBRATING: 'Calibrating',
  MONITORING: 'Monitoring',
  MOTION_PAUSE: 'Motion pause',
  BED_EMPTY: 'Bed empty',
  SENSOR_FAULT: 'Sensor fault',
  TIERED_ESCALATION: 'Escalating',
};
