# BreathBud HeAR verifier

Stateless FastAPI service that runs `google/hear-pytorch` plus a linear head
trained on Coswara + ICBHI 2017, and returns three probabilities for one 2 s
clip. It is Tier 2 only: the PWA calls it after local YAMNet flags a wheeze,
cough burst or gasp, at most once every 15 s.

## Contract

`POST /verify-audio`

| Header | Value |
| --- | --- |
| `content-type` | `application/octet-stream` |
| `x-sample-rate` | `16000` (optional, validated if present) |
| `x-samples` | `32000` (optional, validated if present) |
| body | exactly **128,000 bytes** of little-endian float32 (`32,000` samples, 2 s, 16 kHz mono) |

```json
{ "wheeze_prob": 0.87, "cough_prob": 0.12, "abnormal_resp_prob": 0.91, "latency_ms": 68.4 }
```

`GET /health` returns the backend state and `audio_persisted_bytes: 0`.

If torch, transformers or `hear_head.npz` are missing, `/health` says
`"backend": "unavailable"` and `/verify-audio` answers **503**
`{"detail": {"error": "hear_backend_unavailable", ...}}`. The service never
returns a placeholder probability; the PWA keeps running on YAMNet alone.

## Privacy

* The request body is parsed in RAM. No temp file, no disk write, no logging of
  payloads, no cache.
* The validated numpy buffer is overwritten with zeros in a `finally` block
  before the response is built.
* Run with `uvicorn ... --no-access-log` (the Dockerfile already does).
* CORS defaults to `*` so the static PWA can call a Space. Set
  `HEAR_ALLOW_ORIGINS=https://your-app.pages.dev` in production.

## Train the head

```bash
python ../ml-offline/train_hear_head.py \
  --coswara /data/coswara \
  --icbhi /data/ICBHI_final_database \
  --out hear_head.npz
```

The script writes `weights` `(3, 512)`, `bias` `(3,)`, `mean`, `scale` and the
target names. It refuses to run with zero clips, so a head always comes from real
recordings. See its `--help` for the manifest format and dataset layout.

## Run locally

```bash
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt      # Windows
.venv/bin/pip install -r requirements.txt          # macOS / Linux
HEAR_BACKEND=unavailable .venv/Scripts/python -m uvicorn app:app --port 7860 --no-access-log
```

Smoke test without the model:

```bash
curl -s http://127.0.0.1:7860/health
curl -s -X POST http://127.0.0.1:7860/verify-audio \
  -H 'content-type: application/octet-stream' \
  --data-binary @clip.raw
```

Tests (no torch needed):

```bash
python -m pytest test_service.py
```

## Deploy

Docker/HF Spaces:

```bash
docker build -t breathbud-hear .
docker run --rm -p 7860:7860 breathbud-hear
```

Point the PWA at it with `VITE_HEAR_ENDPOINT=https://<space>.hf.space/verify-audio`
at build time. The client has a 2.5 s timeout, a 15 s anomaly cooldown and opens
its circuit breaker after two consecutive failures, so an offline Space degrades
to YAMNet-only within seconds.

## Model terms

`google/hear-pytorch` is distributed under the HAI-DEF terms; review them before
any commercial deployment. Coswara and ICBHI 2017 each carry their own research
licences; do not redistribute the datasets from this repository.
