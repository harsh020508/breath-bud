#!/usr/bin/env python3
"""Train the BreathBud HeAR linear head on Coswara + ICBHI 2017.

Pipeline (reproducible, no synthetic data):

  1. read 16 kHz mono clips from Coswara cough/breath recordings and the ICBHI
     2017 annotation files,
  2. resample anything else to 16 kHz and take a deterministic centre 2 s window
     (32,000 samples), exactly what the PWA uploads,
  3. run google/hear-pytorch once per clip and keep the mean-pooled (512,)
     embedding,
  4. fit three independent logistic heads (wheeze, cough, abnormal respiration)
     and write `hear_head.npz` for hear-service/app.py.

Labels come from the data, never from guesses:
  * Coswara: `cough-*.wav` -> cough positive; `breath-*.wav` -> cough negative.
    Coswara has no wheeze label, so those clips are excluded from the wheeze head.
  * ICBHI: the per-recording annotation lines `<start> <end> <crackle> <wheeze>`
    give wheeze and crackle; abnormal = wheeze or crackle. ICBHI has no cough
    labels, so those clips are excluded from the cough head.

Usage:
  python train_hear_head.py --coswara ~/coswara --icbhi ~/ICBHI_final_database \
      --out ../hear-service/hear_head.npz

  # Or a pre-labelled manifest: path,wheeze,cough,abnormal (1/0 or empty)
  python train_hear_head.py --manifest labels.csv --out hear_head.npz

Dependencies:
  pip install numpy scipy soundfile torch transformers scikit-learn
"""

from __future__ import annotations

import argparse
import csv
import json
import random
import sys
from pathlib import Path

import numpy as np

SAMPLE_RATE = 16_000
SAMPLES = 32_000
FEATURES = 512
TARGETS = ("wheeze", "cough", "abnormal")


def seed_everything(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    try:
        import torch

        torch.manual_seed(seed)
        torch.use_deterministic_algorithms(True, warn_only=True)
    except Exception:  # torch is imported later when the model loads
        pass


def load_audio(path: Path) -> np.ndarray:
    """Read one recording and return exactly 32,000 float32 samples at 16 kHz."""
    import soundfile as sf
    from scipy.signal import resample_poly

    data, rate = sf.read(str(path), dtype="float32", always_2d=True)
    mono = data.mean(axis=1)
    if rate != SAMPLE_RATE:
        gcd = np.gcd(rate, SAMPLE_RATE)
        mono = resample_poly(mono, SAMPLE_RATE // gcd, rate // gcd).astype(np.float32)
    if mono.shape[0] < SAMPLES:
        mono = np.pad(mono, (0, SAMPLES - mono.shape[0]))
    start = max(0, (mono.shape[0] - SAMPLES) // 2)
    clip = np.ascontiguousarray(mono[start : start + SAMPLES], dtype=np.float32)
    peak = float(np.max(np.abs(clip)))
    if peak > 1.0:
        clip = clip / peak
    return clip


def iter_coswara(root: Path):
    """Yield (path, labels) for cough vs breath recordings."""
    for wav in sorted(root.rglob("*.wav")):
        name = wav.name.lower()
        if "cough" in name:
            yield wav, {"cough": 1}
        elif "breath" in name:
            yield wav, {"cough": 0}


def _icbhi_annotation(wav: Path) -> Path | None:
    for candidate in (wav.with_suffix(".txt"), wav.with_suffix(".TXT")):
        if candidate.exists():
            return candidate
    return None


def iter_icbhi(root: Path):
    """Yield (path, labels) from ICBHI 2017 annotation files."""
    for wav in sorted(root.rglob("*.wav")):
        annotation = _icbhi_annotation(wav)
        if annotation is None:
            continue
        wheeze = 0
        crackle = 0
        for line in annotation.read_text(encoding="utf-8", errors="ignore").splitlines():
            parts = line.replace("\t", " ").split()
            if len(parts) >= 4:
                try:
                    crackle = max(crackle, int(float(parts[2]) > 0.5))
                    wheeze = max(wheeze, int(float(parts[3]) > 0.5))
                except ValueError:
                    continue
        yield wav, {"wheeze": wheeze, "abnormal": int(wheeze or crackle)}


def iter_manifest(path: Path):
    """Yield (path, labels) from a CSV with path,wheeze,cough,abnormal."""
    with path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            raw = (row.get("path") or "").strip()
            if not raw:
                continue
            labels = {}
            for target in TARGETS:
                value = (row.get(target) or "").strip()
                if value != "":
                    labels[target] = int(float(value) > 0.5)
            if labels:
                yield path.parent / raw, labels


class HearEmbedder:
    """Thin wrapper that keeps google/hear-pytorch in eval mode on CPU or GPU."""

    def __init__(self, model_id: str, device: str | None = None) -> None:
        import torch
        from transformers import AutoModel

        self.torch = torch
        self.device = torch.device(device or ("cuda" if torch.cuda.is_available() else "cpu"))
        self.model = AutoModel.from_pretrained(model_id, trust_remote_code=True).to(self.device)
        self.model.eval()

    def embed(self, clip: np.ndarray) -> np.ndarray:
        torch = self.torch
        with torch.no_grad():
            x = torch.from_numpy(clip).reshape(1, -1).to(self.device)
            out = self.model(x)
        if isinstance(out, dict):
            for key in ("embeddings", "embedding", "last_hidden_state", "pooler_output"):
                if key in out:
                    out = out[key]
                    break
        elif isinstance(out, (tuple, list)):
            out = out[0]
        if hasattr(out, "detach"):
            out = out.detach().cpu().numpy()
        emb = np.asarray(out, dtype=np.float32).reshape(-1)
        if emb.size < FEATURES:
            raise RuntimeError(f"model returned {emb.size} features, expected >= {FEATURES}")
        return emb[:FEATURES]


def collect(arguments: argparse.Namespace) -> list[tuple[np.ndarray, dict[str, int], str]]:
    files: list[tuple[Path, dict[str, int], str]] = []
    if arguments.manifest:
        files.extend((path, labels, "manifest") for path, labels in iter_manifest(arguments.manifest))
    else:
        if arguments.coswara:
            files.extend((path, labels, "coswara") for path, labels in iter_coswara(arguments.coswara))
        if arguments.icbhi:
            files.extend((path, labels, "icbhi") for path, labels in iter_icbhi(arguments.icbhi))
    files = [(path, labels, source) for path, labels, source in files if path.exists()]
    if arguments.limit:
        files = files[: arguments.limit]
    if not files:
        sys.exit(
            "No labelled clips found. Point --coswara/--icbhi at the extracted datasets, "
            "or pass --manifest with path,wheeze,cough,abnormal rows."
        )
    return [(load_audio(path), labels, source) for path, labels, source in files]


def fit_heads(
    embeddings: np.ndarray,
    labels: list[dict[str, int]],
    seed: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, dict[str, dict[str, float | int]]]:
    from sklearn.linear_model import LogisticRegression
    from sklearn.metrics import roc_auc_score
    from sklearn.model_selection import train_test_split

    n = embeddings.shape[0]
    weights = np.zeros((len(TARGETS), FEATURES), dtype=np.float32)
    bias = np.zeros(len(TARGETS), dtype=np.float32)
    mean = np.zeros((len(TARGETS), FEATURES), dtype=np.float32)
    scale = np.ones((len(TARGETS), FEATURES), dtype=np.float32)
    report: dict[str, dict[str, float | int]] = {}

    for index, target in enumerate(TARGETS):
        rows = [i for i in range(n) if target in labels[i]]
        if len(rows) < 8:
            report[target] = {"clips": len(rows), "skipped": 1}
            continue
        y = np.array([labels[i][target] for i in rows], dtype=np.int32)
        if y.min() == y.max():
            report[target] = {"clips": len(rows), "skipped": 1}
            continue

        x = embeddings[rows].astype(np.float64)
        mu = x.mean(axis=0)
        sd = x.std(axis=0)
        sd[sd < 1e-8] = 1.0
        xz = (x - mu) / sd

        if len(rows) >= 40:
            x_train, x_test, y_train, y_test = train_test_split(
                xz, y, test_size=0.2, random_state=seed, stratify=y
            )
        else:
            x_train, y_train = xz, y
            x_test, y_test = xz, y

        model = LogisticRegression(max_iter=4000, C=1.0, random_state=seed, solver="lbfgs")
        model.fit(x_train, y_train)
        coef = model.coef_.reshape(-1)
        auc = float(roc_auc_score(y_test, model.predict_proba(x_test)[:, 1])) if y_test.min() != y_test.max() else 0.0

        weights[index] = (coef / sd).astype(np.float32)
        bias[index] = float(model.intercept_[0] - np.sum(coef * mu / sd))
        mean[index] = mu.astype(np.float32)
        scale[index] = sd.astype(np.float32)
        report[target] = {
            "clips": int(len(rows)),
            "positives": int(y.sum()),
            "auroc": round(auc, 4),
            "skipped": 0,
        }

    return weights, bias, mean, scale, report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--coswara", type=Path, help="Coswara dataset root")
    parser.add_argument("--icbhi", type=Path, help="ICBHI 2017 final database root")
    parser.add_argument("--manifest", type=Path, help="CSV with path,wheeze,cough,abnormal")
    parser.add_argument("--out", type=Path, default=Path("hear_head.npz"), help="output .npz")
    parser.add_argument("--model-id", default="google/hear-pytorch")
    parser.add_argument("--device", default=None, help="cpu, cuda, or mps")
    parser.add_argument("--seed", type=int, default=1337)
    parser.add_argument("--limit", type=int, default=0, help="debug: only the first N clips")
    arguments = parser.parse_args()

    if not arguments.manifest and not (arguments.coswara or arguments.icbhi):
        parser.error("pass --manifest, or --coswara and/or --icbhi")

    seed_everything(arguments.seed)
    clips = collect(arguments)
    print(f"[hear] {len(clips)} clips from {len({source for _, _, source in clips})} source(s)")

    embedder = HearEmbedder(arguments.model_id, arguments.device)
    embeddings = np.zeros((len(clips), FEATURES), dtype=np.float32)
    labels: list[dict[str, int]] = []
    for index, (clip, label, source) in enumerate(clips):
        embeddings[index] = embedder.embed(clip)
        labels.append(label)
        if (index + 1) % 25 == 0 or index + 1 == len(clips):
            print(f"[hear] embedded {index + 1}/{len(clips)} ({source})")

    weights, bias, mean, scale, report = fit_heads(embeddings, labels, arguments.seed)
    for target, metrics in report.items():
        print(f"[hear] {target}: {json.dumps(metrics, sort_keys=True)}")

    arguments.out.parent.mkdir(parents=True, exist_ok=True)
    np.savez(
        arguments.out,
        weights=weights,
        bias=bias,
        mean=mean,
        scale=scale,
        targets=np.array(TARGETS),
        model_id=np.array(arguments.model_id),
        seed=np.array(arguments.seed),
        clips=np.array(len(clips)),
    )
    print(f"[hear] wrote {arguments.out} ({arguments.out.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
