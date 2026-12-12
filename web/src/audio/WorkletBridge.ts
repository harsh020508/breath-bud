import { ABI_VERSION, FRAME_N, decodeTelemetry, type Telemetry } from '../wasm/abi';
import type { BioacousticScores } from '../bioacoustics/types';

/** Raw microphone constraints from PRD 8: never let the OS clean the sonar echo. */
export const RAW_MIC_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  sampleRate: { ideal: 48000 },
  channelCount: { ideal: 1 },
};

export const WORKLET_URL = '/worklet/breathbud-worklet.js';
export const WASM_URL = '/wasm/breathbud_wasm.wasm';

export interface WorkletFrame {
  telemetry: Telemetry;
  /** 512 CIR bins of |D| in dB, 35-150 cm is the visible part. */
  waterfall: Float32Array;
  /** Last 256 samples (5.5 s) of band-passed displacement, mm. */
  waveform: Float32Array;
  frameMs: number;
  micRms: number;
  frames: number;
  tsMs: number;
}

export interface StartOptions {
  mode: 'lucky_chirp' | 'white_noise';
  age: 0 | 1 | 2;
  fLow: number;
  fHigh: number;
  apneaSec: number;
  cpap: boolean;
}

export type AudioStatusKind = 'loading' | 'ready' | 'running' | 'suspended' | 'closed' | 'error';
export interface AudioStatus {
  kind: AudioStatusKind;
  message: string;
}

type FrameHandler = (f: WorkletFrame) => void;
type StatusHandler = (s: AudioStatus) => void;

/** Minimal Screen Wake Lock handle, so the build does not depend on a DOM lib version. */
interface WakeSentinel {
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
}

/** Thrown when the microphone, the worklet or the WASM binary is not usable. */
export class AudioSetupError extends Error {}

/**
 * Reject a WASM binary whose ABI does not match the compiled decoder.
 *
 * A stale `public/wasm/breathbud_wasm.wasm` decodes every telemetry field at the
 * wrong offset, so the UI sits on zeros instead of reporting a setup failure.
 * Pure so it can be unit tested without an AudioContext.
 */
export function assertWasmAbi(abiVersion: number, frameN?: number): void {
  if (abiVersion !== ABI_VERSION) {
    throw new AudioSetupError(
      `DSP binary is ABI ${abiVersion}, this build expects ${ABI_VERSION}. Re-run npm run build.`,
    );
  }
  if (frameN !== undefined && frameN !== FRAME_N) {
    throw new AudioSetupError(`DSP binary frames at ${frameN}, this build expects ${FRAME_N}.`);
  }
}

export interface AudioContextCtorSource {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
}

/** Resolve the prefixed constructor without touching the microphone first. */
export function resolveAudioContextCtor(
  win: AudioContextCtorSource = window as unknown as AudioContextCtorSource,
): typeof AudioContext | undefined {
  return win.AudioContext ?? win.webkitAudioContext;
}

/** A context that is still suspended renders no audio: fail loudly, not silently. */
export function assertContextRunning(state: AudioContextState): void {
  if (state !== 'running') {
    throw new AudioSetupError('Audio is suspended. Tap the page to resume, then try again.');
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new AudioSetupError(message)), ms);
    p.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        window.clearTimeout(timer);
        reject(err instanceof Error ? err : new AudioSetupError(String(err)));
      },
    );
  });
}

/**
 * Owns the microphone, the AudioContext and the WASM worklet for one session.
 *
 * The WASM bytes travel as an ArrayBuffer from the main thread into the
 * AudioWorklet, where `WebAssembly.instantiate` runs. Nothing is fetched inside
 * the worklet: `fetch` does not exist there.
 */
export class BreathBudAudio {
  readonly ctx: AudioContext;
  readonly stream: MediaStream;

  private node: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserSource: MediaStreamAudioSourceNode | null = null;
  private frameHandlers: FrameHandler[] = [];
  private statusHandlers: StatusHandler[] = [];
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number }>();
  private wakeLock: WakeSentinel | null = null;
  private closed = false;
  private started = false;
  private abiVersion = 0;

  private constructor(ctx: AudioContext, stream: MediaStream) {
    this.ctx = ctx;
    this.stream = stream;
    this.ctx.onstatechange = () => {
      if (this.closed) return;
      if (this.ctx.state === 'suspended') {
        this.emitStatus({ kind: 'suspended', message: 'Audio was interrupted. Tap to resume.' });
      } else if (this.ctx.state === 'running' && this.started) {
        this.emitStatus({ kind: 'running', message: 'Running' });
      }
    };
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  get sampleRate(): number {
    return this.ctx.sampleRate;
  }

  get wasmAbiVersion(): number {
    return this.abiVersion;
  }

  static async create(): Promise<BreathBudAudio> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new AudioSetupError('This browser has no microphone API. Use Chrome, Edge or Safari.');
    }
    // Check Web Audio before prompting for the microphone. The old order asked
    // for permission, then failed, and never stopped the granted tracks.
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) throw new AudioSetupError('This browser has no Web Audio API.');

    let stream: MediaStream;
    try {
      // A permission bubble that nobody answers must not leave the wizard spinning.
      stream = await withTimeout(
        navigator.mediaDevices.getUserMedia({ audio: RAW_MIC_CONSTRAINTS, video: false }),
        12000,
        'The microphone did not answer. Allow microphone access for this site, then start again.',
      );
    } catch (err) {
      throw new AudioSetupError(
        err instanceof AudioSetupError ? err.message : `Microphone permission was refused (${String(err)}).`,
      );
    }

    let ctx: AudioContext;
    try {
      ctx = new Ctor({ sampleRate: 48000, latencyHint: 'interactive' });
    } catch {
      try {
        // Some Android builds reject an explicit rate. The engine reads the real one.
        ctx = new Ctor();
      } catch (err) {
        stream.getTracks().forEach((t) => t.stop());
        throw new AudioSetupError(`Web Audio could not start (${String(err)}).`);
      }
    }

    try {
      await ctx.audioWorklet.addModule(WORKLET_URL);
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      await ctx.close().catch(() => undefined);
      throw new AudioSetupError(`AudioWorklet did not load (${String(err)}).`);
    }
    const audio = new BreathBudAudio(ctx, stream);
    // Browsers that create the context before a gesture keep it suspended. Resume
    // here so the listen-before-talk analyser has live data; playTone/start retry.
    await ctx.resume().catch(() => undefined);
    return audio;
  }

  onFrame(handler: FrameHandler): () => void {
    this.frameHandlers.push(handler);
    return () => {
      this.frameHandlers = this.frameHandlers.filter((h) => h !== handler);
    };
  }

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.push(handler);
    handler({ kind: 'loading', message: 'Opening the microphone' });
    return () => {
      this.statusHandlers = this.statusHandlers.filter((h) => h !== handler);
    };
  }

  /** Fetch the DSP binary and hand it to the worklet. */
  async loadWasm(): Promise<void> {
    if (this.node) return;
    if (this.closed) throw new AudioSetupError('Session is closed.');

    try {
      this.node = new AudioWorkletNode(this.ctx, 'breathbud-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      this.node.port.onmessage = (event: MessageEvent) => this.handleWorkletMessage(event.data);

      this.source = this.ctx.createMediaStreamSource(this.stream);
      this.source.connect(this.node);
      this.node.connect(this.ctx.destination);

      let res: Response;
      try {
        res = await fetch(WASM_URL);
      } catch (err) {
        throw new AudioSetupError(`Could not download the DSP binary (${String(err)}).`);
      }
      if (!res.ok) throw new AudioSetupError(`DSP binary returned HTTP ${res.status}.`);
      const bytes = await res.arrayBuffer();
      if (bytes.byteLength < 1024) throw new AudioSetupError('DSP binary is empty.');

      const ready = this.waitFor<{ abiVersion: number; frameN?: number }>('wasm-ready', 10000);
      this.node.port.postMessage({ type: 'wasm', bytes }, [bytes]);
      const info = await ready;
      // A stale .wasm decodes every telemetry field at the wrong offset, so the UI
      // would sit on zeros instead of failing. Refuse a binary that does not match
      // the compiled layout rather than silently reading garbage.
      assertWasmAbi(info.abiVersion, info.frameN);
      this.abiVersion = info.abiVersion;
      this.emitStatus({ kind: 'ready', message: `DSP ready (ABI ${info.abiVersion})` });
    } catch (err) {
      // Tear the half-built graph down so a retry after a 404/ABI mismatch can
      // actually run: `if (this.node) return` used to report success forever.
      this.teardownGraph();
      if (err instanceof AudioSetupError) throw err;
      throw new AudioSetupError(`DSP setup failed (${String(err)}).`);
    }
  }

  /** Start the sonar engine with the calibration result. */
  async start(opts: StartOptions): Promise<void> {
    if (!this.node) throw new AudioSetupError('loadWasm() must run before start().');
    await this.ctx.resume().catch(() => undefined);
    assertContextRunning(this.ctx.state);
    const started = this.waitFor<{ sampleRate: number }>('started', 5000);
    this.node.port.postMessage({
      type: 'start',
      sampleRate: this.ctx.sampleRate,
      mode: opts.mode,
      age: opts.age,
      fLow: opts.fLow,
      fHigh: opts.fHigh,
      apneaSec: opts.apneaSec,
      cpap: opts.cpap,
    });
    await started;
    this.started = true;
    await this.requestWakeLock();
    this.emitStatus({ kind: 'running', message: 'Running' });
  }

  /** Cancel a live escalation: the same path as a screen tap. */
  ack(): void {
    this.node?.port.postMessage({ type: 'ack' });
  }

  /**
   * Hand the worklet one end of a dedicated MessageChannel that leads to the
   * bioacoustics worker. From then on raw frames go worklet -> worker and never
   * through this thread.
   */
  attachPassiveTap(port: MessagePort): void {
    if (!this.node) throw new AudioSetupError('loadWasm() must run before attachPassiveTap().');
    this.node.port.postMessage({ type: 'tap', port }, [port]);
  }

  /** Forward one hop of scalar scores to the engine. Never sends audio. */
  setPassiveAudio(s: BioacousticScores): void {
    this.node?.port.postMessage({
      type: 'passive',
      g: s.gaspProb,
      ge: s.gaspEvent ? 1 : 0,
      s: s.snoreProb,
      w: s.wheezeProb,
      c: s.coughProb,
      ce: s.coughEvent ? 1 : 0,
      gate: s.speechMusicGate ? 1 : 0,
      drop: s.snoreDropoutS,
      rec: s.recoveryGasp ? 1 : 0,
      leak: s.cpapLeak ? 1 : 0,
      hw: s.hearVerifiedWheeze ?? 0,
      hh: s.hearVerifiedWheeze !== null ? 1 : 0,
    });
  }

  async resume(): Promise<void> {
    await this.ctx.resume().catch(() => undefined);
    await this.requestWakeLock();
  }

  /** Analyser on the raw microphone, for the pre-flight sweep. */
  micAnalyser(): AnalyserNode {
    if (this.analyser) return this.analyser;
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0;
    this.analyserSource = this.ctx.createMediaStreamSource(this.stream);
    this.analyserSource.connect(analyser);
    this.analyser = analyser;
    return analyser;
  }

  readSpectrum(): Float32Array {
    const analyser = this.micAnalyser();
    const buf = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(buf);
    return buf;
  }

  /** Play a short gated tone through the speaker at `freqHz`. */
  async playTone(freqHz: number, ms = 120, level = 0.5, onToneActive?: () => void): Promise<void> {
    // A suspended context renders nothing: the sweep would measure the room floor
    // at every step, score 0 dB SNR, and silently drop to 6-16 kHz white noise.
    if (this.ctx.state !== 'running') {
      await this.ctx.resume().catch(() => undefined);
    }
    assertContextRunning(this.ctx.state);
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const t = this.ctx.currentTime;
    const ramp = 0.01;
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freqHz, t);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(level, t + ramp);
    gain.gain.setValueAtTime(level, t + ms / 1000 - ramp);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
    osc.connect(gain).connect(this.ctx.destination);
    osc.start(t);
    osc.stop(t + ms / 1000 + ramp);
    const sampleDelay = Math.max(25, Math.floor(ms * 0.65));
    await sleep(sampleDelay);
    onToneActive?.();
    await sleep(Math.max(40, ms + 60 - sampleDelay));
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.started = false;
    document.removeEventListener('visibilitychange', this.onVisibility);
    // Unblock any start()/loadWasm() waiter instead of leaving it to time out.
    this.rejectAll(new AudioSetupError('Session was closed before the worklet answered.'));
    try {
      this.node?.port.postMessage({ type: 'stop' });
    } catch {
      // The port may already be closed; still release the graph below.
    }
    this.node?.disconnect();
    this.source?.disconnect();
    this.analyserSource?.disconnect();
    this.node = null;
    this.source = null;
    this.analyser = null;
    this.analyserSource = null;
    this.stream.getTracks().forEach((t) => t.stop());
    await this.releaseWakeLock();
    await this.ctx.close().catch(() => undefined);
    this.emitStatus({ kind: 'closed', message: 'Session closed' });
  }

  // -- internals ------------------------------------------------------------

  private teardownGraph(): void {
    try {
      this.node?.port.postMessage({ type: 'stop' });
    } catch {
      // Port already detached.
    }
    this.node?.disconnect();
    this.source?.disconnect();
    this.node = null;
    this.source = null;
  }

  private onVisibility = (): void => {
    if (document.visibilityState === 'visible' && !this.closed) {
      void this.requestWakeLock();
      if (this.started && this.ctx.state !== 'running') void this.ctx.resume().catch(() => undefined);
    }
  };

  private async requestWakeLock(): Promise<void> {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeSentinel> };
    };
    if (!nav.wakeLock || this.wakeLock) return;
    try {
      this.wakeLock = await nav.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
      });
    } catch {
      // Not fatal: the screen may dim, but the audio graph keeps running.
    }
  }

  private async releaseWakeLock(): Promise<void> {
    if (this.wakeLock) {
      await this.wakeLock.release().catch(() => undefined);
      this.wakeLock = null;
    }
  }

  private handleWorkletMessage(data: unknown): void {
    if (!data || typeof data !== 'object') return;
    const msg = data as {
      type?: string;
      t?: Float32Array;
      w?: Float32Array;
      wave?: Float32Array;
      frameMs?: number;
      micRms?: number;
      frames?: number;
      message?: string;
      abiVersion?: number;
      frameN?: number;
      sampleRate?: number;
    };
    switch (msg.type) {
      case 'wasm-ready':
        this.resolve('wasm-ready', {
          abiVersion: msg.abiVersion ?? 0,
          frameN: msg.frameN,
          sampleRate: msg.sampleRate,
        });
        break;
      case 'started':
        this.resolve('started', { sampleRate: msg.sampleRate ?? this.ctx.sampleRate });
        break;
      case 'error':
        this.rejectAll(new AudioSetupError(msg.message ?? 'AudioWorklet error'));
        this.emitStatus({ kind: 'error', message: msg.message ?? 'AudioWorklet error' });
        break;
      case 'frame': {
        if (!msg.t || !msg.w || !msg.wave) return;
        const frame: WorkletFrame = {
          telemetry: decodeTelemetry(msg.t),
          waterfall: msg.w.slice(),
          waveform: msg.wave.slice(),
          frameMs: msg.frameMs ?? 0,
          micRms: msg.micRms ?? 0,
          frames: msg.frames ?? 0,
          tsMs: Date.now(),
        };
        for (const h of this.frameHandlers) h(frame);
        break;
      }
      default:
        break;
    }
  }

  private waitFor<T>(type: string, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // A retried loadWasm/start must not orphan the previous waiter's timer and
      // resolve the wrong promise when the first answer finally arrives.
      const previous = this.pending.get(type);
      if (previous) {
        window.clearTimeout(previous.timer);
        this.pending.delete(type);
        previous.reject(new AudioSetupError(`Superseded while waiting for the worklet: ${type}`));
      }
      const timer = window.setTimeout(() => {
        this.pending.delete(type);
        reject(new AudioSetupError(`Timed out waiting for the worklet: ${type}`));
      }, timeoutMs);
      this.pending.set(type, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
    });
  }

  private resolve(type: string, value: unknown): void {
    const entry = this.pending.get(type);
    if (!entry) return;
    window.clearTimeout(entry.timer);
    this.pending.delete(type);
    entry.resolve(value);
  }

  private rejectAll(err: Error): void {
    for (const [, entry] of this.pending) {
      window.clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  private emitStatus(status: AudioStatus): void {
    for (const h of this.statusHandlers) h(status);
  }
}
