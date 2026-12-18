# BreathBud Automated 9-Gate Validation Scorecard

- **Generated (UTC):** 2026-12-18T11:41:42.239087+00:00
- **Host:** Windows-10-10.0.26300-SP0
- **Overall Result:** PASS

> Note: These gates validate the compiled `breathbud-core` DSP & sentinel against the acoustic forward model (`sim::Scene`) and static privacy rules. Physical hardware validation is tracked separately via `--live-checklist`.

| Gate | Status | Key Metrics |
|---|---|---|
| Gate 1: Sync & Fallback | PASS | k0 jitter SD=0.0672 mm; 44.1kHz err=0.033 BPM; WhiteNoise err=0.154 BPM |
| Gate 2: BPM Accuracy & Drift | PASS | MAE=0.2862 BPM (max=0.7472); hypopnea=True; Cheyne-Stokes=True; 15s pause=True |
| Gate 3: Environmental Rejection | PASS | Fan+partner err=0.033 BPM (lock=67.2 cm, SQI=99); 6Hz tremor err=0.041 BPM; false esc=0 |
| Gate 4: Confusion Matrix | PASS | Holds=10/10; Exits=10/10; Mutes=5/5; Occlusions=5/5 |
| Gate 5: Dual-Band Fusion & Privacy | PASS | Agonal=True; SpeechGate=True; OSA=True; Asthma=True; Privacy=True (108 files) |
| Gate 6: 8h Overnight Soak | PASS | 1,350,000 frames in 287.44s; allocs=0; non_finite=0; FAPN=0; mean=0.1884 ms |
| Gate 7: Echo Lag Sweep | PASS | lags=1-7; worst BPM err=0.082; min lock=66.8 cm; white-noise ok=True |
| Gate 8: Infant Rate Floor | PASS | true=70.0 BPM; measured=70.08 BPM; cough=0; false esc=0 |
| Gate 9: Acoustic Cough Edges | PASS | baseline=0; counted=2/2 |
