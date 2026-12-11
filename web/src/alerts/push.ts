// Web Push from the patient app. The subscription is created on the caregiver's
// device (the one that taps "Enable Urgent Push" on /watch), serialized and sent
// back to the bedside app via the pair QR? No: the caregiver config lives in the
// bedside app, so the caregiver either uses ntfy or adds this browser's
// subscription through the pairing panel on a shared device.
//
// In practice the free path is ntfy; Web Push needs a VAPID deployment. Both are
// supported and neither is required.

import type { PushSubscriptionJson } from './channels';
import type { FetchImpl } from '../cloud/supabase';

export function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function subscriptionToJson(sub: PushSubscription): PushSubscriptionJson | null {
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return null;
  return {
    endpoint: json.endpoint,
    expirationTime: json.expirationTime ?? null,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
  };
}

export interface PushEnvironment {
  serviceWorker?: Pick<ServiceWorkerContainer, 'ready'>;
  pushManager?: PushManager;
}

/** Registers a push subscription on this device. Returns null when unsupported. */
export async function subscribeToPush(
  vapidPublicKey: string,
  env: PushEnvironment = {
    serviceWorker: typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined,
    pushManager: undefined,
  },
): Promise<PushSubscriptionJson | null> {
  const key = vapidPublicKey.trim();
  if (!key) return null;
  const sw = env.serviceWorker;
  if (!sw || typeof sw.ready !== 'object') return null;
  try {
    const registration = await sw.ready;
    const manager = env.pushManager ?? registration.pushManager;
    if (!manager) return null;
    const existing = await manager.getSubscription();
    if (existing) return subscriptionToJson(existing);
    const sub = await manager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(key) as BufferSource,
    });
    return subscriptionToJson(sub);
  } catch {
    return null;
  }
}

export async function unsubscribeFromPush(): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
    const registration = await navigator.serviceWorker.ready;
    const sub = await registration.pushManager.getSubscription();
    await sub?.unsubscribe();
  } catch {
    // Nothing to undo.
  }
}

/** POST /api/push/test through the relay; returns false on any failure. */
export async function sendPushTest(
  workerUrl: string,
  subscription: PushSubscriptionJson,
  fetchImpl: FetchImpl = fetch,
): Promise<boolean> {
  if (!workerUrl.trim()) return false;
  try {
    const res = await fetchImpl(`${workerUrl.replace(/\/+$/, '')}/api/push/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
