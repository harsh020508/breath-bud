# BreathBud

**Non-contact, privacy-first nocturnal respiratory monitor and caregiver alert system.**

> **Safety Notice:** BreathBud is a **safety aid, not a medical or diagnostic device**. It does not diagnose, treat, cure, or prevent any disease or condition. Always consult a qualified clinician for medical concerns, and call emergency services in a life-threatening emergency.

---

## Architecture & Privacy

BreathBud turns a bedside smartphone or laptop into a continuous active-sonar + passive-bioacoustics sentinel on a **$0 hybrid stack**:

1. **Active Ultrasonic Sonar (`crates/breathbud-core`):**
   - Pure-Rust, zero-heap-allocation DSP core (`48,000 Hz` primary, `44,100 Hz` fallback).
   - **Mode A (`LuckyChirp`):** `18.2–20.5 kHz` (or `17.5–19.5 kHz` at 44.1 kHz) pulsed compression FMCW.
   - **Mode B (`BreathJunior`):** `6–16 kHz` deterministic band-limited white noise for infants, pets, hearing aids, or budget mics that roll off above 16 kHz.
   - Analytic IQ matched filter, sub-bin `k0` direct-path alignment, slow-time MTI clutter rejection (cancels ceiling fans and walls), LM/PCA arc centering, age-stratified 4th-order Butterworth bandpass, Hilbert phase-memory instability (`ΔΦ`), dual-zone paradoxical correlation (`r`), SQI, and a 6-state fault-tolerant sentinel (`CALIBRATING`, `MONITORING`, `MOTION_PAUSE`, `BED_EMPTY`, `SENSOR_FAULT`, `TIERED_ESCALATION`).
2. **Passive Bioacoustics (`0–4 kHz`):**
   - Local `YAMNet` + deterministic pre-filters (Speech/Music Gate, O2 concentrator `<80 ms` impulse masker, CPAP `4–7.5 kHz` hiss leak detector, `200–1200 Hz` wheeze corroborator, OSA snore-dropout tracker).
   - Optional Tier 2 `Google HeAR` microservice (`hear-service/`): triggered **only** on local anomaly with a 15 s cooldown and 2.5 s circuit breaker.
3. **Zero-Disk Audio Privacy:**
   - **0 bytes** of raw microphone audio are ever written to disk, `localStorage`, `IndexedDB`, `SharedPreferences`, Room, Service Worker cache, or logs.
   - The 2-second `16 kHz` passive audio buffer (`32,000` float32 samples = `128 KB`) lives strictly in volatile RAM and overwrites in place.
4. **3-Tier Escalation & Caregiver Relay:**
   - **Tier 1:** Spoken TTS check-in (*"Are you okay?"*) with vocal-energy auto-cancel.
   - **Tier 2:** Alarm-stream siren bypassing Silent/DND (restores volume on cancel).
   - **Tier 3:** 30-second breathing waveform PNG + scalar alert via Cloudflare Worker (`cloudflare-worker/`), Web Push (VAPID), `ntfy.sh`, Telegram, Supabase Realtime (`supabase/`), and offline cellular `SmsManager` (Android) cascading Caregiver #1 → #2.

---

## Repository Layout

| Directory | Purpose |
|---|---|
| `crates/breathbud-core` | Pure-Rust DSP & 6-state sentinel (`wasm32`-clean, 0 heap allocs/frame) |
| `crates/breathbud-wasm` | Zero-glue `extern "C"` WASM ABI for the Web AudioWorklet |
| `crates/breathbud-ffi` | Zero-allocation C-ABI + header for Android Oboe/JNI |
| `web/` | React 18 + Vite 6 + TypeScript PWA (OLED Night Clock, Engineering Dashboard, Watch/Report views) |
| `android/` | Native Android Kotlin + Jetpack Compose + Google Oboe C++ Foreground Service app |
| `cloudflare-worker/` | Stateless alert relay (VAPID Web Push, `ntfy.sh`, Telegram) |
| `supabase/` | Postgres + RLS migrations (`001_init.sql`, `002_relax_share_token.sql`) |
| `hear-service/` | Optional stateless FastAPI `Google HeAR` verifier (`POST /verify-audio`) |
| `ml-offline/` | Offline Coswara + ICBHI 2017 linear-head trainer for `hear-service/` |
| `bench/` | Stage 1 acoustic bench, Stage 7 6-gate validation suite & hardware runbook |

---

## Quickstart

### 1. Rust Core & Validation Suite (6 Gates + 8-Hour Soak)
```powershell
# Windows host (GNU toolchain)
cargo +stable-x86_64-pc-windows-gnu test --workspace --release

# Run the automated 6-gate DSP + 1,350,000-frame soak + privacy audit
bench\.venv\Scripts\python.exe bench\evaluate_suite.py --automated
```

### 2. Web PWA
```bash
cd web
npm ci
npm test
npm run build
```

### 3. Native Android APK
```powershell
# 1. Build native .so libraries & stage yamnet.tflite
powershell -ExecutionPolicy Bypass -File .\android\scripts\build_rust_android.ps1

# 2. Run Lint, Unit Tests, Debug & Release (ABI-split) APKs
cd android
.\gradlew.bat :app:lintDebug :app:testDebugUnitTest :app:compileDebugAndroidTestKotlin :app:assembleDebug :app:assembleRelease
```
To sign release APKs locally, copy `android/keystore.properties.example` to `android/keystore.properties` (gitignored) and provide your `.jks` keystore credentials.

### 4. Physical Hardware Validation
See [bench/HARDWARE_TEST_RUNBOOK.md](bench/HARDWARE_TEST_RUNBOOK.md) for step-by-step laptop + Android `adb` overnight validation, then record your results with:
```powershell
bench\.venv\Scripts\python.exe bench\evaluate_suite.py --live-checklist
```
