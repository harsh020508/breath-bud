# BreathBud Supabase ($0 tier)

Stage 5 uses Supabase for two things only:

1. **Live scalar telemetry** on Realtime broadcast channel `breathbud:<pair_code>`.
2. **Scalar persistence**: a 10 s heartbeat, anonymous calibration aggregates and
   one overnight summary row per night.

There is no audio, no waveform blob, and no clinical recording in any table. The
only image that ever leaves the browser is the 30 s waveform PNG sent to the
Cloudflare Worker on a Tier 3 escalation.

## 1. Create the project

1. Sign in at <https://supabase.com> and create a free project (Region closest to
   the bedroom; the free tier pauses after 7 days of inactivity, which is fine
   for a nightly device).
2. Open **SQL Editor** and run [`migrations/001_init.sql`](migrations/001_init.sql), [`migrations/002_relax_share_token.sql`](migrations/002_relax_share_token.sql), and [`migrations/003_guard_ack_alert.sql`](migrations/003_guard_ack_alert.sql) in order.
   If you prefer the CLI:

   ```bash
   npm i -g supabase
   supabase login
   supabase link --project-ref <your-project-ref>
   supabase db push
   ```

3. In **Project Settings → API** copy:
   - `Project URL` → `VITE_SUPABASE_URL`
   - `anon public` key → `VITE_SUPABASE_ANON_KEY`

The anon key is safe to ship. Row-Level Security is what protects the rows: a
request must carry `x-pair-code: <the 128-bit code>` and may only see the row
with that exact code. There is no policy that permits listing.

## 2. Wire the PWA

Create `web/.env.local`:

```bash
VITE_SUPABASE_URL=https://<project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<anon-key>
VITE_WORKER_URL=https://breathbud-relay.<account>.workers.dev
VITE_NTFY_SERVER=https://ntfy.sh
# Public half of the VAPID key pair; required only for Web Push.
VITE_VAPID_PUBLIC_KEY=<65-byte-uncompressed-P-256-point-in-base64url>
# Optional: Tier 2 HeAR endpoint from Stage 4
VITE_HEAR_ENDPOINT=
```

`VITE_WORKER_URL` is optional. With it unset, the PWA still works: Tier 1 TTS
and Tier 2 siren are local, and Tier 3 falls back to a direct browser `ntfy.sh`
POST for Caregiver #1. With `VITE_SUPABASE_URL` unset, the Watch and Report
routes explain that the cloud relay is not configured; the bedside app keeps
monitoring and stores a 7-day scalar history in `localStorage`.

## 3. Verify RLS by hand

From a terminal, the header must match or the result is empty:

```bash
curl -s "$VITE_SUPABASE_URL/rest/v1/caregiver_sessions?select=pair_code" \
  -H "apikey: $VITE_SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $VITE_SUPABASE_ANON_KEY" \
  -H "x-pair-code: wrong-code-but-valid-shape-xxxx"

# Expected: []
```

Without the header it is also `[]`, never another family's row.

## 4. Free-tier limits

| Resource | Free allowance | BreathBud use |
| --- | --- | --- |
| Database | 500 MB | ~1 row/night + 1 heartbeat row/session |
| Realtime | 200 concurrent, 2M messages/month | 1 msg/s while a caregiver is watching |
| Egress | 5 GB/month | ~2.8 MB/night of scalar JSON |
| Auth | not used | pair_code is the capability token |

The heartbeat is throttled to one upsert per 10 s, telemetry is broadcast at
1 Hz only while a session runs, and summaries are one small row per night.

## 5. Rotating a code

Settings → **Caregivers & alerts → Rotate pair code**. The old row becomes
unreachable because the device writes the new `pair_code`; delete the old row in
the Supabase table editor if you want it gone immediately.
