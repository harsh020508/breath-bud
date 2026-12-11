# Changelog

All notable changes to BreathBud are documented in this file.

## [1.0.0] - 2026-12-11

First complete production release across all 5 stacks (Rust core/WASM/FFI, Web PWA, Cloudflare Worker + Supabase Realtime, FastAPI Google HeAR verifier, and Native Android Kotlin/Compose + Google Oboe app).

### Highlights
- **Active Ultrasonic & White-Noise Sonar (`crates/breathbud-core` v1.0.0):**
  - 48,000 Hz primary + 44,100 Hz fallback dual-band transceiver (`LuckyChirp` 18.2–20.5 kHz / 17.5–19.5 kHz, `BreathJunior` 6–16 kHz deterministic white noise).
  - Analytic IQ matched filter, sub-bin `k0` alignment, slow-time MTI clutter cancellation, `BinLock` decimated periodicity tracker, LM/PCA arc fit, phase unwrapping, age-stratified 4th-order Butterworth filtering, Hilbert `ΔΦ`, dual-zone paradoxical correlation `r`, SQI, BCG, and 6-state sentinel machine with age-specific bradypnea thresholds.
- **Zero-Glue Browser WASM + AudioWorklet PWA (`web/` v1.0.0):**
  - Real-time `AudioWorklet` framing (`1024`-sample frames @ 46.875 Hz), latched worklet events, mid-tone loopback calibration sweep, OLED Night Clock, Engineering Dashboard, offline Service Worker shell (`breathbud-v1-0-0`), and morning 1-page PDF export.
  - Passive `0–4 kHz` Web Worker bioacoustics (`@mediapipe/tasks-audio` YAMNet, Speech/Music Gate, O2 `<80 ms` impulse masker, CPAP `4–7.5 kHz` hiss detector, OSA snore-dropout tracker) with 2 s (`128 KB`) volatile RAM ring buffer.
- **Stateless Alert Relay & Cloud Caregiver Sync (`cloudflare-worker/` v1.0.0, `supabase/`):**
  - RFC 8291/8292 Web Push, `ntfy.sh` with 30 s waveform PNG attachment + folded single-line headers, Telegram relay, Supabase Realtime telemetry broadcast (`x-pair-code` RLS), and multi-night `overnight_summaries` upsert (`on_conflict=session_id`).
- **Event-Driven Google HeAR Microservice (`hear-service/` v1.0.0, `ml-offline/`):**
  - Stateless `POST /verify-audio` accepting `128,000`-byte LE `float32` clips in RAM (overwritten immediately after inference) + offline Coswara/ICBHI 2017 head trainer.
- **Native Android App (`android/` v1.0.0 / `versionCode 10`):**
  - Zero-allocation `breathbud-ffi` (`bb_ffi_prime_tx` pre-seeded Oboe full-duplex streams without VoIP AEC or burst-size stalls, OEM `Unprocessed -> VoiceRecognition -> Generic` silence fallback, lock-free control staging, latched sentinel events).
  - Android 14/15/16 Foreground Service (`microphone|mediaPlayback`), external-device route guard, IMU chassis vibration filter, local TFLite `YAMNet`, bilingual Tier-1 TTS + vocal auto-cancel, `STREAM_ALARM` siren, Caregiver #1 → #2 cascade with automatic offline `SmsManager` fallback, Jetpack Compose Material 3 UI per `.stitch/DESIGN.md`, native `PdfDocument` export, R8 minification, and ABI splits.
- **Verification & Privacy Audit:**
  - Automated 6-gate DSP & 8-hour (`1,350,000`-frame) soak scorecard `ALL_PASS=True` (`0` heap allocations, `0` non-finite values, `0` FAPN, `0.1615 ms` mean frame compute); static privacy audit `0` raw-audio persistence findings across `105` files.
