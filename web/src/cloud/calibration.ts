// Anonymous startup-calibration metadata. This is the only "device" data that
// ever leaves the browser: a coarse model label, a hashed user agent, the chosen
// band and the measured SNR. No serial number, no precise device fingerprint and
// no audio.

import type { BandChoice } from '../calibration/sweep';
import type { LbtReport } from '../calibration/measure';
import type { CalibrationRow } from './supabase';

export function clientTypeFromUserAgent(ua: string): CalibrationRow['client_type'] {
  if (/Edg\//.test(ua)) return 'pwa_edge';
  if (/Firefox\//.test(ua)) return 'pwa_firefox';
  if (/Chrome\//.test(ua) || /Chromium\//.test(ua)) return 'pwa_chrome';
  return 'pwa_safari';
}

export function osFromUserAgent(ua: string): string {
  if (/Android/i.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
  if (/CrOS/i.test(ua)) return 'ChromeOS';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'unknown';
}

/** Coarse, non-identifying model label such as "Chrome 131 on Windows". */
export function deviceModelFromUserAgent(ua: string): string {
  const browser = /Edg\/(\d+)/.exec(ua)?.[0] ?? /Firefox\/(\d+)/.exec(ua)?.[0] ?? /Chrome\/(\d+)/.exec(ua)?.[0] ?? 'Browser';
  return `${browser.replace('/', ' ')} on ${osFromUserAgent(ua)}`.slice(0, 120);
}

/** SHA-256 hex of the user agent: stable per browser build, not reversible. */
export async function hashUserAgent(ua: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return '0'.repeat(64);
  const bytes = new TextEncoder().encode(ua);
  const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  return hex;
}

export interface CalibrationInput {
  userAgent: string;
  sampleRate: number;
  lbt: LbtReport;
  choice: BandChoice;
}

export async function buildCalibrationRow(input: CalibrationInput): Promise<CalibrationRow> {
  const { choice } = input;
  const white = choice.mode === 'white_noise';
  const low = white ? 6 : choice.fLow / 1000;
  const high = white ? 16 : choice.fHigh / 1000;
  return {
    device_model: deviceModelFromUserAgent(input.userAgent),
    user_agent_hash: await hashUserAgent(input.userAgent),
    os: osFromUserAgent(input.userAgent),
    client_type: clientTypeFromUserAgent(input.userAgent),
    sample_rate: Math.round(Math.min(192000, Math.max(8000, input.sampleRate))),
    optimal_mode: choice.mode,
    peak_low_khz: Math.min(low, high),
    peak_high_khz: Math.max(low, high),
    snr_db: Math.round(Math.max(-60, Math.min(120, choice.snrDb)) * 10) / 10,
  };
}
