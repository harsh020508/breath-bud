"""BreathBud HeAR verifier: stateless 2 s wheeze/cough check.

Contract (PRD 11.3):
    POST /verify-audio
    body: raw little-endian float32, exactly 32,000 samples at 16 kHz (128,000 B)
    response: {"wheeze_prob": f, "cough_prob": f, "abnormal_resp_prob": f, "latency_ms": ms}

Privacy rules enforced here:
  * the body is parsed straight from RAM, never written to disk or a temporary file,
  * the numpy buffer is overwritten with zeros in a `finally` block,
  * nothing about the payload is logged or cached.

The service never invents a probability. If `google/hear-pytorch` or the linear
head cannot be loaded it answers 503 with `hear_backend_unavailable`; the PWA
then keeps running on YAMNet alone.
"""

from __future__ import annotations

import hmac
import os
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import FastAPI, Header, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

SAMPLE_RATE = 16_000
SAMPLES = 32_000
PAYLOAD_BYTES = SAMPLES * 4  # 128,000
TARGETS = ("wheeze", "cough", "abnormal")

HERE = Path(__file__).resolve().parent
DEFAULT_HEAD_PATH = HERE / "hear_head.npz"
DEFAULT_MODEL_ID = "google/hear-pytorch"

# Reported to /health so the zero-disk promise is visible to the client.
AUDIO_BYTES_PERSISTED = 0


def validate_audio(raw: bytes, sample_rate: str | None) -> np.ndarray:
    """Return a fresh (32000,) float32 view, or raise a 4xx.

    Accepts exactly one fixed-size payload. Anything else is rejected before the
    model runs, so a malformed clip cannot reach the encoder.
    """
    if sample_rate is not None and sample_rate != str(SAMPLE_RATE):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"x-sample-rate must be {SAMPLE_RATE}",
        )
    if len(raw) != PAYLOAD_BYTES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"body must be exactly {PAYLOAD_BYTES} bytes ({SAMPLES} float32), got {len(raw)}",
        )
    samples = np.frombuffer(raw, dtype="<f4").astype(np.float32, copy=True)
    if samples.shape != (SAMPLES,):
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="bad sample count")
    if not np.isfinite(samples).all():
        samples.fill(0)
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="payload contains NaN or Inf")
    peak = float(np.max(np.abs(samples))) if SAMPLES else 0.0
    if peak > 16.0:
        samples.fill(0)
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="samples are not normalised")
    return samples


def sigmoid(x: np.ndarray) -> np.ndarray:
    """Numerically stable logistic function."""
    out = np.empty_like(x, dtype=np.float64)
    positive = x >= 0
    out[positive] = 1.0 / (1.0 + np.exp(-x[positive]))
    exp_x = np.exp(x[~positive])
    out[~positive] = exp_x / (1.0 + exp_x)
    return out


def apply_head(embedding: np.ndarray, head: dict[str, np.ndarray]) -> np.ndarray:
    """Three independent logistic heads over one (512,) HeAR embedding."""
    x = np.asarray(embedding, dtype=np.float64).reshape(-1)
    weights = np.asarray(head["weights"], dtype=np.float64)
    # Check the rank before indexing shape[1]: a 1-D weights array used to raise
    # IndexError while formatting the error message, turning a clear 503 into a
    # bare 500 from the endpoint.
    if weights.ndim != 2:
        raise ValueError(f"head weights must be 2-D, got {weights.ndim}-D")
    if weights.shape[1] != x.shape[0]:
        raise ValueError(f"head wants {weights.shape[1]} features, embedding has {x.shape[0]}")
    if "mean" in head and "scale" in head:
        mean = np.asarray(head["mean"], dtype=np.float64)
        scale = np.asarray(head["scale"], dtype=np.float64)
        x = (x - mean) / np.where(np.abs(scale) < 1e-8, 1.0, scale)
    logits = weights @ x + np.asarray(head["bias"], dtype=np.float64)
    return sigmoid(logits)


class HearBackend:
    """Lazy `google/hear-pytorch` + linear head holder.

    `mode` is `auto` (load on first request) or `unavailable` (never load). Any
    load error becomes `available = False` with the reason kept for /health; the
    endpoint then returns 503 rather than a placeholder score.
    """

    def __init__(self, mode: str | None = None) -> None:
        self.mode = (mode or os.environ.get("HEAR_BACKEND", "auto")).strip().lower()
        self.model_id = os.environ.get("HEAR_MODEL_ID", DEFAULT_MODEL_ID)
        self.head_path = Path(os.environ.get("HEAR_HEAD_PATH", str(DEFAULT_HEAD_PATH)))
        self.available = False
        self.reason = "not loaded yet"
        self._model: Any = None
        self._torch: Any = None
        self._head: dict[str, np.ndarray] | None = None

    def load(self) -> None:
        if self.available:
            return
        if self.mode == "unavailable":
            self.reason = "HEAR_BACKEND=unavailable"
            return
        try:
            import torch  # type: ignore[import-not-found]
            from transformers import AutoModel  # type: ignore[import-not-found]

            model = AutoModel.from_pretrained(self.model_id, trust_remote_code=True)
            model.eval()
            with np.load(self.head_path, allow_pickle=False) as npz:
                head = {key: np.asarray(npz[key]) for key in npz.files}
            if "weights" not in head or "bias" not in head:
                raise ValueError("hear_head.npz is missing weights/bias")
            self._torch = torch
            self._model = model
            self._head = head
            self.available = True
            self.reason = f"loaded {self.model_id}"
        except Exception as exc:  # noqa: BLE001 - any load failure is a clean degradation
            self.available = False
            self.reason = f"{type(exc).__name__}: {exc}"

    def embedding(self, samples: np.ndarray) -> np.ndarray:
        if not self.available or self._model is None or self._torch is None:
            raise RuntimeError("HeAR backend is not available")
        torch = self._torch
        with torch.no_grad():
            tensor = torch.from_numpy(samples.astype(np.float32, copy=False)).reshape(1, -1)
            out = self._model(tensor)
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
        if emb.size < 512:
            raise ValueError(f"model returned {emb.size} features, expected >=512")
        return emb[:512]

    def verify(self, samples: np.ndarray) -> dict[str, float]:
        self.load()
        if not self.available or self._head is None:
            raise RuntimeError(self.reason)
        probs = apply_head(self.embedding(samples), self._head)
        return {f"{name}_prob": float(np.clip(probs[i], 0.0, 1.0)) for i, name in enumerate(TARGETS)}


def _allowed_origins() -> list[str]:
    raw = os.environ.get("HEAR_ALLOW_ORIGINS", "*").strip()
    if not raw or raw == "*":
        return ["*"]
    return [part.strip() for part in raw.split(",") if part.strip()]


def create_app(backend: HearBackend | None = None) -> FastAPI:
    service = backend or HearBackend()
    app = FastAPI(title="BreathBud HeAR verifier", version="1.0.2", docs_url=None, redoc_url=None)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=_allowed_origins(),
        allow_methods=["POST", "GET", "OPTIONS"],
        allow_headers=["content-type", "x-sample-rate", "x-samples", "x-breathbud-stage", "x-hear-token"],
        max_age=86400,
        allow_credentials=False,
    )

    @app.get("/health")
    def health() -> JSONResponse:
        return JSONResponse(
            {
                "status": "ok",
                "backend": "hear-pytorch" if service.available else "unavailable",
                "mode": service.mode,
                "model": service.model_id,
                "reason": service.reason,
                "sample_rate": SAMPLE_RATE,
                "samples": SAMPLES,
                "payload_bytes": PAYLOAD_BYTES,
                "audio_persisted_bytes": AUDIO_BYTES_PERSISTED,
                "token_required": bool(os.environ.get("HEAR_SHARED_SECRET", "").strip()),
            }
        )

    @app.post("/verify-audio")
    async def verify_audio(
        request: Request,
        x_sample_rate: str | None = Header(default=None, alias="x-sample-rate"),
        x_samples: str | None = Header(default=None, alias="x-samples"),
        x_hear_token: str | None = Header(default=None, alias="x-hear-token"),
    ) -> JSONResponse:
        import time

        # Optional shared-secret gate (default off). When HEAR_SHARED_SECRET is
        # set, clients must send the same value in X-Hear-Token.
        secret = os.environ.get("HEAR_SHARED_SECRET", "").strip()
        if secret:
            supplied = (x_hear_token or "").strip()
            if not supplied or not hmac.compare_digest(supplied, secret):
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="invalid or missing X-Hear-Token",
                )
        started = time.perf_counter()
        length = request.headers.get("content-length")
        if length is not None and length.isdigit() and int(length) > PAYLOAD_BYTES:
            raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="clip too large")
        if x_samples is not None and x_samples != str(SAMPLES):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"x-samples must be {SAMPLES}",
            )

        raw = await request.body()
        samples = validate_audio(raw, x_sample_rate)
        # Drop the request's own copy; the validated array is the only survivor.
        del raw
        try:
            probs = service.verify(samples)
        except RuntimeError as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={"error": "hear_backend_unavailable", "reason": str(exc)},
            ) from exc
        except Exception as exc:  # noqa: BLE001 - never leak an audio buffer through a traceback
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail={"error": "hear_inference_failed", "reason": type(exc).__name__},
            ) from exc
        finally:
            # The volatile guarantee: overwrite the only buffer, then let it die.
            samples.fill(0)

        probs["latency_ms"] = round((time.perf_counter() - started) * 1000.0, 2)
        return JSONResponse(probs, headers={"cache-control": "no-store"})

    return app


app = create_app()
