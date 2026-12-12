import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AudioSetupError,
  BreathBudAudio,
  assertContextRunning,
  resolveAudioContextCtor,
} from '../audio/WorkletBridge';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('audio setup guards', () => {
  it('resolves the unprefixed and webkit constructors', () => {
    const fake = class {} as unknown as typeof AudioContext;
    expect(resolveAudioContextCtor({ AudioContext: fake })).toBe(fake);
    expect(resolveAudioContextCtor({ AudioContext: undefined, webkitAudioContext: fake })).toBe(fake);
    expect(resolveAudioContextCtor({ AudioContext: undefined })).toBeUndefined();
  });

  it('treats a suspended context as a setup failure, not a silent no-op', () => {
    expect(() => assertContextRunning('running')).not.toThrow();
    expect(() => assertContextRunning('suspended')).toThrow(AudioSetupError);
    expect(() => assertContextRunning('closed')).toThrow(AudioSetupError);
  });

  it('checks Web Audio before asking for the microphone', async () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    vi.stubGlobal('window', {});

    await expect(BreathBudAudio.create()).rejects.toThrow(/Web Audio API/);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('tears down a half-built graph so a retry does not report false success', async () => {
    const node = {
      port: { onmessage: null as unknown, postMessage: vi.fn() },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    class FakeNode {
      port = node.port;
      connect = node.connect;
      disconnect = node.disconnect;
    }
    const source = { connect: vi.fn(), disconnect: vi.fn() };
    const ctx = {
      state: 'running',
      destination: {},
      onstatechange: null as unknown,
      createMediaStreamSource: () => source,
      close: vi.fn(async () => undefined),
    };
    const stream = { getTracks: () => [] };
    vi.stubGlobal('AudioWorkletNode', FakeNode);
    vi.stubGlobal('document', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      visibilityState: 'visible',
    });
    const fetchMock = vi.fn(async () => new Response('missing', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    // The constructor is private only at the type level.
    const audio = new (BreathBudAudio as unknown as new (c: unknown, s: unknown) => BreathBudAudio)(ctx, stream);
    await expect(audio.loadWasm()).rejects.toThrow(/HTTP 404/);
    expect(node.disconnect).toHaveBeenCalled();
    expect(source.disconnect).toHaveBeenCalled();
    expect((audio as unknown as { node: unknown }).node).toBeNull();

    // A retry must actually fetch again; the old code returned early because the
    // failed node was still assigned.
    await expect(audio.loadWasm()).rejects.toThrow(/HTTP 404/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
