# Changelog

All notable changes to BreathBud are documented in this file.

## [1.0.3] - 2026-12-16

Release-prep hardening: version bump across all stacks, bench suite restored, CI gates green, and unused Android location permissions removed.

### Fixed
- **Core DSP:** reverted a broken mid-flight `BinLock`/refactor that regressed range-lock bin selection (wrong 68 cm lock vs 60 cm) and zeroed BPM on white-noise/tremor scenes; all 63 Rust workspace tests green again.
- **Bench:** restored deleted `bench/` suite (`evaluate_suite.py`, `test_dsp.py`, `sonar_bench.py`, `HARDWARE_TEST_RUNBOOK.md`, scorecard) — CI `privacy-audit` (0 findings) and `pytest` (36 tests) pass.
- **Android:** removed unused `ACCESS_FINE_LOCATION` / `ACCESS_COARSE_LOCATION` permissions (no location API is called); `versionCode` 13 / `versionName` 1.0.3.

### Changed
- All stacks versioned `1.0.3`: `VERSION`, `breathbud-core/wasm/ffi` crates, `web`, `cloudflare-worker`, `hear-service`, Android app.

## [1.0.2] - 2026-12-15

Audit follow-up release: shared core fixes across Rust, web, Android, relay and HeAR. No ABI change (WASM ABI 4, FFI ABI 5, 40-field telemetry).

### Fixed
- **Core DSP (`crates/breathbud-core`):**
  - Replaced the fixed `TX_LAG=1` echo cancellation with a runtime lag search over 1–7 frames, scored by CIR peak-to-floor. It searches during calibration and re-searches when the score drops below 50% for 10 frames.
  - `range_engine`: `k0` stays in the 0–20 cm window, uses a median noise floor, accepts a peak only above threshold, and returns `-1` when unlocked. `track_k0` follows ±2 cm with hysteresis; fault and recalibration re-acquire.
  - Age-aware BPM floor from `AgeProfile::max_bpm` (adult 50, child 60, infant 85), so fast infant rates are not clamped to 0 or counted as coughs.
  - Cough count now uses only acoustic cough edges with a 1 s refractory; per-window cough counting is removed.
  - Sentinel: fault clear enters `CALIBRATING` for 3 s (1 s in demo) before `MONITORING`; `BED_EMPTY` return needs 2 breaths; sustained motion for 1 s cancels `TIERED_ESCALATION` with `Event::Canceled`.
  - `BinLock` lock gate, adaptive TX gain (0.05–0.75), BCG gating to apnea/low-motion windows, and live `FRAME_RATE_HZ`.
  - `sim::Scene` has `echo_lag_frames` (default 1). New `echo_lag.rs` tests and gates 7–9 in `eval_gates`.
- **Web PWA (`web/`):**
  - LBT reports `peakHz`; `selectBand` skips occupied sub-bands (500 Hz guard) and falls back to white noise when none is free; onboarding shows the chosen band in Hz.
  - `WorkletBridge.resume()` runs on visibility and the first pointer/keyboard event.
  - Realtime reconnects forever with 1–30 s backoff, survives factory failure and `onerror`, and marks live only on the join ref with `status:"ok"`.
  - Output route guard forces the default speaker where supported and states that a headset is connected instead of claiming it is active.
  - Privacy text and PDF footer are conditional on `VITE_HEAR_ENDPOINT` (HeAR + cloud): only 2 s anomaly clips go to the configured endpoint.
  - Upload generation counter stops late `start()` writes after `stop()`/`finish()`.
  - Local escalation cancels when the core leaves `TIERED_ESCALATION` or emits `Canceled`.
  - iOS Add-to-Home-Screen hint, `—` frame time fallback, 140 KB PNG cap with smaller re-render.
- **Android (`android/`):**
  - Replaced the one-pole passive resampler with a 63-tap, 32-phase windowed-sinc FIR (7 kHz cutoff) for 48/44.1 kHz → 16 kHz.
  - Stale telemetry guard (unchanged `frame` for 500 ms → log + reopen input).
  - Escalation ack race guarded by `EscalationGate`; Telegram sends `sendPhoto` multipart with `sendMessage` fallback.
  - Caregiver socket reconnects with 1–30 s backoff and joins only on the matching ref `status:"ok"`.
  - Speaker route request plus Bluetooth/headset warning; vendor battery-settings deep links with fallback; audio-focus loss log and refocus retry.
  - Morning PDF uses age-profile ranges and conditional HeAR privacy footer; HeAR `X-Hear-Token` setting.
- **Relay & HeAR (`cloudflare-worker/`, `hear-service/`):**
  - Worker global per-isolate cap of 120 alerts/hour across pair codes; trust model documented in code.
  - Optional `HEAR_SHARED_SECRET` requires `X-Hear-Token`; default off. Health reports `token_required`.
- **Bench (`bench/evaluate_suite.py`):** scorecard includes gates 7–9.

## [1.0.1] - 2026-12-12

Hardening release addressing 43 defects uncovered across two adversarial audit-and-fix cycles.

### Fixed
- **Android Native & Oboe Engine (`oboe_engine.cpp`, `jni_api.cpp`, `SonarBandPlanner.kt`, `MonitorRuntime.kt`, `CalibrationScreen.kt`):**
  - Routed `onAudioReady` deterministically by `stream->getDirection()` + atomic input pointer instead of racing `inputStream_.get()` during `reset()`.
  - Synchronized duplex input/output HAL sample rates (`openAtTargetRate()`), closed/re-tried mismatched rates cleanly, cleared `inputRaw_` on failed `requestStart()`, and fixed `reconfigureBand()` handle-swap retraction vs `retiredHandle_` ownership.
  - Added rate-aware sliding/deduped sweep planning for 44.1 kHz HALs, decimal `kHz` formatting, IDLE fallback when native libs are unavailable, fail-closed 0-frame / dead-engine error surfacing, and one-shot `restartEngine()` recovery.
- **Android Escalation, Sensors & Uplink (`NativeEscalationManager.kt`, `AudioSiren.kt`, `BreathBudMonitorService.kt`, `YamNetScorer.kt`, `CaregiverUplink.kt`, `MainActivity.kt`):**
  - Ensured direct Tier 2/3 (agonal/asthma) entries create cloud `alert_id`, full-screen notification, and arm `CascadePlanner` unconditionally; cleared `NOTIFY_ALERT`, `alert_id`, and rendered PNG on ack/stop.
  - Created `AudioTrack` before boosting alarm volume in `AudioSiren` and restored volume on every exit path; fixed ordered `shutdown()` cleanup before cancelling coroutine scopes.
  - Guarded `YamNetScorer.copyTail()` against OOB `length`, added active-alert matching + stopped guards in `CaregiverUplink`, wired notification alert routing (`EXTRA_SHOW_ALERT`) and `StartNightOverlay` error display, and added idempotent Supabase migration [`003_guard_ack_alert.sql`](supabase/migrations/003_guard_ack_alert.sql).
- **Web PWA, Worker Relay & HeAR Service (`WorkletBridge.ts`, `App.tsx`, `uplink.ts`, `validate.ts`, `hear-service/app.py`):**
  - Resumed suspended `AudioContext` on sweep/start, registered `onFrame` before `audio.start()`, enforced strict `assertWasmAbi()` parity checking, tore down partial audio graphs on failure, cleared siren/TTS + cloud alert on session end or vocal close, and guarded `uplink.ts` against post-stop writes.
  - Rejected truncated/corrupt PNGs via strict zero-length IEND + CRC verification, added full IPv6/IPv4/NAT64/6to4/RFC1918 SSRF filtering, wrapped malformed URLs as HTTP 400, and checked weight tensor rank before indexing in `hear-service`.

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
