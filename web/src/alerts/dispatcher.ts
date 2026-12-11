// Tier 3 cascade (PRD 9.2): Caregiver 1 gets the packet immediately, Caregiver 2
// gets it after 30 s (10 s in demo mode) if nobody acknowledged. A bedside tap,
// a spoken reply or a Supabase acknowledgement all cancel the second send.
//
// The class owns no audio and no rendering; it only decides who is told and when.
// Everything is injectable so the cascade can be tested with fake timers.

import type { EscalationPacket } from '../hooks';
import type { CaregiverConfig } from '../cloud/settings';
import { CLOUD_CONFIG } from '../cloud/config';
import {
  buildEscalatePayload,
  caregiverChannels,
  hasChannel,
  plainAlertText,
  postDirectNtfy,
  postEscalate,
  type RelayResult,
  type WirePayload,
} from './channels';

export const CASCADE_MS = 30_000;
export const CASCADE_DEMO_MS = 10_000;
export const ACK_POLL_MS = 3_000;

export interface CascadeContext {
  packet: EscalationPacket;
  pairCode: string;
  caregivers: CaregiverConfig[];
  addressText: string;
  patientPhone: string;
  demo: boolean;
  gps?: { lat: number; lng: number };
}

export interface CascadeDeps {
  deliver?: (index: number, payload: WirePayload) => Promise<RelayResult | boolean>;
  onLog?: (message: string) => void;
  onCascade?: (index: number) => void;
  onDelivered?: (index: number, ok: boolean) => void;
  now?: () => number;
  setTimeoutImpl?: (fn: () => void, ms: number) => unknown;
  clearTimeoutImpl?: (id: unknown) => void;
  setIntervalImpl?: (fn: () => void, ms: number) => unknown;
  clearIntervalImpl?: (id: unknown) => void;
  /** Returns true when another device (the watch view) acknowledged. */
  pollRemoteAck?: () => Promise<boolean>;
  cascadeMs?: number;
}

export type AckSource = 'bedside' | 'caregiver' | 'vocal' | 'remote' | 'disposed';

export class EscalationCascade {
  private context: CascadeContext | null = null;
  private timer: unknown = null;
  private pollTimer: unknown = null;
  private generation = 0;
  private cascadeDelivered = false;
  private stopped = false;

  constructor(private deps: CascadeDeps = {}) {}

  get active(): boolean {
    return this.context !== null && !this.stopped;
  }

  get cascaded(): boolean {
    return this.cascadeDelivered;
  }

  get caregiverCount(): number {
    return this.context?.caregivers.length ?? 0;
  }

  /** Start (or restart) the ladder for one escalation. */
  arm(context: CascadeContext): void {
    this.cancelTimers();
    this.context = context;
    this.stopped = false;
    this.cascadeDelivered = false;
    const generation = ++this.generation;
    this.log(`Tier 3: contacting ${context.caregivers[0]?.label ?? 'Caregiver 1'}.`);
    void this.send(0, generation);

    const delay = this.cascadeDelay(context.demo);
    this.timer = this.setTimeout(() => {
      if (generation !== this.generation || this.stopped) return;
      void this.cascade(generation);
    }, delay);

    if (this.deps.pollRemoteAck) {
      this.pollTimer = this.setInterval(() => {
        if (generation !== this.generation || this.stopped) return;
        void this.checkRemoteAck(generation);
      }, ACK_POLL_MS);
    }
  }

  private cascadeDelay(demo: boolean): number {
    if (typeof this.deps.cascadeMs === 'number') return this.deps.cascadeMs;
    return demo ? CASCADE_DEMO_MS : CASCADE_MS;
  }

  private async cascade(generation: number): Promise<void> {
    const context = this.context;
    if (!context || this.stopped || generation !== this.generation) return;
    const second = context.caregivers[1];
    if (!second) return;
    this.cascadeDelivered = true;
    this.log(`No acknowledgement after ${Math.round(this.cascadeDelay(context.demo) / 1000)} s. Contacting ${second.label}.`);
    this.deps.onCascade?.(1);
    await this.send(1, generation);
  }

  private async send(index: number, generation: number): Promise<void> {
    const context = this.context;
    if (!context || this.stopped || generation !== this.generation) return;
    const caregiver = context.caregivers[index];
    if (!caregiver) return;

    const channels = caregiverChannels(caregiver, CLOUD_CONFIG.ntfyServer);
    if (!hasChannel(channels) && !CLOUD_CONFIG.workerUrl) {
      this.log(`${caregiver.label}: no alert channel configured.`);
      this.deps.onDelivered?.(index, false);
      return;
    }

    const payload = await buildEscalatePayload(context.packet, {
      pairCode: context.pairCode,
      addressText: context.addressText,
      patientPhone: context.patientPhone,
      gps: context.gps,
      channels,
      demo: context.demo,
    });
    if (generation !== this.generation || this.stopped) return;

    const ok = await this.deliver(index, payload);
    this.log(`${caregiver.label}: ${ok ? 'alert sent' : 'alert not delivered'}.`);
    this.deps.onDelivered?.(index, ok);
  }

  private async deliver(index: number, payload: WirePayload): Promise<boolean> {
    if (this.deps.deliver) {
      const result = await this.deps.deliver(index, payload);
      return typeof result === 'boolean' ? result : result.ok;
    }
    if (CLOUD_CONFIG.workerUrl) {
      const result = await postEscalate(CLOUD_CONFIG.workerUrl, payload);
      return result.ok;
    }
    // No worker: direct ntfy for this caregiver, if a topic exists.
    const caregiver = this.context?.caregivers[index];
    const topic = caregiver?.ntfyTopic.trim();
    if (!caregiver || !topic) return false;
    const { title, message } = plainAlertText(payload);
    return postDirectNtfy(CLOUD_CONFIG.ntfyServer, topic, title, message);
  }

  /** Bedside tap, spoken reply, or a remote acknowledgement. Idempotent. */
  acknowledge(source: AckSource = 'caregiver'): void {
    if (!this.context) return;
    this.log(`Alert acknowledged (${source}). Friend #2 is not contacted.`);
    this.stop();
  }

  /** Polled while armed. Returns true when a remote device cleared the alert. */
  async checkRemoteAck(generation = this.generation): Promise<boolean> {
    if (!this.deps.pollRemoteAck || generation !== this.generation || this.stopped) return false;
    let acked = false;
    try {
      acked = await this.deps.pollRemoteAck();
    } catch {
      return false;
    }
    if (acked && generation === this.generation && !this.stopped) {
      this.acknowledge('remote');
      return true;
    }
    return false;
  }

  dispose(): void {
    this.stopped = true;
    this.context = null;
    this.generation += 1;
    this.cancelTimers();
  }

  private stop(): void {
    this.stopped = true;
    this.context = null;
    this.generation += 1;
    this.cancelTimers();
  }

  private cancelTimers(): void {
    if (this.timer !== null) this.clearTimeout(this.timer);
    this.timer = null;
    if (this.pollTimer !== null) this.clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private setTimeout(fn: () => void, ms: number): unknown {
    return this.deps.setTimeoutImpl ? this.deps.setTimeoutImpl(fn, ms) : setTimeout(fn, ms);
  }

  private clearTimeout(id: unknown): void {
    if (this.deps.clearTimeoutImpl) this.deps.clearTimeoutImpl(id);
    else clearTimeout(id as ReturnType<typeof setTimeout>);
  }

  private setInterval(fn: () => void, ms: number): unknown {
    return this.deps.setIntervalImpl ? this.deps.setIntervalImpl(fn, ms) : setInterval(fn, ms);
  }

  private clearInterval(id: unknown): void {
    if (this.deps.clearIntervalImpl) this.deps.clearIntervalImpl(id);
    else clearInterval(id as ReturnType<typeof setInterval>);
  }

  private log(message: string): void {
    this.deps.onLog?.(message);
  }
}
