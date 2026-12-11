// In-memory overnight statistics. Nothing is persisted: the object dies with the
// tab, so no audio and no clinical trace leaves the device.

import type { SentinelState, Telemetry } from '../wasm/abi';

/** 30 s of displacement at the throttled 23.4 Hz telemetry rate, rounded up. */
export const WAVE_RING = 768;

export interface OvernightSummary {
  startedAt: number;
  endedAt: number;
  minutes: number;
  bpmMin: number;
  bpmAvg: number;
  bpmMax: number;
  apneaCount: number;
  osaCount: number;
  coughCount: number;
  wheezeCount: number;
  bedExits: number;
  avgSqi: number;
  samples: number;
}

/** The subset of passive scores the session recorder needs. */
export interface PassiveNote {
  wheezeProb: number;
  hearVerifiedWheeze: number | null;
}

export class SessionRecorder {
  private startMs = 0;
  private lastMs = 0;
  private elapsedMs = 0;
  private bpmMin = Number.POSITIVE_INFINITY;
  private bpmMax = 0;
  private bpmSum = 0;
  private bpmN = 0;
  private sqiSum = 0;
  private sqiN = 0;
  private samples = 0;
  private lastState: SentinelState = 'CALIBRATING';
  private lastCough = 0;
  private wheezeActive = false;
  private lastWheezeMs = 0;
  private wave = new Float32Array(WAVE_RING);
  private waveHead = 0;
  private waveFilled = 0;
  private trend: number[] = [];

  apneaCount = 0;
  osaCount = 0;
  bedExits = 0;
  coughCount = 0;
  wheezeCount = 0;

  /** @param t telemetry frame, @param tsMs wall clock of the frame */
  push(t: Telemetry, tsMs: number): void {
    if (this.startMs === 0) {
      this.startMs = tsMs;
      this.lastMs = tsMs;
    }
    this.elapsedMs += Math.max(0, tsMs - this.lastMs);
    this.lastMs = tsMs;
    this.samples += 1;

    const sleeping = t.state === 'MONITORING' || t.state === 'MOTION_PAUSE';
    if (sleeping && t.bpm > 1 && Number.isFinite(t.bpm)) {
      this.bpmSum += t.bpm;
      this.bpmN += 1;
      this.bpmMin = Math.min(this.bpmMin, t.bpm);
      this.bpmMax = Math.max(this.bpmMax, t.bpm);
      if (this.trend.length < 1440) this.trend.push(t.bpm);
    }
    if (t.sqi > 0) {
      this.sqiSum += t.sqi;
      this.sqiN += 1;
    }

    if (t.state === 'TIERED_ESCALATION' && this.lastState !== 'TIERED_ESCALATION') {
      this.apneaCount += 1;
      if (t.apneaS >= 10 && (t.paradoxical || t.hypopnea || t.paradoxCorr < -0.5)) this.osaCount += 1;
    }
    if (t.state === 'BED_EMPTY' && this.lastState !== 'BED_EMPTY') this.bedExits += 1;
    if (t.coughCount > this.lastCough) this.coughCount += t.coughCount - this.lastCough;
    this.lastCough = t.coughCount;
    this.lastState = t.state;

    this.wave[this.waveHead] = t.displacementMm;
    this.waveHead = (this.waveHead + 1) % this.wave.length;
    if (this.waveFilled < this.wave.length) this.waveFilled += 1;
  }

  /**
   * Fold one scalar bioacoustics hop into the overnight stats. A wheeze episode
   * opens on a rising edge of YAMNet wheeze or a HeAR-verified wheeze and has a
   * 10 s refractory so one long attack is not counted per hop. No audio here.
   */
  notePassive(note: PassiveNote, tsMs: number): void {
    const verified = note.hearVerifiedWheeze !== null && note.hearVerifiedWheeze >= 0.5;
    const active = verified || note.wheezeProb >= 0.5;
    if (active && !this.wheezeActive && tsMs - this.lastWheezeMs >= 10_000) {
      this.wheezeCount += 1;
      this.lastWheezeMs = tsMs;
    }
    this.wheezeActive = active;
  }

  /** Oldest -> newest displacement in mm. */
  waveform(): Float32Array {
    const out = new Float32Array(this.waveFilled);
    const cap = this.wave.length;
    const start = (this.waveHead + cap - this.waveFilled) % cap;
    for (let i = 0; i < this.waveFilled; i++) out[i] = this.wave[(start + i) % cap];
    return out;
  }

  bpmTrend(): Float32Array {
    return Float32Array.from(this.trend);
  }

  get seconds(): number {
    return this.elapsedMs / 1000;
  }

  summary(nowMs = Date.now()): OvernightSummary {
    const end = this.startMs > 0 ? nowMs : 0;
    return {
      startedAt: this.startMs,
      endedAt: end,
      minutes: Math.round((this.elapsedMs / 60000) * 10) / 10,
      bpmMin: this.bpmN > 0 ? Math.round(this.bpmMin * 10) / 10 : 0,
      bpmAvg: this.bpmN > 0 ? Math.round((this.bpmSum / this.bpmN) * 10) / 10 : 0,
      bpmMax: this.bpmN > 0 ? Math.round(this.bpmMax * 10) / 10 : 0,
      apneaCount: this.apneaCount,
      osaCount: this.osaCount,
      coughCount: this.coughCount || 0,
      wheezeCount: this.wheezeCount,
      bedExits: this.bedExits,
      avgSqi: this.sqiN > 0 ? Math.round(this.sqiSum / this.sqiN) : 0,
      samples: this.samples,
    };
  }
}
