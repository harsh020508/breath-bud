# BreathBud Automated 6-Gate Validation Scorecard

- **Generated (UTC):** 2026-12-11T12:55:06.649095+00:00
- **Host:** Windows-11-10.0.26300-SP0
- **Overall Result:** PASS

> Note: These gates validate the compiled `breathbud-core` DSP & sentinel against the acoustic forward model (`sim::Scene`) and static privacy rules. Physical hardware validation is tracked separately via `--live-checklist`.

| Gate | Status | Key Metrics |
|---|---|---|
| Gate 1: Sync & Fallback | PASS | k0 jitter SD=0.0672 mm; 44.1kHz err=0.033 BPM; WhiteNoise err=0.154 BPM |
| Gate 2: BPM Accuracy & Drift | PASS | MAE=0.2927 BPM (max=0.7469); hypopnea=True; Cheyne-Stokes=True; 15s pause=True |
| Gate 3: Environmental Rejection | PASS | Fan+partner err=0.033 BPM (lock=67.2 cm, SQI=90); 6Hz tremor err=0.022 BPM; false esc=0 |
| Gate 4: Confusion Matrix | PASS | Holds=10/10; Exits=10/10; Mutes=5/5; Occlusions=5/5 |
| Gate 5: Dual-Band Fusion & Privacy | PASS | Agonal=True; SpeechGate=True; OSA=True; Asthma=True; Privacy=True (105 files) |
| Gate 6: 8h Overnight Soak | PASS | 1,350,000 frames in 252.05s; allocs=0; non_finite=0; FAPN=0; mean=0.1615 ms |
