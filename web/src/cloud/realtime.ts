// Minimal Phoenix-protocol client for one Supabase Realtime broadcast topic.
// The message in flight is scalar only: six-state label, bpm, sqi, apnea timer
// and the two values the watch view draws. No audio and no image.
//
// Protocol (supabase-js v2, vsn=1.0.0):
//   join      -> {"topic":"realtime:<name>","event":"phx_join","payload":{},"ref":"1"}
//   broadcast -> {"topic":"realtime:<name>","event":"broadcast",
//                 "payload":{"type":"broadcast","event":"telemetry","payload":{...}},
//                 "ref":"2"}
//   heartbeat -> {"topic":"phoenix","event":"heartbeat","payload":{},"ref":"3"}

import type { Telemetry1Hz } from '../hooks';
import { realtimeUrl, CLOUD_CONFIG } from './config';

export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export type SocketFactory = (url: string) => SocketLike | null;

export interface ChannelOptions {
  pairCode: string;
  onTelemetry: (telemetry: Telemetry1Hz) => void;
  onConnection?: (state: 'connecting' | 'live' | 'closed') => void;
  socketFactory?: SocketFactory;
  heartbeatMs?: number;
  now?: () => number;
}

export const BROADCAST_EVENT = 'telemetry';

function topicFor(pairCode: string): string {
  return `realtime:breathbud:${pairCode}`;
}

/** Pure so the watch view and the tests agree on the exact wire shape. */
export function parseBroadcastMessage(raw: unknown): Telemetry1Hz | null {
  if (typeof raw !== 'string') return null;
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const payload = message.payload as Record<string, unknown> | undefined;
  if (!payload || payload.type !== 'broadcast') return null;
  if (payload.event !== BROADCAST_EVENT) return null;
  const body = payload.payload as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object') return null;
  const num = (key: string) => (typeof body[key] === 'number' && Number.isFinite(body[key]) ? (body[key] as number) : 0);
  const state = typeof body.state === 'string' ? body.state : 'MONITORING';
  // Older producers and older rows do not carry the passive-audio flags, so
  // they are only surfaced when the wire actually has them.
  const passive: Partial<Telemetry1Hz> = {};
  if (typeof body.coughEvent === 'boolean') passive.coughEvent = body.coughEvent;
  if (typeof body.wheezeProb === 'number' && Number.isFinite(body.wheezeProb)) passive.wheezeProb = body.wheezeProb;
  if (typeof body.gaspEvent === 'boolean') passive.gaspEvent = body.gaspEvent;
  return {
    tsMs: num('tsMs') || num('ts_ms') || Date.now(),
    state: state as Telemetry1Hz['state'],
    fault: typeof body.fault === 'string' ? body.fault : 'NONE',
    bpm: num('bpm'),
    sqi: num('sqi'),
    apneaS: num('apneaS') || num('apnea_s'),
    lockedRangeCm: num('lockedRangeCm') || num('locked_range_cm'),
    bodyPresent: body.bodyPresent === true || body.body_present === true,
    displacementMm: num('displacementMm') || num('displacement_mm'),
    paradoxCorr: num('paradoxCorr') || num('paradox_corr'),
    hilbert: num('hilbert'),
    ...passive,
  };
}

export function encodeTelemetry(pairCode: string, telemetry: Telemetry1Hz, ref: string): string {
  return JSON.stringify({
    topic: topicFor(pairCode),
    event: 'broadcast',
    payload: { type: 'broadcast', event: BROADCAST_EVENT, payload: telemetry },
    ref,
  });
}

export class RealtimeChannel {
  private socket: SocketLike | null = null;
  private ref = 0;
  private joinRef = '';
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private joined = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;

  constructor(private options: ChannelOptions) {}

  connect(): void {
    if (this.closed || this.socket) return;
    const factory = this.options.socketFactory ?? defaultSocketFactory;
    this.options.onConnection?.('connecting');
    let socket: SocketLike | null = null;
    try {
      socket = factory(realtimeUrl(CLOUD_CONFIG.supabaseUrl, CLOUD_CONFIG.supabaseAnonKey));
    } catch {
      socket = null;
    }
    if (!socket) {
      // The factory failed (offline, blocked, missing WebSocket): retry with
      // backoff instead of giving up forever on the first attempt.
      this.options.onConnection?.('closed');
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.join();
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      const telemetry = parseBroadcastMessage(event.data);
      if (telemetry) this.options.onTelemetry(telemetry);
      if (event.data.includes('phx_reply')) this.noteReply(event.data);
      if (event.data === '{}' || event.data.includes('phx_close')) {
        // Server closed the socket: reconnect.
        this.scheduleReconnect();
      }
    };
    socket.onclose = () => this.scheduleReconnect();
    socket.onerror = () => this.scheduleReconnect();
  }

  private join(): void {
    if (!this.socket) return;
    const ref = String(++this.ref);
    this.joinRef = ref;
    this.socket.send(
      JSON.stringify({
        topic: topicFor(this.options.pairCode),
        event: 'phx_join',
        payload: { config: { broadcast: { self: false }, presence: { key: '' } } },
        ref,
      }),
    );
    const every = this.options.heartbeatMs ?? 25_000;
    this.heartbeat ??= setInterval(() => {
      if (!this.socket) return;
      this.socket.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++this.ref) }));
    }, every);
  }

  private noteReply(raw: string): void {
    if (this.joined) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    // Only the reply to our own join request counts; heartbeat replies and
    // broadcast acks also carry "status":"ok" on the wire.
    if (typeof parsed.ref !== 'string' || parsed.ref !== this.joinRef) return;
    const payload = parsed.payload as Record<string, unknown> | undefined;
    const status = typeof payload?.status === 'string' ? payload.status : '';
    if (status === 'ok') {
      this.joined = true;
      this.attempts = 0;
      this.options.onConnection?.('live');
    } else if (status === 'error') {
      this.scheduleReconnect();
    }
  }

  private markClosed(): void {
    this.joined = false;
    this.options.onConnection?.('closed');
  }

  private scheduleReconnect(): void {
    if (this.closed || this.retryTimer) return;
    this.markClosed();
    const old = this.socket;
    this.socket = null;
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    if (old) {
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try {
        old.close();
      } catch {
        // Already gone.
      }
    }
    // Bounded backoff 1..30 s, retried for the whole night (never give up).
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.attempts, 5));
    this.attempts += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  /** Best effort: a closed socket silently drops, the local alarm is unaffected. */
  broadcast(telemetry: Telemetry1Hz): boolean {
    if (!this.socket || !this.joined) return false;
    try {
      this.socket.send(encodeTelemetry(this.options.pairCode, telemetry, String(++this.ref)));
      return true;
    } catch {
      return false;
    }
  }

  get isLive(): boolean {
    return this.joined && !!this.socket;
  }

  close(): void {
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    try {
      this.socket?.close();
    } catch {
      // Already gone.
    }
    this.socket = null;
    this.joined = false;
  }
}

function defaultSocketFactory(url: string): SocketLike | null {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket;
  if (!Ctor) return null;
  return new Ctor(url);
}
