#!/usr/bin/env python3
"""
BreathBud Stage 7 Quantitative Validation Suite.

Two modes:
  --automated       Executes the real Rust 9-gate DSP + 8-hour (1,350,000-frame)
                    soak battery (`eval_gates`) and the static zero-disk-audio
                    privacy audit, writing:
                      bench/reports/automated_scorecard.json
                      bench/reports/automated_scorecard.md

  --live-checklist  Interactive CLI runbook to record physical laptop + Android
                    hardware trials (ceiling fan, walk-away, breath-hold,
                    OEM Oboe preset, overnight battery/thermal) and emit:
                      bench/reports/hardware_scorecard.md
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import platform
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
REPORTS_DIR = REPO_ROOT / "bench" / "reports"

# Forbidden raw-audio persistence APIs outside tests/comments/guard strings
FORBIDDEN_AUDIO_PERSIST_PATTERNS = [
    r"localStorage\.setItem\([^)]*(pcm|rawAudio|audioBuffer|ringBuffer|samples)",
    r"indexedDB\.open\([^)]*(audio|pcm)",
    r"AsyncStorage\.setItem\([^)]*(pcm|rawAudio|audioBuffer|ringBuffer|samples)",
    r"\.putString\([^)]*(pcm|wav|rawAudio|audioBuffer|samples)",
    r"FileOutputStream\([^)]*\.(wav|pcm|raw|aac|mp3)",
    r"AudioRecord.*write\(",
    r"\bfopen\s*\([^)]*\.(wav|pcm|raw)",
    r"\bofstream\b[^;\n]*\.(wav|pcm|raw)",
    r"__android_log_print\([^)]*(rx\[|tx\[|sample)",
]

AUDIT_DIRS = [
    "crates",
    "web/src",
    "cloudflare-worker/src",
    "android/app/src/main",
    "hear-service",
]


def run_privacy_audit() -> dict[str, Any]:
    findings: list[dict[str, Any]] = []
    compiled = [re.compile(p, re.IGNORECASE) for p in FORBIDDEN_AUDIO_PERSIST_PATTERNS]
    files_scanned = 0

    for rel_dir in AUDIT_DIRS:
        base = REPO_ROOT / rel_dir
        if not base.exists():
            continue
        for path in base.rglob("*"):
            if not path.is_file():
                continue
            if path.suffix.lower() not in {
                ".rs", ".ts", ".tsx", ".js", ".kt", ".java", ".c", ".cpp", ".h", ".py"
            }:
                continue
            # Skip unit test files cleanly (without matching substring like 'attestation')
            name_lower = path.name.lower()
            parts_lower = {p.lower() for p in path.parts}
            if (
                name_lower.startswith("test_")
                or name_lower.endswith(("_test.rs", "_test.kt", "test.kt", ".test.ts", ".test.tsx", ".spec.ts", ".spec.tsx"))
                or bool(parts_lower & {"tests", "__tests__", "test", "androidtest"})
            ):
                continue
            files_scanned += 1
            try:
                text = path.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for idx, line in enumerate(text.splitlines(), start=1):
                stripped = line.strip()
                if stripped.startswith(("//", "#", "*", "/*")):
                    continue
                for pat in compiled:
                    if pat.search(line):
                        findings.append({
                            "file": str(path.relative_to(REPO_ROOT)),
                            "line": idx,
                            "pattern": pat.pattern,
                        })
    return {
        "pass": len(findings) == 0,
        "files_scanned": files_scanned,
        "findings": findings,
    }


def cargo_cmd_prefix() -> list[str]:
    if platform.system() == "Windows":
        # Check if stable-x86_64-pc-windows-gnu toolchain is installed
        probe = subprocess.run(
            ["rustup", "toolchain", "list"],
            capture_output=True,
            text=True,
        )
        if "stable-x86_64-pc-windows-gnu" in probe.stdout:
            return ["cargo", "+stable-x86_64-pc-windows-gnu"]
    return ["cargo"]


def run_automated() -> int:
    REPORTS_DIR.mkdir(parents=True, exist_ok=True)
    cmd = cargo_cmd_prefix() + [
        "run",
        "--release",
        "-p",
        "breathbud-core",
        "--example",
        "eval_gates",
    ]
    print(f"[eval] Running: {' '.join(cmd)}")
    proc = subprocess.run(cmd, cwd=REPO_ROOT, capture_output=True, text=True)
    if proc.returncode != 0:
        print(proc.stdout)
        print(proc.stderr, file=sys.stderr)
        print("[eval] Rust eval_gates failed.", file=sys.stderr)
        return proc.returncode

    try:
        gates = json.loads(proc.stdout.strip())
    except json.JSONDecodeError as exc:
        print(f"[eval] Failed to parse eval_gates JSON: {exc}", file=sys.stderr)
        print(proc.stdout)
        return 2

    privacy = run_privacy_audit()
    gates["gate_5_dual_band_fusion"]["privacy_audit"] = privacy
    gates["gate_5_dual_band_fusion"]["pass"] = (
        gates["gate_5_dual_band_fusion"]["pass"] and privacy["pass"]
    )
    gates["all_pass"] = gates["all_pass"] and privacy["pass"]

    timestamp = dt.datetime.now(dt.timezone.utc).isoformat()
    scorecard = {
        "generated_at_utc": timestamp,
        "host": {
            "os": platform.platform(),
            "python": platform.python_version(),
        },
        "note": (
            "Automated synthetic & accelerated-soak validation against real "
            "breathbud-core DSP. Physical hardware gates require --live-checklist."
        ),
        **gates,
    }

    json_path = REPORTS_DIR / "automated_scorecard.json"
    json_path.write_text(json.dumps(scorecard, indent=2), encoding="utf-8")

    g1 = scorecard["gate_1_sync_fallback"]
    g2 = scorecard["gate_2_bpm_accuracy_drift"]
    g3 = scorecard["gate_3_env_rejection"]
    g4 = scorecard["gate_4_confusion_matrix"]
    g5 = scorecard["gate_5_dual_band_fusion"]
    g6 = scorecard["gate_6_overnight_soak"]
    g7 = scorecard.get("gate_7_echo_lag")
    g8 = scorecard.get("gate_8_infant_rate")
    g9 = scorecard.get("gate_9_cough_edges")

    md_lines = [
        "# BreathBud Automated 9-Gate Validation Scorecard",
        "",
        f"- **Generated (UTC):** {timestamp}",
        f"- **Host:** {platform.platform()}",
        f"- **Overall Result:** {'PASS' if scorecard['all_pass'] else 'FAIL'}",
        "",
        "> Note: These gates validate the compiled `breathbud-core` DSP & sentinel against the acoustic forward model (`sim::Scene`) and static privacy rules. Physical hardware validation is tracked separately via `--live-checklist`.",
        "",
        "| Gate | Status | Key Metrics |",
        "|---|---|---|",
        f"| Gate 1: Sync & Fallback | {'PASS' if g1['pass'] else 'FAIL'} | k0 jitter SD={g1['k0_jitter_sd_mm']} mm; 44.1kHz err={g1['fs_44100_err']} BPM; WhiteNoise err={g1['white_noise_err']} BPM |",
        f"| Gate 2: BPM Accuracy & Drift | {'PASS' if g2['pass'] else 'FAIL'} | MAE={g2['mae_bpm']} BPM (max={g2['max_err_bpm']}); hypopnea={g2['hypopnea_detected']}; Cheyne-Stokes={g2['cheyne_stokes_stable']}; 15s pause={g2['pause_15s_detected']} |",
        f"| Gate 3: Environmental Rejection | {'PASS' if g3['pass'] else 'FAIL'} | Fan+partner err={g3['fan_partner_err_bpm']} BPM (lock={g3['locked_cm']} cm, SQI={g3['sqi']}); 6Hz tremor err={g3['tremor_6hz_err_bpm']} BPM; false esc={g3['false_escalations']} |",
        f"| Gate 4: Confusion Matrix | {'PASS' if g4['pass'] else 'FAIL'} | Holds={g4['breath_holds']}; Exits={g4['walk_aways']}; Mutes={g4['mutes']}; Occlusions={g4['occlusions']} |",
        f"| Gate 5: Dual-Band Fusion & Privacy | {'PASS' if g5['pass'] else 'FAIL'} | Agonal={g5['agonal_bypass']}; SpeechGate={g5['speech_gate_suppressed']}; OSA={g5['osa_fusion']}; Asthma={g5['asthma_fusion']}; Privacy={privacy['pass']} ({privacy['files_scanned']} files) |",
        f"| Gate 6: 8h Overnight Soak | {'PASS' if g6['pass'] else 'FAIL'} | {g6['frames']:,} frames in {g6['wall_seconds']}s; allocs={g6['heap_allocs']}; non_finite={g6['non_finite']}; FAPN={g6['false_alarms_per_night']}; mean={g6['mean_frame_ms']} ms |",
        f"| Gate 7: Echo Lag Sweep | {'PASS' if g7 and g7['pass'] else 'FAIL'} | lags={g7['lags_checked'] if g7 else 'n/a'}; worst BPM err={g7['worst_bpm_err'] if g7 else 'n/a'}; min lock={g7['min_locked_cm'] if g7 else 'n/a'} cm; white-noise ok={g7['white_noise_ok'] if g7 else 'n/a'} |",
        f"| Gate 8: Infant Rate Floor | {'PASS' if g8 and g8['pass'] else 'FAIL'} | true={g8['true_bpm'] if g8 else 'n/a'} BPM; measured={g8['measured_bpm'] if g8 else 'n/a'} BPM; cough={g8['cough_count'] if g8 else 'n/a'}; false esc={g8['false_escalations'] if g8 else 'n/a'} |",
        f"| Gate 9: Acoustic Cough Edges | {'PASS' if g9 and g9['pass'] else 'FAIL'} | baseline={g9['baseline'] if g9 else 'n/a'}; counted={g9['edge_coughs_counted'] if g9 else 'n/a'}/{g9['expected'] if g9 else 'n/a'} |",
        "",
    ]
    md_path = REPORTS_DIR / "automated_scorecard.md"
    md_path.write_text("\n".join(md_lines), encoding="utf-8")

    print(f"[eval] Wrote {json_path.relative_to(REPO_ROOT)}")
    print(f"[eval] Wrote {md_path.relative_to(REPO_ROOT)}")
    print(f"[eval] ALL_PASS={scorecard['all_pass']}")
    return 0 if scorecard["all_pass"] else 1


LIVE_TRIALS = [
    ("T1_laptop_sweep", "Laptop 48 kHz loopback sweep >= 40 dB SNR in 18-20 kHz band"),
    ("T2_hand_chest_motion", "Real chest/hand motion tracked within +/- 1 BPM at 50-80 cm"),
    ("T3_ceiling_fan", "Real ceiling fan running at ~2 m: SQI >= 65, 0 false alarms"),
    ("T4_walk_away", "Walk away from bed -> BED_EMPTY within 10 s"),
    ("T5_breath_hold", "15 s motionless breath-hold -> TIERED_ESCALATION"),
    ("T6_mute_occlusion", "Speaker mute and pillow occlusion -> SENSOR_FAULT"),
    ("T7_android_oboe_preset", "Android Oboe active preset verified (Unprocessed or clean fallback)"),
    ("T8_android_tier1_2_3", "Android Tier 1 TTS + Tier 2 Alarm siren + Tier 3 push/SMS verified"),
    ("T9_overnight_soak", "Full 7-8 hour overnight bedside run: 0 FAPN, thermal/battery nominal"),
]


def run_live_checklist() -> int:
    REPORTS_DIR.mkdir(parents=True, exist_ok=True)
    print("BreathBud Physical Hardware Validation Checklist")
    print("=" * 50)
    device = input("Device / Laptop under test (e.g. Pixel 8 + ThinkPad): ").strip() or "Unspecified"
    results: list[tuple[str, str, str, str]] = []
    all_ok = True
    for key, desc in LIVE_TRIALS:
        ans = input(f"[{key}] {desc} — PASS/FAIL/SKIP [p/f/s]: ").strip().lower()
        status = {"p": "PASS", "f": "FAIL"}.get(ans, "SKIP")
        if status != "PASS":
            all_ok = False
        notes = input("  Notes (SNR, BPM delta, Oboe preset, battery %): ").strip()
        results.append((key, desc, status, notes or "-"))

    now = dt.datetime.now(dt.timezone.utc).isoformat()
    lines = [
        "# BreathBud Physical Hardware Scorecard",
        "",
        f"- **Date (UTC):** {now}",
        f"- **Device:** {device}",
        f"- **Overall Sign-off:** {'PASS' if all_ok else 'INCOMPLETE / FAIL'}",
        "",
        "| Trial | Description | Status | Notes |",
        "|---|---|---|---|",
    ]
    for key, desc, status, notes in results:
        lines.append(f"| `{key}` | {desc} | **{status}** | {notes} |")

    out_path = REPORTS_DIR / "hardware_scorecard.md"
    out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"\nSaved {out_path.relative_to(REPO_ROOT)}")
    return 0 if all_ok else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="BreathBud Stage 7 Validation Suite")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--automated", action="store_true", help="Run automated 9-gate DSP & soak suite")
    group.add_argument("--live-checklist", action="store_true", help="Interactive physical hardware checklist")
    args = parser.parse_args()

    if args.automated:
        return run_automated()
    return run_live_checklist()


if __name__ == "__main__":
    raise SystemExit(main())
