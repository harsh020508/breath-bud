// The three outbound channels. Every function is fail-soft: a broken ntfy topic
// must never stop the Telegram message, and a dead push endpoint must never stop
// the local siren. Each returns a DeliveryResult instead of throwing.

import type { Bytes } from './base64';
import type { DeliveryResult, EscalatePayload, FetchLike } from './types';
import { errorMessage, sendWebPush, type VapidConfig } from './vapid';

const NTFY_DEFAULT = 'https://ntfy.sh';

/** Plain-text body shared by ntfy and Telegram. Scalar only, no audio. */
export function alertBody(payload: EscalatePayload): string {
  const lines = [
    payload.trigger,
    `State: ${payload.state}`,
    `Breathing: ${Math.round(payload.bpm)} bpm · SQI ${Math.round(payload.sqi)}`,
    `Apnea: ${Math.round(payload.apnea_s)} s`,
  ];
  if (payload.patient_phone) lines.push(`Patient phone: ${payload.patient_phone}`);
  if (payload.address_text) lines.push(`Address: ${payload.address_text}`);
  if (payload.gps) lines.push(`Map: https://maps.google.com/?q=${payload.gps.lat},${payload.gps.lng}`);
  lines.push('BreathBud is a safety aid, not a diagnostic device. Call emergency services if unsure.');
  return lines.join('\n');
}

export function alertTitle(payload: EscalatePayload): string {
  return payload.demo ? 'BreathBud DEMO escalation' : 'BreathBud: no breathing detected';
}

/** HTTP header values cannot contain CR/LF, so a multi-line body is folded. */
function singleLine(text: string): string {
  return text.replace(/\s*\r?\n+\s*/g, ' · ').slice(0, 4000);
}

/**
 * ntfy.sh: priority 5 ("max") plus `rotating_light` makes phone clients bypass
 * silent mode. When a PNG exists it is uploaded as a real attachment with a PUT,
 * which is how ntfy expects binary bodies. Text-only alerts use the JSON API.
 */
export async function sendNtfy(
  payload: EscalatePayload,
  ntfy: { topic: string; server?: string },
  fetchImpl: FetchLike,
): Promise<DeliveryResult> {
  const server = (ntfy.server ?? NTFY_DEFAULT).replace(/\/+$/, '');
  const target = `${server}/${ntfy.topic}`;
  const priority = payload.demo ? '4' : '5';
  try {
    if (payload.waveformPng) {
      const res = await fetchImpl(`${server}/${ntfy.topic}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'image/png',
          Filename: 'breathbud-waveform.png',
          Title: singleLine(alertTitle(payload)),
          // Critical: a header with a raw newline is rejected by the fetch
          // runtime, so the multi-line body must be folded to one line here.
          Message: singleLine(alertBody(payload)),
          Priority: priority,
          Tags: 'rotating_light,breathbud',
          ...(payload.patient_phone ? { Actions: `view, Call patient, tel:${payload.patient_phone}` } : {}),
        },
        body: payload.waveformPng,
      });
      return {
        channel: 'ntfy',
        target,
        ok: res.ok,
        status: res.status,
        error: res.ok ? undefined : `ntfy returned ${res.status}`,
      };
    }

    const res = await fetchImpl(server, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: ntfy.topic,
        title: alertTitle(payload),
        message: alertBody(payload),
        priority: payload.demo ? 4 : 5,
        tags: ['rotating_light', 'breathbud'],
        actions: payload.patient_phone
          ? [{ action: 'view', label: 'Call patient', url: `tel:${payload.patient_phone}` }]
          : undefined,
      }),
    });
    return {
      channel: 'ntfy',
      target,
      ok: res.ok,
      status: res.status,
      error: res.ok ? undefined : `ntfy returned ${res.status}`,
    };
  } catch (error) {
    return { channel: 'ntfy', target, ok: false, error: errorMessage(error) };
  }
}

/**
 * Telegram: sendPhoto when a PNG exists, sendMessage otherwise. The caption is
 * capped at 1024 characters by the API, so it is clamped here.
 */
export async function sendTelegram(
  payload: EscalatePayload,
  telegram: { bot_token: string; chat_id: string },
  fetchImpl: FetchLike,
): Promise<DeliveryResult> {
  const base = `https://api.telegram.org/bot${telegram.bot_token}`;
  const target = `telegram:${telegram.chat_id.slice(0, 6)}…`;
  try {
    const caption = alertBody(payload).slice(0, 1000);
    if (payload.waveformPng) {
      const form = new FormData();
      form.set('chat_id', telegram.chat_id);
      form.set('caption', caption);
      form.set(
        'photo',
        new Blob([payload.waveformPng], { type: 'image/png' }),
        'breathbud-waveform.png',
      );
      const res = await fetchImpl(`${base}/sendPhoto`, { method: 'POST', body: form });
      if (res.ok) return { channel: 'telegram', target, ok: true, status: res.status };
      // Fall through to a text message so a photo failure still alerts.
    }
    const res = await fetchImpl(`${base}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: telegram.chat_id,
        text: `${alertTitle(payload)}\n\n${alertBody(payload)}`.slice(0, 4000),
        disable_web_page_preview: true,
      }),
    });
    return {
      channel: 'telegram',
      target,
      ok: res.ok,
      status: res.status,
      error: res.ok ? undefined : `telegram returned ${res.status}`,
    };
  } catch (error) {
    return { channel: 'telegram', target, ok: false, error: errorMessage(error) };
  }
}

export interface DispatchOptions {
  payload: EscalatePayload;
  vapid: VapidConfig | null;
  fetchImpl: FetchLike;
  /** Server-side fallbacks when the browser did not supply a channel. */
  fallbackNtfyTopic?: string;
  fallbackTelegram?: { bot_token: string; chat_id: string };
}

/** Fan out to every configured channel; failures are collected, not thrown. */
export async function dispatchAll(options: DispatchOptions): Promise<DeliveryResult[]> {
  const { payload, vapid, fetchImpl } = options;
  const channels = payload.channels ?? {};
  const jobs: Array<Promise<DeliveryResult[]>> = [];

  if (channels.web_push && vapid) {
    const { subscriptions } = channels.web_push;
    const message = {
      title: alertTitle(payload),
      body: alertBody(payload).slice(0, 400),
      url: `/#/watch/${payload.pair_code}`,
      tag: `breathbud-${payload.pair_code}`,
      image: payload.waveformPng
        ? `data:image/png;base64,${bytesToBase64(payload.waveformPng)}`
        : undefined,
    };
    jobs.push(
      Promise.all(
        subscriptions.map((sub) => sendWebPush(sub, message, vapid, fetchImpl)),
      ),
    );
  }

  const ntfy = channels.ntfy ?? (options.fallbackNtfyTopic ? { topic: options.fallbackNtfyTopic } : undefined);
  if (ntfy) jobs.push(sendNtfy(payload, ntfy, fetchImpl).then((r) => [r]));

  const telegram = channels.telegram ?? options.fallbackTelegram;
  if (telegram) jobs.push(sendTelegram(payload, telegram, fetchImpl).then((r) => [r]));

  const settled = await Promise.allSettled(jobs);
  const results: DeliveryResult[] = [];
  for (const item of settled) {
    if (item.status === 'fulfilled') results.push(...item.value);
    else results.push({ channel: 'ntfy', target: 'unknown', ok: false, error: errorMessage(item.reason) });
  }
  return results;
}

function bytesToBase64(bytes: Bytes): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}
