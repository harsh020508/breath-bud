// Passive bioacoustics Web Worker.
//
// Audio arrives on a dedicated MessageChannel directly from the AudioWorklet,
// so no sample ever touches the React main thread. This worker:
//   1. anti-alias resamples to 16 kHz and pushes into a fixed 32,000-sample ring,
//   2. runs the deterministic pre-filters (O2 mask, CPAP hiss, wheeze band,
//      OSA dropout),
//   3. runs MediaPipe YAMNet every ~0.975 s while the sentinel is not calibrating,
//   4. optionally asks HeAR to verify an anomaly (max 1 request / 15 s).
//
// It returns scalars only. Raw audio is never written to disk, Cache Storage,
// IndexedDB, localStorage or a log.
import { HearClient } from './hearClient';
import {
  CpapHissDetector,
  O2ImpulseMasker,
  SnoreDropoutTracker,
  WheezeCorroborator,
} from './prefilter';
import { RING_SAMPLES, VolatileRing } from './ringbuffer';
import { StreamResampler } from './resampler';
import { emptyScores, type BioWorkerIn, type BioWorkerOut, type HearState } from './types';
import { EMPTY_YAMNET, speechMusicGate, YamnetRunner } from './yamnet';

const HOP_SAMPLES = 15_600; // 0.975 s at 16 kHz
const MIN_CLIP = 8_000; // do not score a quarter-second fragment
const GASP_ON = 0.6;
const COUGH_ON = 0.5;
const WHEEZE_ANOMALY = 0.35;

interface WorkerScope {
  postMessage(message: BioWorkerOut, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

const scope = globalThis as unknown as WorkerScope;

class BioWorker {
  private ready = false;
  private state = 'CALIBRATING';
  private cpap = false;
  private ring = new VolatileRing(RING_SAMPLES);
  private resampler = new StreamResampler(48_000);
  private o2 = new O2ImpulseMasker();
  private cpapHiss = new CpapHissDetector();
  private wheeze = new WheezeCorroborator();
  private snore = new SnoreDropoutTracker();
  private yamnet = new YamnetRunner();
  private hear = new HearClient('');
  private hop = 0;
  private audioPort: MessagePort | null = null;
  private hearWheeze: number | null = null;
  private hearAbnormal: number | null = null;
  private hearUntil = 0;
  private hearState: HearState = 'off';
  private hearBusy = false;
  private o2SeenAt = 0;

  init(msg: Extract<BioWorkerIn, { type: 'init' }>, port?: MessagePort): void {
    if (port) this.audioPort = port;
    this.cpap = msg.cpap;
    this.resampler = new StreamResampler(msg.sampleRate || 48_000);
    this.hear = new HearClient(msg.hearEndpoint, { token: msg.hearToken });
    this.hearState = this.hear.enabled ? 'idle' : 'off';
    this.ready = true;
    this.o2.reset();
    this.cpapHiss.reset();
    this.wheeze.reset();
    this.snore.reset();
    this.ring.clear();
    this.hop = 0;

    void this.yamnet.load().then(() => {
      scope.postMessage({
        type: 'status',
        yamnet: this.yamnet.state,
        hear: this.hearState,
        message:
          this.yamnet.state === 'ready'
            ? 'MediaPipe YAMNet ready'
            : `YAMNet unavailable: ${this.yamnet.lastError || 'no runtime'}`,
      });
    });

    if (this.audioPort) {
      this.audioPort.onmessage = (event: MessageEvent) => this.onAudio(event.data);
    }
  }

  setState(state: string): void {
    this.state = state;
    if (state === 'CALIBRATING') this.hop = 0;
  }

  stop(): void {
    this.ready = false;
    this.ring.clear();
    this.audioPort?.close();
    this.audioPort = null;
    this.yamnet.close();
    this.hear.reset();
  }

  private onAudio(data: unknown): void {
    if (!this.ready || !(data instanceof Float32Array) || data.length === 0) return;
    const down = this.resampler.process(data);
    if (down.length === 0) return;
    if (this.o2.process(down) > 0) this.o2SeenAt = Date.now();
    this.ring.push(down);
    this.hop += down.length;
    if (this.hop < HOP_SAMPLES) return;
    const hopCount = this.hop;
    this.hop = 0;
    if (this.state === 'CALIBRATING') return;
    this.analyze(hopCount);
  }

  private analyze(hopCount: number): void {
    if (this.ring.size < MIN_CLIP) return;
    const clip = this.ring.snapshot(RING_SAMPLES);
    if (clip.length === 0) return;
    const sliceLen = Math.min(clip.length, Math.max(1, hopCount));
    const hopSlice = clip.subarray(clip.length - sliceLen);
    const dtS = sliceLen / 16_000;

    // Deterministic pre-filters run even when MediaPipe YAMNet is unavailable or offline.
    const leak = this.cpapHiss.process(hopSlice, dtS);
    const wheezeBand = this.wheeze.process(hopSlice, dtS);
    const yamnetReady = this.yamnet.state === 'ready';
    const y = yamnetReady
      ? this.yamnet.score(clip)
      : { ...EMPTY_YAMNET, wheeze: wheezeBand.ratio, topName: 'offline' };
    const gate = yamnetReady ? speechMusicGate(y) : false;
    const snortOrGasp = yamnetReady && (y.snort >= 0.5 || y.gasp >= 0.5);
    const dropout = yamnetReady
      ? this.snore.update(y.snore, snortOrGasp, dtS)
      : { dropoutS: 0, recoveryGasp: false, inDropout: false };

    // A CPAP blower masks snoring and hisses into the OSA band, so the dropout
    // rule is meaningless in CPAP mode or during a detected mask leak.
    const cpapSuppressed = this.cpap || leak;
    const now = Date.now();
    const scores = emptyScores(now);
    scores.gaspProb = gate ? 0 : y.gasp;
    scores.gaspEvent = yamnetReady && !gate && y.gasp >= GASP_ON;
    scores.snoreProb = yamnetReady ? y.snore : 0;
    scores.wheezeProb = gate ? 0 : (yamnetReady ? y.wheeze : (wheezeBand.sustained ? wheezeBand.ratio : 0));
    scores.coughProb = gate ? 0 : y.cough;
    scores.coughEvent = yamnetReady && !gate && y.cough >= COUGH_ON;
    scores.speechMusicGate = gate;
    scores.snoreDropoutS = cpapSuppressed ? 0 : dropout.dropoutS;
    scores.recoveryGasp = !cpapSuppressed && dropout.recoveryGasp;
    scores.cpapLeak = leak;
    scores.o2Masked = this.o2SeenAt > 0 && now - this.o2SeenAt < 15_000;
    scores.yamnetState = this.yamnet.state;
    scores.topClass = y.topName;

    if (this.hearWheeze !== null && now < this.hearUntil) {
      scores.hearVerifiedWheeze = this.hearWheeze;
      scores.hearAbnormalProb = this.hearAbnormal;
    } else {
      this.hearWheeze = null;
      this.hearAbnormal = null;
    }
    scores.hearState = this.hearState;

    const anomaly =
      !gate &&
      (y.gasp >= 0.5 ||
        y.cough >= 0.5 ||
        (y.wheeze >= WHEEZE_ANOMALY && wheezeBand.sustained) ||
        dropout.recoveryGasp);
    scores.tsMs = now;
    scope.postMessage({ type: 'scores', scores });
    if (anomaly) void this.maybeVerify(clip, now);
  }

  private async maybeVerify(clip: Float32Array, nowMs: number): Promise<void> {
    if (this.hearBusy || !this.hear.canRequest(nowMs)) return;
    this.hearBusy = true;
    try {
      const result = await this.hear.verify(clip, nowMs);
      this.hearState = this.hear.state;
      if (result) {
        this.hearWheeze = result.wheezeProb;
        this.hearAbnormal = result.abnormalRespProb;
        this.hearUntil = Date.now() + 5_000;
      }
      scope.postMessage({
        type: 'status',
        yamnet: this.yamnet.state,
        hear: this.hearState,
        message: result ? `HeAR verified (${result.latencyMs.toFixed(0)} ms)` : this.hear.lastError || 'HeAR skipped',
      });
    } finally {
      this.hearBusy = false;
    }
  }
}

const bio = new BioWorker();

scope.onmessage = (event: MessageEvent) => {
  const msg = event.data as BioWorkerIn;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'init') {
    // The transferred audio port arrives as a second argument on some runtimes
    // and inside `event.ports` on others; Chrome/Edge use event.ports.
    const port = event.ports && event.ports.length > 0 ? event.ports[0] : undefined;
    bio.init(msg, port);
  } else if (msg.type === 'state') {
    bio.setState(msg.state);
  } else if (msg.type === 'stop') {
    bio.stop();
  }
};
