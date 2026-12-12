import { describe, expect, it, vi } from 'vitest';
import { CloudUplink } from '../cloud/uplink';
import type { SocketLike } from '../cloud/realtime';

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
});
