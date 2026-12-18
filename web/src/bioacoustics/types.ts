// Scalar result of one passive-bioacoustics hop. No samples travel with this
// object: the worker owns the only copy of the audio and hands the rest of the
// app nothing but these numbers and flags.
export interface BioacousticScores {
  tsMs: number;
  gaspProb: number;
  gaspEvent: boolean;
  snoreProb: number;
  wheezeProb: number;
  coughProb: number;
  coughEvent: boolean;
  speechMusicGate: boolean;
  snoreDropoutS: number;
  recoveryGasp: boolean;
  cpapLeak: boolean;
  o2Masked: boolean;
  hearVerifiedWheeze: number | null;
  hearAbnormalProb: number | null;
  hearState: HearState;
  yamnetState: YamnetState;
  topClass: string;
  /** Always 0. Reported so the dashboard can prove the privacy guarantee. */
  audioSavedBytes: 0;
}

export type HearState = 'off' | 'idle' | 'pending' | 'ok' | 'error';
export type YamnetState = 'loading' | 'ready' | 'unavailable';

export function emptyScores(nowMs = Date.now()): BioacousticScores {
  return {
    tsMs: nowMs,
    gaspProb: 0,
    gaspEvent: false,
    snoreProb: 0,
    wheezeProb: 0,
    coughProb: 0,
    coughEvent: false,
    speechMusicGate: false,
    snoreDropoutS: 0,
    recoveryGasp: false,
    cpapLeak: false,
    o2Masked: false,
    hearVerifiedWheeze: null,
    hearAbnormalProb: null,
    hearState: 'off',
    yamnetState: 'loading',
    topClass: 'none',
    audioSavedBytes: 0,
  };
}

/** Worker -> main thread messages. */
export type BioWorkerOut =
  | { type: 'scores'; scores: BioacousticScores }
  | { type: 'status'; yamnet: YamnetState; hear: HearState; message: string };

/** Main thread -> worker messages. */
export type BioWorkerIn =
  | { type: 'init'; sampleRate: number; cpap: boolean; hearEndpoint: string; hearToken?: string }
  | { type: 'state'; state: string }
  | { type: 'stop' };
