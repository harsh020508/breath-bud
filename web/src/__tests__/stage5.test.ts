import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EscalationPacket } from '../hooks';
import {
  generatePairCode,
  isPairCode,
  ntfyTopicFor,
  randomUrlSafe,
  reportUrl,
  watchUrl,
} from '../alerts/pairCode';
import {
  appendLocalHistory,
  defaultAlertSettings,
  loadLocalHistory,
  normalizeAlertSettings,
  rotatePairCode,
  STORAGE_KEY,
  type AlertSettings,
  type LocalSummary,
} from '../cloud/settings';
import { encodeTelemetry, parseBroadcastMessage } from '../cloud/realtime';
import { connectionLabel, heartbeatAgeMs, summaryRow, STALE_AFTER_MS, OFFLINE_AFTER_MS } from '../cloud/uplink';
import { buildEscalatePayload, caregiverChannels, hasChannel, plainAlertText, postDirectNtfy } from '../alerts/channels';
import { EscalationCascade } from '../alerts/dispatcher';
import { resolveRoute } from '../alerts/router';
import type { OvernightSummary } from '../session/session';

const PACKET: EscalationPacket = {
  tsMs: 1_700_000_000_000,
  trigger: 'No breath for 22 s, body in bed, no reply. 13 bpm, SQI 61.',
  tier: 3,
  bpm: 13,
  sqi: 61,
  apneaS: 22,
  waveformPng: null,
};

function packet(overrides: Partial<EscalationPacket> = {}): EscalationPacket {
  return { ...PACKET, ...overrides };
}

function memoryStore() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('pairing capability tokens', () => {
  it('generates a 22-character URL-safe pair code', () => {
    const code = generatePairCode();
    expect(code).toHaveLength(22);
    expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(isPairCode(code)).toBe(true);
  });

  it('rejects codes that are too short or contain unsafe characters', () => {
    expect(isPairCode('short')).toBe(false);
    expect(isPairCode('A'.repeat(22) + '/')).toBe(false);
    expect(isPairCode('A'.repeat(65))).toBe(false);
  });

  it('uses rejection sampling so every output character is uniform', () => {
    const bytes = new Uint8Array([0, 1, 2, 3]);
    expect(randomUrlSafe(4, () => bytes)).toBe('ABCD');
  });

  it('derives a safe ntfy topic and links', () => {
    expect(ntfyTopicFor('abc-DEF_123')).toBe('breathbud-abc-DEF_123');
    expect(ntfyTopicFor('!!')).toBe('breathbud-unpaired');
    expect(watchUrl('https://app.example/', 'CODE')).toBe('https://app.example/watch/CODE');
    expect(reportUrl('https://app.example', 'TOKEN')).toBe('https://app.example/report/TOKEN');
  });
});

describe('route resolution', () => {
  it('resolves clean and hash routes, and defaults to the app', () => {
    const code = 'A'.repeat(22);
    expect(resolveRoute({ pathname: `/watch/${code}`, hash: '' })).toEqual({ name: 'watch', pairCode: code });
    expect(resolveRoute({ pathname: '/', hash: `#/report/${code}` })).toEqual({ name: 'report', shareToken: code });
    expect(resolveRoute({ pathname: '/', hash: '' })).toEqual({ name: 'app' });
    expect(resolveRoute({ pathname: '/watch/too-short', hash: '' })).toEqual({ name: 'app' });
  });
});

describe('scalar telemetry wire shape', () => {
  const telemetry = {
    tsMs: 1_700_000_000_000,
    state: 'MONITORING' as const,
    fault: 'NONE',
    bpm: 14.2,
    sqi: 76,
    apneaS: 0,
    lockedRangeCm: 72,
    bodyPresent: true,
    displacementMm: 1.4,
    paradoxCorr: -0.1,
    hilbert: 0.02,
  };

  it('round-trips through the Phoenix broadcast envelope', () => {
    const wire = encodeTelemetry('CODE', telemetry, '9');
    const parsed = parseBroadcastMessage(wire);
    expect(parsed).toEqual(telemetry);
    expect(JSON.parse(wire).topic).toBe('realtime:breathbud:CODE');
  });

  it('carries passive scalar flags when the producer supplies them', () => {
    const withPassive = { ...telemetry, coughEvent: true, wheezeProb: 0.62, gaspEvent: true };
    expect(parseBroadcastMessage(encodeTelemetry('CODE', withPassive, '3'))).toEqual(withPassive);
  });

  it('rejects foreign and malformed messages', () => {
    expect(parseBroadcastMessage('not json')).toBeNull();
    expect(parseBroadcastMessage(JSON.stringify({ payload: { type: 'presence' } }))).toBeNull();
    expect(parseBroadcastMessage(JSON.stringify({ payload: { type: 'broadcast', event: 'other' } }))).toBeNull();
  });

  it('never carries audio-shaped fields', () => {
    const wire = encodeTelemetry('CODE', telemetry, '1');
    for (const forbidden of ['audio', 'pcm', 'samples', 'wav', 'mp3', 'blob']) {
      expect(wire.toLowerCase()).not.toContain(`"${forbidden}"`);
    }
  });
});

describe('heartbeat freshness', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');

  it('classifies LIVE, STALE and OFFLINE', () => {
    expect(connectionLabel(new Date(now - 3_000).toISOString(), 'MONITORING', now)).toBe('LIVE');
    expect(connectionLabel(new Date(now - STALE_AFTER_MS - 1).toISOString(), 'MONITORING', now)).toBe('STALE');
    expect(connectionLabel(new Date(now - OFFLINE_AFTER_MS - 1).toISOString(), 'MONITORING', now)).toBe('OFFLINE');
    expect(connectionLabel(new Date(now).toISOString(), 'OFFLINE', now)).toBe('OFFLINE');
  });

  it('treats a missing or invalid timestamp as infinitely old', () => {
    expect(heartbeatAgeMs(null, now)).toBe(Number.POSITIVE_INFINITY);
    expect(heartbeatAgeMs('nonsense', now)).toBe(Number.POSITIVE_INFINITY);
    expect(heartbeatAgeMs(null, now)).toBeGreaterThan(OFFLINE_AFTER_MS);
  });
});

describe('overnight summary mapping', () => {
  const summary: OvernightSummary = {
    startedAt: Date.parse('2026-01-01T23:00:00.000Z'),
    endedAt: Date.parse('2026-01-02T07:00:00.000Z'),
    minutes: 480,
    bpmMin: 9,
    bpmAvg: 13.4,
    bpmMax: 21,
    apneaCount: 4,
    osaCount: 2,
    coughCount: 3,
    wheezeCount: 1,
    bedExits: 2,
    avgSqi: 68,
    samples: 1440,
  };

  it('builds a scalar-only row', () => {
    const row = summaryRow(
      { pairCode: 'CODE', sessionId: '00000000-0000-4000-8000-000000000000', profile: {} },
      summary,
      'TOKEN',
    );
    expect(row).not.toBeNull();
    expect(row?.avg_bpm).toBe(13.4);
    expect(row?.apnea_count).toBe(4);
    expect(Object.keys(row ?? {})).not.toContain('audio');
  });

  it('returns null for an unstarted session', () => {
    expect(
      summaryRow(
        { pairCode: 'CODE', sessionId: '00000000-0000-4000-8000-000000000000', profile: {} },
        { ...summary, startedAt: 0 },
        'TOKEN',
      ),
    ).toBeNull();
  });
});

describe('alert payloads', () => {
  it('includes the small PNG and clamps scalars', async () => {
    const blob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: 'image/png' });
    const payload = await buildEscalatePayload(packet({ waveformPng: blob, bpm: 999, sqi: -5 }), {
      pairCode: 'CODE',
      addressText: ' 1 Test Street ',
      patientPhone: ' +44 20 7946 0000 ',
      channels: { ntfy: { topic: 'breathbud-topic' } },
      demo: false,
    });
    expect(payload.bpm).toBe(200);
    expect(payload.sqi).toBe(0);
    expect(payload.address_text).toBe('1 Test Street');
    expect(payload.waveform_png_b64).toBe('iVBORwECAw==');
    expect(payload.channels.ntfy?.topic).toBe('breathbud-topic');
  });

  it('reads ntfy, Telegram and Web Push channels from caregiver config', () => {
    const settings = defaultAlertSettings();
    settings.caregiver1 = {
      ...settings.caregiver1,
      ntfyTopic: 'topic',
      telegramBotToken: '123:abc',
      telegramChatId: '-100',
      pushEnabled: true,
      pushSubscription: JSON.stringify({ endpoint: 'https://push', keys: { p256dh: 'p', auth: 'a' } }),
    };
    const channels = caregiverChannels(settings.caregiver1, 'https://ntfy.example');
    expect(channels.ntfy).toEqual({ topic: 'topic', server: 'https://ntfy.example' });
    expect(channels.telegram).toEqual({ bot_token: '123:abc', chat_id: '-100' });
    expect(channels.web_push?.subscriptions[0].endpoint).toBe('https://push');
    expect(hasChannel(channels)).toBe(true);
    expect(hasChannel({})).toBe(false);
  });

  it('formats a plain ntfy fallback with map and phone', async () => {
    const payload = await buildEscalatePayload(packet(), {
      pairCode: 'CODE',
      addressText: '1 Test Street',
      patientPhone: '+44 20',
      gps: { lat: 51.5, lng: -0.12 },
      channels: {},
      demo: true,
    });
    const { title, message } = plainAlertText(payload);
    expect(title).toContain('DEMO');
    expect(message).toContain('maps.google.com/?q=51.5,-0.12');
    expect(message).toContain('Patient phone: +44 20');
    expect(message).toContain('not a diagnostic device');
  });

  it('posts the direct ntfy fallback to the JSON root with a topic field', async () => {
    let called = '';
    let body: Record<string, unknown> = {};
    const ok = await postDirectNtfy(
      'https://ntfy.example/',
      'breathbud-family',
      'Title',
      'Message',
      async (input, init) => {
        called = String(input);
        body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response('{}', { status: 200 });
      },
    );
    expect(ok).toBe(true);
    expect(called).toBe('https://ntfy.example/');
    expect(body.topic).toBe('breathbud-family');
    expect(body.priority).toBe(5);
  });
});

describe('Tier 3 cascade', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function context(overrides: Partial<{ demo: boolean; caregivers: AlertSettings['caregiver1'][] }> = {}) {
    const settings = defaultAlertSettings();
    return {
      packet: packet(),
      pairCode: settings.pairCode,
      caregivers: overrides.caregivers ?? [
        { ...settings.caregiver1, ntfyTopic: 'one' },
        { ...settings.caregiver2, ntfyTopic: 'two' },
      ],
      addressText: '',
      patientPhone: '',
      demo: overrides.demo ?? false,
    };
  }

  it('contacts Caregiver 1 immediately and Caregiver 2 after 30 s', async () => {
    vi.useFakeTimers();
    const delivered: number[] = [];
    const cascade = new EscalationCascade({
      deliver: async (index) => {
        delivered.push(index);
        return true;
      },
    });
    cascade.arm(context());
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual([0]);
    expect(cascade.cascaded).toBe(false);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(delivered).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered).toEqual([0, 1]);
    expect(cascade.cascaded).toBe(true);
  });

  it('uses the 10 s demo cascade', async () => {
    vi.useFakeTimers();
    const delivered: number[] = [];
    const cascade = new EscalationCascade({
      deliver: async (index) => {
        delivered.push(index);
        return true;
      },
    });
    cascade.arm(context({ demo: true }));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(delivered).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered).toEqual([0, 1]);
  });

  it('a bedside acknowledgement cancels Caregiver 2', async () => {
    vi.useFakeTimers();
    const delivered: number[] = [];
    const cascade = new EscalationCascade({
      deliver: async (index) => {
        delivered.push(index);
        return true;
      },
    });
    cascade.arm(context());
    await vi.advanceTimersByTimeAsync(0);
    cascade.acknowledge('bedside');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(delivered).toEqual([0]);
    expect(cascade.cascaded).toBe(false);
  });

  it('a remote Supabase acknowledgement stops the ladder', async () => {
    vi.useFakeTimers();
    const delivered: number[] = [];
    let acked = false;
    const cascade = new EscalationCascade({
      deliver: async (index) => {
        delivered.push(index);
        return true;
      },
      pollRemoteAck: async () => acked,
    });
    cascade.arm(context());
    await vi.advanceTimersByTimeAsync(0);
    acked = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cascade.active).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(delivered).toEqual([0]);
  });

  it('does not pretend to deliver when no channel exists', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const delivered: boolean[] = [];
    const empty = defaultAlertSettings().caregiver1;
    const cascade = new EscalationCascade({
      deliver: async () => true,
      onLog: (line) => logs.push(line),
      onDelivered: (_index, ok) => delivered.push(ok),
    });
    cascade.arm(context({ caregivers: [empty, empty] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual([false]);
    expect(logs.join(' ')).toContain('no alert channel');
  });
});

describe('alert settings persistence', () => {
  it('generates a fresh code instead of trusting a corrupted blob', () => {
    const parsed = normalizeAlertSettings({ pairCode: 'bad', shareToken: 'bad', patientName: 5 });
    expect(isPairCode(parsed.pairCode)).toBe(true);
    expect(parsed.shareToken.length).toBeGreaterThanOrEqual(22);
    expect(parsed.patientName).toBe('');
  });

  it('round-trips through localStorage-shaped storage', async () => {
    const store = memoryStore();
    const settings = defaultAlertSettings();
    settings.patientPhone = '+44 20 7946 0000';
    settings.gps = { lat: 51.5, lng: -0.12 };
    store.setItem(STORAGE_KEY, JSON.stringify(settings));
    const parsed = normalizeAlertSettings(JSON.parse(store.getItem(STORAGE_KEY) ?? '{}'));
    expect(parsed.pairCode).toBe(settings.pairCode);
    expect(parsed.gps).toEqual({ lat: 51.5, lng: -0.12 });
  });

  it('rotates a derived ntfy topic with the pair code but keeps a custom one', () => {
    const settings = defaultAlertSettings();
    settings.caregiver1.ntfyTopic = ntfyTopicFor(settings.pairCode);
    settings.caregiver2.ntfyTopic = 'my-custom-topic';
    const rotated = rotatePairCode(settings);
    expect(rotated.pairCode).not.toBe(settings.pairCode);
    expect(rotated.caregiver1.ntfyTopic).toBe(ntfyTopicFor(rotated.pairCode));
    expect(rotated.caregiver2.ntfyTopic).toBe('my-custom-topic');
  });

  it('keeps only seven scalar summaries and drops rows older than a week', () => {
    const store = memoryStore();
    const now = Date.parse('2026-01-08T12:00:00.000Z');
    const fresh = (daysAgo: number): LocalSummary => ({
      startedAt: now - daysAgo * 86_400_000,
      endedAt: now - daysAgo * 86_400_000 + 3_600_000,
      bpmMin: 9,
      bpmAvg: 13,
      bpmMax: 20,
      apneaCount: 1,
      osaCount: 0,
      coughCount: 0,
      wheezeCount: 0,
      bedExits: 1,
      avgSqi: 60,
    });
    expect(loadLocalHistory(store, now)).toEqual([]);
    appendLocalHistory(fresh(1), store, now);
    appendLocalHistory(fresh(0), store, now);
    expect(loadLocalHistory(store, now).map((r) => r.startedAt)).toEqual([
      fresh(0).startedAt,
      fresh(1).startedAt,
    ]);
    appendLocalHistory(fresh(9), store, now);
    expect(loadLocalHistory(store, now)).toHaveLength(2);
  });
});
