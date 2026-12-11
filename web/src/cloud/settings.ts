// Non-audio configuration that is allowed to live in localStorage (PRD 11.5):
// pair code, caregiver topics and chat ids, an address, a phone number and the
// relay endpoint. There is no audio, no filename and no clinical history here.

import { generatePairCode, generateShareToken, isPairCode, ntfyTopicFor } from '../alerts/pairCode';

export interface CaregiverConfig {
  label: string;
  ntfyTopic: string;
  telegramBotToken: string;
  telegramChatId: string;
  /** True when this device subscribed to Web Push for this caregiver. */
  pushEnabled: boolean;
  /** Serialized PushSubscription; endpoint + keys only, no identity. */
  pushSubscription: string;
}

export interface AlertSettings {
  pairCode: string;
  shareToken: string;
  patientName: string;
  addressText: string;
  patientPhone: string;
  gps?: { lat: number; lng: number };
  caregiver1: CaregiverConfig;
  caregiver2: CaregiverConfig;
}

export const STORAGE_KEY = 'breathbud.alerts.v5';
const HISTORY_KEY = 'breathbud.summaries.v5';

export function emptyCaregiver(label: string): CaregiverConfig {
  return {
    label,
    ntfyTopic: '',
    telegramBotToken: '',
    telegramChatId: '',
    pushEnabled: false,
    pushSubscription: '',
  };
}

export function defaultAlertSettings(): AlertSettings {
  return {
    pairCode: generatePairCode(),
    shareToken: generateShareToken(),
    patientName: '',
    addressText: '',
    patientPhone: '',
    caregiver1: emptyCaregiver('Caregiver 1'),
    caregiver2: emptyCaregiver('Caregiver 2'),
  };
}
type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storage(): StorageLike | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null; // private mode / blocked storage
  }
}

function asString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function normalizeCaregiver(value: unknown, label: string): CaregiverConfig {
  const raw = (value ?? {}) as Record<string, unknown>;
  return {
    label: asString(raw.label, 40) || label,
    ntfyTopic: asString(raw.ntfyTopic, 64),
    telegramBotToken: asString(raw.telegramBotToken, 120),
    telegramChatId: asString(raw.telegramChatId, 40),
    pushEnabled: raw.pushEnabled === true,
    pushSubscription: asString(raw.pushSubscription, 4096),
  };
}

/** Parse defensively: a corrupted or older settings blob must not break boot. */
export function normalizeAlertSettings(value: unknown): AlertSettings {
  const raw = (value ?? {}) as Record<string, unknown>;
  const pairCode = isPairCode(asString(raw.pairCode, 64)) ? asString(raw.pairCode, 64) : generatePairCode();
  const shareToken = /^[A-Za-z0-9_-]{22,64}$/.test(asString(raw.shareToken, 64))
    ? asString(raw.shareToken, 64)
    : generateShareToken();
  const rawGps = raw.gps as { lat?: unknown; lng?: unknown } | undefined;
  const gps =
    rawGps &&
    typeof rawGps.lat === 'number' &&
    typeof rawGps.lng === 'number' &&
    Math.abs(rawGps.lat) <= 90 &&
    Math.abs(rawGps.lng) <= 180
      ? { lat: rawGps.lat, lng: rawGps.lng }
      : undefined;
  return {
    pairCode,
    shareToken,
    patientName: asString(raw.patientName, 60),
    addressText: asString(raw.addressText, 240),
    patientPhone: asString(raw.patientPhone, 32),
    ...(gps ? { gps } : {}),
    caregiver1: normalizeCaregiver(raw.caregiver1, 'Caregiver 1'),
    caregiver2: normalizeCaregiver(raw.caregiver2, 'Caregiver 2'),
  };
}

export function loadAlertSettings(store: StorageLike | null = storage()): AlertSettings {
  if (!store) return defaultAlertSettings();
  try {
    const text = store.getItem(STORAGE_KEY);
    if (!text) return defaultAlertSettings();
    return normalizeAlertSettings(JSON.parse(text) as unknown);
  } catch {
    return defaultAlertSettings();
  }
}

export function saveAlertSettings(settings: AlertSettings, store: StorageLike | null = storage()): void {
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Quota or blocked storage: the session still works, it just will not persist.
  }
}

/**
 * A rotated code kills old watch links. Any ntfy topic that was derived from the
 * old code is rotated with it, so an old subscriber goes quiet; a custom topic
 * the user typed is left alone.
 */
export function rotatePairCode(settings: AlertSettings): AlertSettings {
  const pairCode = generatePairCode();
  const oldDerived = ntfyTopicFor(settings.pairCode);
  const newDerived = ntfyTopicFor(pairCode);
  const rotateTopic = (caregiver: CaregiverConfig): CaregiverConfig => {
    const topic = caregiver.ntfyTopic.trim();
    return { ...caregiver, ntfyTopic: !topic || topic === oldDerived ? newDerived : topic };
  };
  return {
    ...settings,
    pairCode,
    caregiver1: rotateTopic(settings.caregiver1),
    caregiver2: rotateTopic(settings.caregiver2),
  };
}

/** Fill an empty topic from the pair code, leaving an explicit topic untouched. */
export function withDefaultTopics(settings: AlertSettings): AlertSettings {
  const topic = ntfyTopicFor(settings.pairCode);
  return {
    ...settings,
    caregiver1: {
      ...settings.caregiver1,
      ntfyTopic: settings.caregiver1.ntfyTopic.trim() || topic,
    },
    caregiver2: { ...settings.caregiver2 },
  };
}

// ---------------------------------------------------------------------------
// Seven-day local fallback history (scalar only)
// ---------------------------------------------------------------------------

export interface LocalSummary {
  startedAt: number;
  endedAt: number;
  bpmMin: number;
  bpmAvg: number;
  bpmMax: number;
  apneaCount: number;
  osaCount: number;
  coughCount: number;
  wheezeCount: number;
  bedExits: number;
  avgSqi: number;
}

const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;

export function loadLocalHistory(store: StorageLike | null = storage(), now = Date.now()): LocalSummary[] {
  if (!store) return [];
  try {
    const rows = JSON.parse(store.getItem(HISTORY_KEY) ?? '[]') as unknown;
    if (!Array.isArray(rows)) return [];
    return rows
      .map(toLocalSummary)
      .filter((r): r is LocalSummary => r !== null && now - r.startedAt <= SEVEN_DAYS)
      .sort((a, b) => b.startedAt - a.startedAt);
  } catch {
    return [];
  }
}

function toLocalSummary(value: unknown): LocalSummary | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const num = (k: string) => (typeof v[k] === 'number' && Number.isFinite(v[k]) ? (v[k] as number) : 0);
  if (num('startedAt') <= 0) return null;
  return {
    startedAt: num('startedAt'),
    endedAt: num('endedAt'),
    bpmMin: num('bpmMin'),
    bpmAvg: num('bpmAvg'),
    bpmMax: num('bpmMax'),
    apneaCount: num('apneaCount'),
    osaCount: num('osaCount'),
    coughCount: num('coughCount'),
    wheezeCount: num('wheezeCount'),
    bedExits: num('bedExits'),
    avgSqi: num('avgSqi'),
  };
}

export function appendLocalHistory(
  summary: LocalSummary,
  store: StorageLike | null = storage(),
  now = Date.now(),
): LocalSummary[] {
  const rows = [
    summary,
    ...loadLocalHistory(store, now).filter((r) => Math.abs(r.startedAt - summary.startedAt) > 60_000),
  ].slice(0, 7);
  if (store) {
    try {
      store.setItem(HISTORY_KEY, JSON.stringify(rows));
    } catch {
      // Ignore: the in-memory report still works for this tab.
    }
  }
  return rows;
}

export function clearLocalHistory(store: StorageLike | null = storage()): void {
  try {
    store?.removeItem(HISTORY_KEY);
  } catch {
    // Nothing to do.
  }
}
