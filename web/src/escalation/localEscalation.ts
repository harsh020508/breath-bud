// Local Tier 1 / Tier 2 / Tier 3 behaviour (PRD 9.2). Every decision comes from
// the live telemetry the WASM engine produced; nothing here simulates a state.

import type { SentinelState } from '../wasm/abi';
import type { EscalationPacket } from '../hooks';

export const CHECK_IN_TEXT = 'Are you okay? Say yes, move, or tap the screen.';

/** A shout raises the raw microphone RMS well above the room baseline. */
export const VOCAL_FLOOR_RMS = 0.0045;
export const VOCAL_FACTOR = 3;
export const VOCAL_HOLD_MS = 300;

export interface EscalationObservable {
  state: SentinelState;
  tier: number;
  micRms: number;
  bpm: number;
  sqi: number;
  apneaS: number;
  bodyPresent: boolean;
}

export interface EscalationDeps {
  speak(text: string): void;
  stopSpeech(): void;
  startSiren(): void;
  stopSiren(): void;
  renderPng(): Promise<Blob | null>;
  onTier3(packet: EscalationPacket): void;
  /** Fired whenever the ladder closes, so the cloud cascade can stop too. */
  onClosed?(reason: string): void;
  /** Optional guards to prevent TTS or siren speaker sound from self-cancelling Tier 1/2. */
  isSelfAudioPlaying?(tsMs: number): boolean;
  log(message: string): void;
}

export class LocalEscalation {
  private active = false;
  private tier = 0;
  private baseline = 0;
  private loudSince = 0;
  private generation = 0;

  constructor(
    private deps: EscalationDeps,
    private onAcknowledge: () => void,
  ) {}

  get activeTier(): number {
    return this.active ? this.tier : 0;
  }

  observe(m: EscalationObservable, tsMs: number): void {
    if (m.state !== 'TIERED_ESCALATION') {
      if (this.active) this.close('sentinel left escalation');
      this.baseline = 0.9 * this.baseline + 0.1 * m.micRms;
      return;
    }

    if (!this.active) {
      this.active = true;
      this.tier = 0;
      this.loudSince = 0;
      this.deps.log('Sentinel escalated. Starting the local ladder.');
    }

    if (m.tier >= 1 && this.tier < 1) {
      this.tier = 1;
      this.deps.speak(CHECK_IN_TEXT);
      this.deps.log('Tier 1: spoken check-in.');
    }
    if (m.tier >= 2 && this.tier < 2) {
      this.tier = 2;
      this.deps.startSiren();
      this.deps.log('Tier 2: room siren.');
    }
    if (m.tier >= 3 && this.tier < 3) {
      this.tier = 3;
      this.deps.log('Tier 3: building the caregiver packet.');
      const generation = ++this.generation;
      const packetBase = {
        tsMs,
        trigger: `No breath for ${Math.round(m.apneaS)} s, ${m.bodyPresent ? 'body in bed, ' : ''}no reply. ${Math.round(m.bpm)} bpm, SQI ${Math.round(m.sqi)}.`,
        tier: 3,
        bpm: m.bpm,
        sqi: m.sqi,
        apneaS: m.apneaS,
      };
      void this.deps
        .renderPng()
        .then((png) => {
          if (generation !== this.generation) return;
          this.deps.onTier3({ ...packetBase, waveformPng: png });
        })
        .catch(() => {
          if (generation !== this.generation) return;
          this.deps.onTier3({ ...packetBase, waveformPng: null });
        });
    }

    // Real vocal-energy auto-cancel: 3x the quiet baseline for 300 ms,
    // suppressed whenever TTS (+ tail) or the Tier 2 siren is emitting sound.
    if (this.deps.isSelfAudioPlaying?.(tsMs)) {
      this.loudSince = 0;
      return;
    }
    const threshold = Math.max(VOCAL_FACTOR * this.baseline, VOCAL_FLOOR_RMS);
    if (m.micRms > threshold) {
      if (this.loudSince === 0) this.loudSince = tsMs;
      else if (tsMs - this.loudSince >= VOCAL_HOLD_MS) {
        this.deps.log('Vocal reply detected. Escalation cancelled.');
        this.acknowledge();
      }
    } else {
      this.loudSince = 0;
    }
  }

  /** Screen tap or spoken reply. */
  acknowledge(): void {
    if (!this.active) return;
    this.onAcknowledge();
    this.close('acknowledged');
  }

  private close(reason: string): void {
    if (!this.active) return;
    this.active = false;
    this.tier = 0;
    this.loudSince = 0;
    this.generation += 1;
    this.deps.stopSiren();
    this.deps.stopSpeech();
    this.deps.log(`Escalation closed: ${reason}.`);
    this.deps.onClosed?.(reason);
  }
}
