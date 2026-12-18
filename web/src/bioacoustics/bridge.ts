// Main-thread handle for the bioacoustics worker.
//
// The worker never posts audio here. It is handed two MessagePorts: one end of
// a dedicated channel that the AudioWorklet writes raw frames into, and its own
// global scope for scalar results. The app only ever sees `BioacousticScores`.
import type { BreathBudAudio } from '../audio/WorkletBridge';
import type { BioacousticScores, BioWorkerOut, HearState, YamnetState } from './types';

export interface BioacousticsOptions {
  sampleRate: number;
  cpap: boolean;
  hearEndpoint?: string;
  /** Optional X-Hear-Token when the HeAR service has HEAR_SHARED_SECRET set. */
  hearToken?: string;
  onScores(scores: BioacousticScores): void;
  onStatus?(status: { yamnet: YamnetState; hear: HearState; message: string }): void;
}

export class BioacousticsSession {
  private stopped = false;

  private constructor(
    private readonly worker: Worker,
    private readonly channel: MessageChannel,
  ) {}

  static start(audio: BreathBudAudio, opts: BioacousticsOptions): BioacousticsSession {
    const worker = new Worker(new URL('./bioWorker.ts', import.meta.url), { type: 'module' });
    const channel = new MessageChannel();
    const session = new BioacousticsSession(worker, channel);

    worker.onmessage = (event: MessageEvent<BioWorkerOut>) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'scores') opts.onScores(msg.scores);
      else if (msg.type === 'status') opts.onStatus?.({ yamnet: msg.yamnet, hear: msg.hear, message: msg.message });
    };
    worker.onerror = (event) => {
      opts.onStatus?.({
        yamnet: 'unavailable',
        hear: 'off',
        message: `Bioacoustics worker failed: ${event.message || 'unknown error'}`,
      });
    };

    worker.postMessage(
      {
        type: 'init',
        sampleRate: opts.sampleRate,
        cpap: opts.cpap,
        hearEndpoint: opts.hearEndpoint ?? '',
        hearToken: opts.hearToken ?? '',
      },
      [channel.port1],
    );
    audio.attachPassiveTap(channel.port2);
    return session;
  }

  /** Tell the worker which sentinel state it is in (YAMNet pauses on CALIBRATING). */
  setState(state: string): void {
    if (this.stopped) return;
    this.worker.postMessage({ type: 'state', state });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    try {
      this.worker.postMessage({ type: 'stop' });
    } catch {
      // Worker may already be gone.
    }
    this.channel.port1.close();
    this.channel.port2.close();
    this.worker.terminate();
  }
}
