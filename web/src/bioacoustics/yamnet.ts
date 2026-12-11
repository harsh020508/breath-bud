// MediaPipe YAMNet wrapper. Real AudioSet scoring, no placeholders: if the WASM
// runtime or the model cannot load, the runner reports `unavailable` and the
// fusion simply receives no ML scores instead of invented ones.
//
// Class indices come from yamnet_class_map.csv (AudioSet ontology), which match
// the list in PRD 6.1:
//   36 Breathing, 37 Wheeze, 38 Snoring, 39 Gasp, 40 Pant, 41 Snort, 42 Cough.
import type { AudioClassifier } from '@mediapipe/tasks-audio';
import type { YamnetState } from './types';
import { SAMPLE_RATE_16K } from './ringbuffer';

export const YAMNET_CLASS = {
  breathing: 36,
  wheeze: 37,
  snoring: 38,
  gasp: 39,
  pant: 40,
  snort: 41,
  cough: 42,
} as const;

/** Speech, Conversation, Singing, Hubbub, Music, Musical instrument. */
export const SPEECH_MUSIC_CLASSES = [0, 2, 24, 65, 132, 133] as const;

export const YAMNET_CLASS_COUNT = 521;
export const SPEECH_MUSIC_GATE = 0.5;

export interface YamnetScores {
  breathing: number;
  wheeze: number;
  snore: number;
  gasp: number;
  pant: number;
  snort: number;
  cough: number;
  speechMusic: number;
  topIndex: number;
  topScore: number;
  topName: string;
}

export const EMPTY_YAMNET: YamnetScores = {
  breathing: 0,
  wheeze: 0,
  snore: 0,
  gasp: 0,
  pant: 0,
  snort: 0,
  cough: 0,
  speechMusic: 0,
  topIndex: -1,
  topScore: 0,
  topName: 'none',
};

const WASM_BASE = '/mediapipe';
const MODEL_URL = '/models/yamnet.tflite';

export class YamnetRunner {
  private classifier: AudioClassifier | null = null;
  state: YamnetState = 'loading';
  private error = '';

  get lastError(): string {
    return this.error;
  }

  /** Load the runtime and the TFLite weights. Safe to call once. */
  async load(): Promise<YamnetState> {
    if (this.classifier) {
      this.state = 'ready';
      return this.state;
    }
    try {
      // Dynamic so a worker with no MediaPipe support still runs the filters.
      const mod = await import('@mediapipe/tasks-audio');
      const fileset = await mod.FilesetResolver.forAudioTasks(WASM_BASE);
      this.classifier = await mod.AudioClassifier.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_URL, delegate: 'CPU' },
        maxResults: YAMNET_CLASS_COUNT,
        scoreThreshold: 0,
      });
      this.classifier.setDefaultSampleRate(SAMPLE_RATE_16K);
      this.state = 'ready';
    } catch (err) {
      this.classifier = null;
      this.state = 'unavailable';
      this.error = err instanceof Error ? err.message : String(err);
    }
    return this.state;
  }

  /**
   * Score up to 2 s of 16 kHz mono audio. The classifier splits long clips
   * itself; we keep the highest score per class index across result chunks.
   */
  score(samples: Float32Array): YamnetScores {
    if (!this.classifier || samples.length === 0) return { ...EMPTY_YAMNET };
    let results;
    try {
      results = this.classifier.classify(samples, SAMPLE_RATE_16K);
    } catch (err) {
      this.state = 'unavailable';
      this.error = err instanceof Error ? err.message : String(err);
      this.classifier = null;
      return { ...EMPTY_YAMNET };
    }

    const probs = new Float32Array(YAMNET_CLASS_COUNT);
    const names = new Array<string>(YAMNET_CLASS_COUNT).fill('');
    for (const result of results) {
      for (const head of result.classifications) {
        for (const cat of head.categories) {
          const idx = cat.index;
          if (idx < 0 || idx >= YAMNET_CLASS_COUNT) continue;
          if (cat.score > probs[idx]) probs[idx] = cat.score;
          if (cat.categoryName && !names[idx]) names[idx] = cat.categoryName;
        }
      }
    }

    let speechMusic = 0;
    for (const idx of SPEECH_MUSIC_CLASSES) speechMusic = Math.max(speechMusic, probs[idx]);
    let topIndex = -1;
    let topScore = 0;
    for (let i = 0; i < probs.length; i++) {
      if (probs[i] > topScore) {
        topScore = probs[i];
        topIndex = i;
      }
    }

    return {
      breathing: probs[YAMNET_CLASS.breathing],
      wheeze: probs[YAMNET_CLASS.wheeze],
      snore: probs[YAMNET_CLASS.snoring],
      gasp: probs[YAMNET_CLASS.gasp],
      pant: probs[YAMNET_CLASS.pant],
      snort: probs[YAMNET_CLASS.snort],
      cough: probs[YAMNET_CLASS.cough],
      speechMusic,
      topIndex,
      topScore,
      topName: topIndex >= 0 ? names[topIndex] || `class ${topIndex}` : 'none',
    };
  }

  close(): void {
    this.classifier?.close();
    this.classifier = null;
  }
}

/** Speech/Music Gate: reject TV, podcasts and music before fusing events. */
export function speechMusicGate(y: YamnetScores): boolean {
  return y.speechMusic >= SPEECH_MUSIC_GATE;
}
