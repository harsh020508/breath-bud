# BreathBud relay (Cloudflare Workers free tier)

A stateless fan-out point for a Tier 3 escalation. It receives one small JSON
packet, validates it, and sends it to Web Push, `ntfy.sh` and Telegram. It never
stores, logs or echoes the body, and the only binary it accepts is a PNG with a
valid magic-byte header.

## Routes

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness probe. |
| `POST` | `/api/escalate` | Validate + fan out one Tier 3 packet. JSON, <= 256 KB. |
| `POST` | `/api/push/test` | Send one Web Push test message to a subscription. |

## Deploy

```bash
npm install
npx wrangler deploy
```

Set the secrets (never commit real values):

```bash
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT          # e.g. mailto:you@example.com
# Optional server-side fallbacks used when the browser omits a channel:
npx wrangler secret put NTFY_TOPIC
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
```

`ALLOWED_ORIGIN` and `MAX_ALERTS_PER_HOUR` live in `wrangler.toml`.

Generate a VAPID pair once (any P-256 tool, or `npx web-push generate-vapid-keys`):

- private key: 32-byte scalar, base64url → `VAPID_PRIVATE_KEY`
- public key: 65-byte uncompressed point, base64url → `VAPID_PUBLIC_KEY` and
  `VITE_VAPID_PUBLIC_KEY` in the web app

## Local checks

```bash
npx tsc --noEmit
npx vitest run
```

36 tests cover payload validation, PNG magic bytes, ntfy formatting, Telegram,
rate limits, RFC 8291 encryption and a real multi-record decrypt.

## Privacy boundary

- No audio field exists in the type system. `audio`, `pcm`, `samples`,
  `waveform_samples`, `audio_b64` and `recording` are rejected by name.
- The PNG must start with `89 50 4E 47 0D 0A 1A 0A` and be <= 192 KB.
- The response contains channel names and status codes only, never the payload.
- Burst safety is an in-memory per-isolate window (10 alerts/hour per pair code,
  6 push tests/hour per push host) because a free Worker has no KV binding here.
