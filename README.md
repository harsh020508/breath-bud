# BreathBud (`v1.0.2`)

[![BreathBud CI](https://github.com/harsh020508/breath-bud/actions/workflows/ci.yml/badge.svg)](https://github.com/harsh020508/breath-bud/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/harsh020508/breath-bud?display_name=tag)](https://github.com/harsh020508/breath-bud/releases)
[![License: MIT OR Apache-2.0](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue.svg)](LICENSE-MIT)

**Non-contact, privacy-first nocturnal respiratory monitor and caregiver alert system.**

> **Safety Notice:** BreathBud is a **safety aid, not a medical or diagnostic device**. It does not diagnose, treat, cure, or prevent any disease or condition. Always consult a qualified clinician for medical concerns, and call emergency services in a life-threatening emergency.

---

## Architecture & Privacy

BreathBud turns a bedside smartphone or laptop into a continuous active-sonar + passive-bioacoustics sentinel on a **$0 hybrid stack**:

1. **Active Ultrasonic Sonar (`crates/breathbud-core`):**
   - Pure-Rust, zero-heap-allocation DSP core (`48,000 Hz` primary, `44,100 Hz` fallback).
   - **Mode A (`LuckyChirp`):** `18.2–20.5 kHz` (or `17.5–19.5 kHz` at 44.1 kHz) pulsed compression FMCW.
   - **Mode B (`BreathJunior`):** `6–16 kHz` deterministic band-limited white noise for infants, pets, hearing aids, or budget mics that roll off above 16 kHz.
   - Analytic IQ matched filter, sub-bin `k0` direct-path alignment, slow-time MTI clutter rejection (cancels ceiling fans and walls), LM/PCA arc centering, age-stratified 4th-order Butterworth bandpass, Hilbert phase-memory instability (`ΔΦ`), dual-zone paradoxical correlation (`r`), SQI, BCG, and a 6-state fault-tolerant sentinel (`CALIBRATING`, `MONITORING`, `MOTION_PAUSE`, `BED_EMPTY`, `SENSOR_FAULT`, `TIERED_ESCALATION`).
2. **Passive Bioacoustics (`0–4 kHz`):**
   - Local `YAMNet` + deterministic pre-filters (Speech/Music Gate, O2 concentrator `<80 ms` impulse masker, CPAP `4–7.5 kHz` hiss leak detector, `200–1200 Hz` wheeze corroborator, OSA snore-dropout tracker).
   - Optional Tier 2 `Google HeAR` microservice (`hear-service/`): triggered **only** on local anomaly with a 15 s cooldown and 2.5 s circuit breaker. If it is configured with a shared secret, clients send `X-Hear-Token` (`VITE_HEAR_TOKEN` on web, HeAR settings on Android).
3. **Zero-Disk Audio Privacy:**
   - **0 bytes** of raw microphone audio are ever written to disk, `localStorage`, `IndexedDB`, `SharedPreferences`, Room, Service Worker cache, or logs.
   - The 2-second `16 kHz` passive audio buffer (`32,000` float32 samples = `128 KB`) lives strictly in volatile RAM and overwrites in place.
   - **HeAR exception:** when the HeAR endpoint is configured and consent is on, a 2-second anomaly clip (`128 KB`) goes to that endpoint. No other audio leaves the device. Web has no separate consent flag: setting `VITE_HEAR_ENDPOINT` enables uploads and the UI text changes to match. Android needs both `hearEndpoint` and `hearConsent`.
   - **Relay trust model:** the pair code is the bearer capability. The Worker accepts client-supplied ntfy/Telegram channels for one stateless request, keeps a per-code burst limit, and enforces a global per-isolate ceiling of 120 alerts/hour.
4. **3-Tier Escalation & Caregiver Relay:**
   - **Tier 1:** Spoken TTS check-in (*"Are you okay?"*) with vocal-energy auto-cancel.
   - **Tier 2:** Alarm-stream siren bypassing Silent/DND (restores volume on cancel).
   - **Tier 3:** 30-second breathing waveform PNG + scalar alert via Cloudflare Worker (`cloudflare-worker/`), Web Push (VAPID), `ntfy.sh`, Telegram (photo with text fallback on Android), Supabase Realtime (`supabase/`), and offline cellular `SmsManager` (Android) cascading Caregiver #1 → #2.

### Deviations & Known Limits (v1.0.2)
- **Echo lag** is searched at runtime over 1–7 frames during calibration and re-searched if the score drops; it is not calibrated by a dedicated user step.
- **`k0` anchor** stays in the 0–20 cm direct-path window and is `-1` while unlocked.
- **Web route guard** uses `setSinkId` where supported; otherwise it can only list devices. **Android** requests the speaker with `setSpeakerphoneOn(true)` (no per-app force for media) and logs a warning when a Bluetooth/headset output is connected.
- **Manual gates not run on CI:** phone echo-lag and overnight soak on real iOS/Android, audible siren/TTS with screen locked and Bluetooth off, movement cancel on device, live HeAR call with consent, and real push to a caregiver phone.
- **ABI unchanged:** WASM ABI 4, FFI ABI 5, telemetry 40 fields.

---

## Releases & Downloads

Prebuilt artifacts for every tagged version are published on [**GitHub Releases**](https://github.com/harsh020508/breath-bud/releases):

- **Android Sideload Preview APK:** `breathbud-v*-arm64-v8a-sideload.apk` (or `universal-sideload.apk`)
- **Android R8 Release APKs (ABI splits + Universal):** `breathbud-v*-arm64-v8a-release-*.apk`, `armeabi-v7a`, `x86_64`, `universal`
- **Web PWA Static Bundle:** `breathbud-v*-pwa-dist.tar.gz` (ready to deploy on Cloudflare Pages or any static HTTPS host)
- **Checksums & Native Header:** `SHA256SUMS.txt`, `breathbud_ffi.h`, and `automated_scorecard.md`

---

## Repository Layout (`v1.0.2`)

| Directory | Version | Purpose |
|---|---|---|
| [`crates/breathbud-core`](crates/breathbud-core) | `1.0.2` | Pure-Rust DSP & 6-state sentinel (`wasm32`-clean, 0 heap allocs/frame) |
| [`crates/breathbud-wasm`](crates/breathbud-wasm) | `1.0.2` | Zero-glue `extern "C"` WASM ABI for the Web AudioWorklet |
| [`crates/breathbud-ffi`](crates/breathbud-ffi) | `1.0.2` | Zero-allocation C-ABI + header (`bb_ffi_prime_tx` etc.) for Android Oboe/JNI |
| [`web/`](web) | `1.0.2` | React 18 + Vite 6 + TypeScript PWA (OLED Night Clock, Engineering Dashboard, Watch/Report views) |
| [`android/`](android) | `1.0.2` (`versionCode 12`) | Native Android Kotlin + Jetpack Compose + Google Oboe C++ Foreground Service app |
| [`cloudflare-worker/`](cloudflare-worker) | `1.0.2` | Stateless alert relay (VAPID Web Push, `ntfy.sh`, Telegram) |
| [`supabase/`](supabase) | — | Postgres + RLS migrations (`001_init.sql`, `002_relax_share_token.sql`, `003_guard_ack_alert.sql`) |
| [`hear-service/`](hear-service) | `1.0.2` | Optional stateless FastAPI `Google HeAR` verifier (`POST /verify-audio`) |
| [`ml-offline/`](ml-offline) | — | Offline Coswara + ICBHI 2017 linear-head trainer for `hear-service/` |
| [`bench/`](bench) | — | Stage 1 acoustic bench, Stage 7 9-gate validation suite & hardware runbook |

---

## Team Quickstart & Build Commands

Teammates cloning for the first time should also read **[CONTRIBUTING.md](CONTRIBUTING.md)** and **[SECURITY.md](SECURITY.md)**.

### 1. Rust Core & Validation Suite (9 Gates + 8-Hour Soak)
```powershell
# Windows host (GNU toolchain)
cargo +stable-x86_64-pc-windows-gnu test --workspace --release

# macOS / Linux
cargo test --workspace --release

# Run the automated 9-gate DSP + 1,350,000-frame soak + privacy audit
python bench/evaluate_suite.py --automated
```

### 2. Web PWA
```bash
cd web
npm ci
npm run typecheck
npm test
npm run build
```

### 3. Native Android APK
```powershell
# Windows: build native .so libraries & stage yamnet.tflite
powershell -ExecutionPolicy Bypass -File .\android\scripts\build_rust_android.ps1

# macOS / Linux:
./android/scripts/build_rust_android.sh

# Run Lint, Unit Tests, AndroidTest Compile, Debug & Release APKs
cd android
./gradlew :app:lintDebug :app:testDebugUnitTest :app:compileDebugAndroidTestKotlin :app:assembleDebug :app:assembleRelease
```
All-in-one Windows launcher: `.\breathbud.ps1 test | web | install | sweep`.

To sign release APKs locally, copy `android/keystore.properties.example` to `android/keystore.properties` (gitignored) and provide your `.jks` keystore credentials. For automated release signing in CI, add `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD` to GitHub Repository Secrets.

### 4. Cloud Relay Deployment ($0 Free Tier)
1. **Supabase:** Create a free project and run `supabase/migrations/001_init.sql`, `002_relax_share_token.sql`, and `003_guard_ack_alert.sql`.
2. **Cloudflare Worker (`cloudflare-worker/`):** Run `npx wrangler deploy` and set secrets `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `ALLOWED_ORIGIN` (optional `NTFY_TOPIC` / Telegram secrets).
3. **Cloudflare Pages (`web/`):** Deploy `web/dist` with env vars `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_WORKER_URL`, `VITE_VAPID_PUBLIC_KEY` (optional `VITE_HEAR_ENDPOINT` and `VITE_HEAR_TOKEN`).
   **HeAR service:** set `HEAR_SHARED_SECRET` to require the `X-Hear-Token` header; leave it unset to keep the endpoint open.
4. **Physical Hardware Test:** Follow [bench/HARDWARE_TEST_RUNBOOK.md](bench/HARDWARE_TEST_RUNBOOK.md) and record trials with `evaluate_suite.py --live-checklist`.

---

## License

Dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE).
