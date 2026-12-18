import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudUplink } from '../cloud/uplink';
import { RealtimeChannel, type SocketLike } from '../cloud/realtime';

function fakeSocket(): SocketLike {
  return {
    readyState: 1,
    send: () => undefined,
    close: () => undefined,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
}

const options = {
  pairCode: 'AbCdEfGhIjKlMnOpQrStUv',
  sessionId: '11111111-2222-3333-4444-555555555555',
  profile: { age: 0 as const, cpap: false, hearingAid: false, whiteNoise: false, demo: true, label: 'test' },
};

describe('CloudUplink alert lifecycle', () => {
  it('ignores a late setActiveAlert after stop instead of resurrecting the row', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    const uplink = new CloudUplink({ fetchImpl: fetchMock, socketFactory: () => fakeSocket() });
    await uplink.start(options);
    uplink.stop();
    // Let stop()'s OFFLINE patch settle before we watch for new calls.
    await new Promise((resolve) => setTimeout(resolve, 10));
    fetchMock.mockClear();

    uplink.setActiveAlert('22222222-3333-4444-5555-666666666666');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ignores a late setActiveAlert after finish', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    const uplink = new CloudUplink({ fetchImpl: fetchMock, socketFactory: () => fakeSocket() });
    await uplink.start(options);
    await uplink.finish(
      {
        startedAt: Date.now() - 60_000,
        endedAt: Date.now(),
        minutes: 1,
        samples: 60,
        bpmMin: 10,
        bpmAvg: 12,
        bpmMax: 16,
        apneaCount: 0,
        osaCount: 0,
        coughCount: 0,
        wheezeCount: 0,
        bedExits: 0,
        avgSqi: 80,
      },
      'SHARETOKEN0123456789abcdefghijkl',
    );
    fetchMock.mockClear();

    uplink.setActiveAlert('22222222-3333-4444-5555-666666666666');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('drops a start that resolves after stop and never opens a late channel', async () => {
    const holder: { release?: () => void } = {};
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          holder.release = () => resolve(new Response(null, { status: 204 }));
        }),
    );
    const socketFactory = vi.fn(() => fakeSocket());
    const uplink = new CloudUplink({ fetchImpl: fetchMock, socketFactory });
    const starting = uplink.start(options);
    uplink.stop();
    holder.release?.();
    await starting;
    expect(socketFactory).not.toHaveBeenCalled();
  });
});

afterEach(() => {
  vi.useRealTimers();
});

function controllableSocket(): SocketLike & { closeCalls: number } {
  return {
    readyState: 1,
    closeCalls: 0,
    send: () => undefined,
    close() {
      this.closeCalls += 1;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
}

describe('RealtimeChannel reconnect', () => {
  it('marks live only when the join ref replies ok (not a heartbeat reply)', () => {
    vi.useFakeTimers();
    const sock = controllableSocket();
    const states: string[] = [];
    const ch = new RealtimeChannel({ pairCode: options.pairCode, onTelemetry: () => undefined, onConnection: (s) => states.push(s), socketFactory: () => sock });
    ch.connect();
    sock.onopen?.();
    // A heartbeat reply (different ref) must not mark the channel live.
    sock.onmessage?.({ data: JSON.stringify({ topic: 'phoenix', event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: '999' }) });
    expect(ch.isLive).toBe(false);
    expect(states).not.toContain('live');
    // The join reply (ref 1 from the first send) marks it live.
    sock.onmessage?.({ data: JSON.stringify({ topic: 'realtime:breathbud:' + options.pairCode, event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: '1' }) });
    expect(ch.isLive).toBe(true);
    expect(states).toContain('live');
    ch.close();
    vi.useRealTimers();
  });

  it('retries when the socket factory fails and reconnects past five attempts', () => {
    vi.useFakeTimers();
    let calls = 0;
    const ch = new RealtimeChannel({
      pairCode: options.pairCode,
      onTelemetry: () => undefined,
      socketFactory: () => {
        calls += 1;
        return null;
      },
    });
    ch.connect();
    expect(calls).toBe(1);
    vi.advanceTimersByTime(35_000);
    expect(calls).toBeGreaterThan(2);
    // It keeps retrying beyond the old 5-attempt cap.
    for (let i = 0; i < 10; i++) vi.advanceTimersByTime(31_000);
    expect(calls).toBeGreaterThan(6);
    ch.close();
    vi.useRealTimers();
  });

  it('reconnects after an error event', () => {
    vi.useFakeTimers();
    let calls = 0;
    let last: SocketLike | null = null;
    const ch = new RealtimeChannel({
      pairCode: options.pairCode,
      onTelemetry: () => undefined,
      socketFactory: () => {
        calls += 1;
        last = controllableSocket();
        return last;
      },
    });
    ch.connect();
    expect(calls).toBe(1);
    last!.onerror?.();
    vi.advanceTimersByTime(2_000);
    expect(calls).toBe(2);
    ch.close();
    vi.useRealTimers();
  });
});
