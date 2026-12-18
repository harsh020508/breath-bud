"""Tests for the BreathBud HeAR verifier.

These run without torch or the model: the unavailable backend is the honest
default path, and the paid/GPU path is only exercised inside Docker/HF Spaces.
"""

from __future__ import annotations

import re
from pathlib import Path

import numpy as np
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import app as service

SERVICE_DIR = Path(__file__).resolve().parent
PAYLOAD = b"\x00\x00\x00\x00" * service.SAMPLES


def client_for_unavailable() -> TestClient:
    return TestClient(service.create_app(service.HearBackend(mode="unavailable")))


def test_health_reports_unavailable_and_zero_bytes() -> None:
    client = client_for_unavailable()
    body = client.get("/health").json()
    assert body["status"] == "ok"
    assert body["backend"] == "unavailable"
    assert body["audio_persisted_bytes"] == 0
    assert body["samples"] == 32_000
    assert body["payload_bytes"] == 128_000


def test_payload_must_be_exactly_128kb() -> None:
    with pytest.raises(HTTPException) as err:
        service.validate_audio(b"\x00" * 1000, "16000")
    assert err.value.status_code == 422
    with pytest.raises(HTTPException):
        service.validate_audio(PAYLOAD + b"\x00" * 4, "16000")

    samples = service.validate_audio(PAYLOAD, "16000")
    assert samples.shape == (32_000,)
    assert samples.dtype == np.float32
    assert not samples.any()


def test_sample_rate_header_is_enforced() -> None:
    with pytest.raises(HTTPException) as err:
        service.validate_audio(PAYLOAD, "48000")
    assert err.value.status_code == 422


def test_non_finite_and_unormalised_audio_are_rejected() -> None:
    bad = np.zeros(32_000, dtype="<f4")
    bad[17] = np.nan
    with pytest.raises(HTTPException):
        service.validate_audio(bad.tobytes(), "16000")

    loud = np.full(32_000, 99.0, dtype="<f4")
    with pytest.raises(HTTPException):
        service.validate_audio(loud.tobytes(), "16000")


def test_verify_audio_refuses_to_invent_scores() -> None:
    client = client_for_unavailable()
    res = client.post(
        "/verify-audio",
        content=PAYLOAD,
        headers={"content-type": "application/octet-stream", "x-sample-rate": "16000", "x-samples": "32000"},
    )
    assert res.status_code == 503
    detail = res.json()["detail"]
    assert detail["error"] == "hear_backend_unavailable"
    assert "wheeze_prob" not in res.text
    assert res.headers.get("content-length") is not None


def test_verify_audio_rejects_a_short_clip() -> None:
    client = client_for_unavailable()
    res = client.post(
        "/verify-audio",
        content=b"\x00" * 4096,
        headers={"content-type": "application/octet-stream", "x-sample-rate": "16000"},
    )
    assert res.status_code == 422


def test_shared_secret_gate_is_optional_and_enforced_when_set(monkeypatch) -> None:
    client = client_for_unavailable()
    headers = {
        "content-type": "application/octet-stream",
        "x-sample-rate": "16000",
        "x-samples": "32000",
    }
    monkeypatch.delenv("HEAR_SHARED_SECRET", raising=False)
    res = client.post("/verify-audio", content=PAYLOAD, headers=headers)
    assert res.status_code == 503  # gate off: reaches the unavailable backend

    monkeypatch.setenv("HEAR_SHARED_SECRET", "s3cret-token")
    res = client.post("/verify-audio", content=PAYLOAD, headers=headers)
    assert res.status_code == 401
    res = client.post(
        "/verify-audio",
        content=PAYLOAD,
        headers={**headers, "x-hear-token": "wrong"},
    )
    assert res.status_code == 401
    res = client.post(
        "/verify-audio",
        content=PAYLOAD,
        headers={**headers, "x-hear-token": "s3cret-token"},
    )
    assert res.status_code == 503
    assert client.get("/health").json()["token_required"] is True


def test_cors_preflight_is_allowed() -> None:
    client = client_for_unavailable()
    res = client.options(
        "/verify-audio",
        headers={"Origin": "https://breathbud.pages.dev", "Access-Control-Request-Method": "POST"},
    )
    assert res.status_code in (200, 204)
    assert "access-control-allow-origin" in {k.lower() for k in res.headers}


def test_sigmoid_and_linear_head_are_exact() -> None:
    z = np.array([-2.0, 0.0, 2.0])
    p = service.sigmoid(z)
    assert p[1] == pytest.approx(0.5)
    assert p[0] < p[1] < p[2]
    assert np.all((p > 0) & (p < 1))

    weights = np.zeros((3, 4))
    weights[0, 0] = 1.0
    weights[1, 1] = 1.0
    weights[2, 2] = 2.0
    head = {"weights": weights, "bias": np.zeros(3)}
    probs = service.apply_head(np.array([0.0, 0.0, 0.0, 1.0]), head)
    np.testing.assert_allclose(probs, [0.5, 0.5, 0.5], atol=1e-12)

    probs = service.apply_head(np.array([2.0, 0.0, 0.0, 0.0]), head)
    assert probs[0] > 0.88 and probs[1] == pytest.approx(0.5)


def test_apply_head_reports_a_malformed_head_cleanly() -> None:
    # A 1-D weights array used to raise IndexError while building the error
    # message, so the endpoint answered 500 instead of the intended ValueError.
    with pytest.raises(ValueError, match="2-D"):
        service.apply_head(np.zeros(4), {"weights": np.zeros(4), "bias": np.zeros(3)})
    with pytest.raises(ValueError, match="wants 5 features"):
        service.apply_head(np.zeros(4), {"weights": np.zeros((3, 5)), "bias": np.zeros(3)})


def test_service_source_never_writes_audio_to_disk() -> None:
    source = (SERVICE_DIR / "app.py").read_text(encoding="utf-8")
    for pattern in (r"\bopen\(", r"\.write_bytes\(", r"\.write_text\(", r"\btempfile\.", r"\blogging\."):
        assert re.search(pattern, source) is None, f"service must not use {pattern}"
    assert "samples.fill(0)" in source
    assert "allow_pickle=False" in source
