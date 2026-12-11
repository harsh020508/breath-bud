// Environment wiring. Every value is optional: with nothing set the PWA is a
// fully local sentinel (Tier 1 TTS, Tier 2 siren, direct ntfy.sh). Missing config
// must never throw at import time.

interface ImportMetaEnvLike {
  VITE_SUPABASE_URL?: string;
  VITE_SUPABASE_ANON_KEY?: string;
  VITE_WORKER_URL?: string;
  VITE_NTFY_SERVER?: string;
  VITE_VAPID_PUBLIC_KEY?: string;
}

function env(): ImportMetaEnvLike {
  try {
    return (import.meta as unknown as { env?: ImportMetaEnvLike }).env ?? {};
  } catch {
    return {};
  }
}

function clean(value: string | undefined): string {
  return (value ?? '').trim().replace(/\/+$/, '');
}

const e = env();

export const CLOUD_CONFIG = {
  supabaseUrl: clean(e.VITE_SUPABASE_URL),
  supabaseAnonKey: (e.VITE_SUPABASE_ANON_KEY ?? '').trim(),
  workerUrl: clean(e.VITE_WORKER_URL),
  ntfyServer: clean(e.VITE_NTFY_SERVER) || 'https://ntfy.sh',
  vapidPublicKey: (e.VITE_VAPID_PUBLIC_KEY ?? '').trim(),
};

export function cloudConfigured(config = CLOUD_CONFIG): boolean {
  return Boolean(config.supabaseUrl && config.supabaseAnonKey);
}

export function relayConfigured(config = CLOUD_CONFIG): boolean {
  return Boolean(config.workerUrl);
}

/** Realtime websocket root for a Supabase project URL. */
export function realtimeUrl(supabaseUrl: string, anonKey: string): string {
  const base = supabaseUrl.replace(/^http/, 'ws').replace(/\/+$/, '');
  return `${base}/realtime/v1/websocket?apikey=${encodeURIComponent(anonKey)}&vsn=1.0.0`;
}
