// Typed seams for Stage 4 (passive audio + ML) and Stage 5 (cloud relay).
// Stage 3 only calls `onTelemetry1Hz` and `onTier3Escalation`; the passive-audio
// input exists so Stage 4 can attach a Web Worker without a refactor.
import type { SentinelState } from './wasm/abi';
import type { BioacousticScores } from './bioacoustics/types';

/** 1 Hz uplink payload shape of PRD 11.1, without the session identity. */
export interface Telemetry1Hz {
  tsMs: number;
  state: SentinelState;
  fault: string;
  bpm: number;
  sqi: number;
  apneaS: number;
  lockedRangeCm: number;
  bodyPresent: boolean;
  displacementMm: number;
  paradoxCorr: number;
  hilbert: number;
  /**
   * Read-only scalar flags from the Stage 4 passive worker. They are optional so
   * a Stage 3-only producer, or an older row, still satisfies the shape.
   */
  coughEvent?: boolean;
  wheezeProb?: number;
  gaspEvent?: boolean;
}

/**
 * 2 s of 16 kHz mono audio in volatile RAM. Kept as the documented Stage 4/5
 * seam. The Stage 4 worker deliberately does not route this through the main
 * thread: the raw frames travel worklet -> worker over a MessageChannel, and
 * only `BioacousticScores` reaches React.
 */
export interface PassiveAudioInput {
  tsMs: number;
  sampleRate: 16000;
  samples: Float32Array;
}

/** Scalar passive-bioacoustics hop, safe to hand to the UI and the engine. */
export type PassiveAudioScoresInput = BioacousticScores;

/** Tier 3 packet. Stage 5 adds `sendPhoto` targets to the same object. */
export interface EscalationPacket {
  tsMs: number;
  trigger: string;
  tier: number;
  bpm: number;
  sqi: number;
  apneaS: number;
  waveformPng: Blob | null;
}

export type OnPassiveAudioInput = (input: PassiveAudioInput) => void;
export type OnPassiveAudioScores = (scores: PassiveAudioScoresInput) => void;
export type OnTelemetry1Hz = (telemetry: Telemetry1Hz) => void;
export type OnTier3Escalation = (packet: EscalationPacket) => void | Promise<void>;

export interface HookBus {
  /** Stage 4: register the YAMNet worker tap. */
  registerPassiveAudioInput(hook: OnPassiveAudioInput): () => void;
  /** Stage 4: register the scalar score sink (dashboard, session, uplink). */
  registerPassiveAudioScores(hook: OnPassiveAudioScores): () => void;
  /** Stage 5: register the 1 Hz relay writer. */
  registerTelemetry1Hz(hook: OnTelemetry1Hz): () => void;
  /** Stage 5: register the remote alert dispatcher. */
  registerTier3Escalation(hook: OnTier3Escalation): () => void;
  emitPassiveAudioInput(input: PassiveAudioInput): void;
  emitPassiveAudioScores(scores: PassiveAudioScoresInput): void;
  emitTelemetry1Hz(telemetry: Telemetry1Hz): void;
  emitTier3Escalation(packet: EscalationPacket): void;
}

export function createHookBus(): HookBus {
  const passive: OnPassiveAudioInput[] = [];
  const passiveScores: OnPassiveAudioScores[] = [];
  const telemetry: OnTelemetry1Hz[] = [];
  const tier3: OnTier3Escalation[] = [];
  const drop = <T>(list: T[], item: T) => {
    const i = list.indexOf(item);
    if (i >= 0) list.splice(i, 1);
  };
  return {
    registerPassiveAudioInput(hook) {
      passive.push(hook);
      return () => drop(passive, hook);
    },
    registerPassiveAudioScores(hook) {
      passiveScores.push(hook);
      return () => drop(passiveScores, hook);
    },
    registerTelemetry1Hz(hook) {
      telemetry.push(hook);
      return () => drop(telemetry, hook);
    },
    registerTier3Escalation(hook) {
      tier3.push(hook);
      return () => drop(tier3, hook);
    },
    emitPassiveAudioInput(input) {
      for (const h of passive) h(input);
    },
    emitPassiveAudioScores(scores) {
      for (const h of passiveScores) h(scores);
    },
    emitTelemetry1Hz(t) {
      for (const h of telemetry) h(t);
    },
    emitTier3Escalation(packet) {
      for (const h of tier3) void h(packet);
    },
  };
}
