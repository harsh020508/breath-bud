# Security & Privacy Policy

## Safety Disclaimer

BreathBud is a **non-diagnostic safety aid**, not a medical device. It must never be presented or modified to claim clinical diagnosis, treatment, or autonomous emergency dispatch.

## Non-Negotiable Privacy Boundaries

Every pull request must preserve the zero-disk-audio privacy model verified automatically in CI (`privacy-audit`):

1. **Zero Raw Audio Persistence:** 0 bytes of raw microphone PCM (48 kHz sonar or 16 kHz passive 2-second ring buffer) may ever be written to disk, `localStorage`, `IndexedDB`, `SharedPreferences`, Room, Service Worker Cache Storage, or debug logs.
2. **Volatile RAM Ring Buffers Only:** Both the Web Bioacoustics Worker and Android `NativeBioacousticsRunner` overwrite their `32,000`-sample (`128 KB`) buffers strictly in RAM.
3. **Consent-Gated Optional HeAR Verification:** Clips sent to `POST /verify-audio` must require both explicit local anomaly triggers (15 s cooldown) and explicit user opt-in consent, and `hear-service/app.py` must zero the buffer immediately after inference.
4. **Row-Level Security & Ephemeral Pairing:** Caregiver channels require the `x-pair-code` header enforced by `supabase/migrations/001_init.sql` and `002_relax_share_token.sql`.

## Secret & Signing Key Hygiene

Never commit:
- `*.jks` / `*.keystore` / `android/keystore.properties`
- `android/local.properties`
- `.env`, `.env.*`, `cloudflare-worker/.dev.vars`
- VAPID private keys, Supabase service-role keys, or Telegram bot tokens

## Reporting a Vulnerability

Please open a **private security advisory** on GitHub (`Security -> Advisories -> New draft security advisory`) rather than posting sensitive exploit details in a public issue.
