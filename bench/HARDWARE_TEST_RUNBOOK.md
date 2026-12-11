# BreathBud Physical Hardware Test Runbook

> **Important:** Automated Stage 7 gates validate `breathbud-core` against the synthetic acoustic forward model (`sim::Scene`). Before relying on BreathBud for real overnight monitoring, complete this physical hardware runbook on your actual laptop and Android phone.

---

## 1. Laptop Acoustic Bench (PWA / Rust Live Harness)

1. Start in a quiet bedroom with the laptop on a solid nightstand `50–80 cm` from your chest, speaker and mic unobstructed.
2. Run the Stage 1 hardware sweep:
   ```powershell
   bench\.venv\Scripts\python.exe bench\sonar_bench.py --sweep
   ```
   Confirm peak SNR `>= 35 dB` in `18.0–20.0 kHz` (or `6–16 kHz` white-noise fallback if your mic rolls off above 16 kHz).
3. Run the live Rust engine against real speakers/mic:
   ```powershell
   cargo +stable-x86_64-pc-windows-gnu run --release -p breathbud-core --example live_bench -- --demo
   ```
   Verify:
   - Calibration completes in ~1–3 s and locks onto your chest range (`45–90 cm`).
   - Breathe normally (~12–18 BPM) for 30 s → BPM settles within `±1 BPM`, `SQI >= 65`.
   - Turn on a ceiling fan → `SQI` stays `>= 65`, `0` false escalations.
   - Walk out of bed → transitions to `BED_EMPTY` within `10 s`.
   - Hold breath motionless for `12 s` (demo mode) → transitions to `TIERED_ESCALATION`.
   - Cover the mic/speaker with a pillow → transitions to `SENSOR_FAULT (OCCLUDED)`.

---

## 2. Android Phone Installation & Oboe Verification

1. Build and install the debug or release APK:
   ```powershell
   cd android
   .\gradlew.bat :app:assembleDebug
   adb install -r app\build\outputs\apk\debug\app-debug.apk
   ```
2. Launch the app and grant:
   - **Microphone** (`RECORD_AUDIO`)
   - **Notifications** (`POST_NOTIFICATIONS`)
   - **Battery Optimization Exemption** (so Android Doze does not throttle the 8-hour foreground service)
   - **Optional SMS** (`SEND_SMS`) if you want offline cellular fallback alerts to Caregiver #1 / #2
3. Open a second terminal to watch BreathBud's native Oboe + Sentinel logs:
   ```powershell
   adb logcat -s BreathBud:* OboeAudio:* BreathBudService:*
   ```
   Verify:
   - The 3-second startup loopback sweep completes and selects `LuckyChirp` (or `WhiteNoise` on budget mics).
   - Check the Engineering Dashboard **Oboe Preset** badge:
     - `Unprocessed` = ideal raw ultrasonic path.
     - `VoiceRecognition` / `Generic` = automatic OEM silence fallback engaged cleanly (no digital silence).
   - Confirm `"0 bytes audio saved"` badge is visible and no raw PCM appears in `logcat`.

---

## 3. Escalation Ladder & Caregiver Alert Verification (Demo Timing)

1. Enable **Demo Timing** (`T+12s / T+18s / T+24s`) in Calibration/Settings.
2. Add a test Caregiver phone number and/or `ntfy.sh` topic / Supabase pair code.
3. Lie still and hold your breath for 25 s:
   - **T+12 s (Tier 1):** Spoken TTS check-in (*"Are you okay?"*). Speak or tap to verify auto-cancel.
   - **T+18 s (Tier 2):** Alarm-stream siren sounds even if phone is on Silent/DND; original alarm volume restores on cancel.
   - **T+24 s (Tier 3):** 30-second breathing waveform PNG is generated in RAM and dispatched via Worker / `ntfy.sh` / Telegram (and offline `SmsManager` if airplane-mode/Wi-Fi-off).

---

## 4. Overnight 8-Hour Validation & Sign-Off

1. Plug the Android phone into a charger on the nightstand (`40–100 cm` from chest, screen off / OLED Night Clock active).
2. Switch **Demo Timing OFF** (restores production `15 s` apnea gate).
3. Sleep normally for 7–8 hours.
4. In the morning:
   - Export the 1-page **Morning Respiratory Summary PDF** and verify session duration, mean BPM, cough/wheeze/OSA counts.
   - Confirm `0` False Alarms Per Night (FAPN), comfortable device temperature, and uninterrupted Foreground Service uptime.
5. Record your results in the interactive scorecard:
   ```powershell
   bench\.venv\Scripts\python.exe bench\evaluate_suite.py --live-checklist
   ```
   This saves `bench/reports/hardware_scorecard.md`.
