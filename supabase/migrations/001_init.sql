-- BreathBud Stage 5 schema and Row-Level Security.
--
-- Threat model (PRD 11.4):
--   * pair_code is a 128-bit+ URL-safe token generated on the patient device.
--   * anon clients may only read/write rows whose pair_code exactly matches the
--     x-pair-code request header. They cannot list, count or enumerate rows.
--   * device_calibrations accepts anonymous inserts but exposes only aggregate
--     rows through a view/RPC (no row-level reads, no user-agent text).
--   * overnight_summaries are scalar-only. There is no audio column anywhere.
--
-- Run with: supabase db push   (or paste into the Supabase SQL editor)

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. Anonymous crowd-sourced startup calibration stats
-- ---------------------------------------------------------------------------

create table if not exists public.device_calibrations (
  id uuid primary key default gen_random_uuid(),
  device_model text not null check (char_length(device_model) between 1 and 120),
  user_agent_hash text not null check (user_agent_hash ~ '^[0-9a-f]{64}$'),
  os text not null check (char_length(os) between 1 and 40),
  client_type text not null check (client_type in ('pwa_chrome', 'pwa_safari', 'pwa_firefox', 'pwa_edge', 'android_oboe')),
  sample_rate integer not null check (sample_rate between 8000 and 192000),
  optimal_mode text not null check (optimal_mode in ('lucky_chirp', 'white_noise')),
  peak_low_khz double precision not null check (peak_low_khz between 0 and 48),
  peak_high_khz double precision not null check (peak_high_khz between 0 and 48),
  snr_db double precision not null check (snr_db between -60 and 120),
  created_at timestamptz not null default now(),
  constraint peak_band_order check (peak_high_khz >= peak_low_khz)
);

create index if not exists device_calibrations_lookup_idx
  on public.device_calibrations (device_model, client_type, created_at desc);

alter table public.device_calibrations enable row level security;

-- Anonymous insert is allowed; direct SELECT is not. Aggregates go through the
-- view/RPC below so no individual device can be re-identified.
drop policy if exists device_calibrations_insert on public.device_calibrations;
create policy device_calibrations_insert
  on public.device_calibrations
  for insert
  to anon, authenticated
  with check (true);

revoke select, update, delete on public.device_calibrations from anon, authenticated;
grant insert on public.device_calibrations to anon, authenticated;

-- Aggregated presets only. A bucket needs at least 3 rows, so a new device
-- cannot use this view to learn anything about a single household.
create or replace view public.device_calibration_presets
with (security_invoker = false) as
select
  device_model,
  client_type,
  optimal_mode,
  count(*)::integer as samples,
  round(avg(snr_db)::numeric, 2)::double precision as avg_snr_db,
  percentile_cont(0.5) within group (order by peak_low_khz)::double precision as median_low_khz,
  percentile_cont(0.5) within group (order by peak_high_khz)::double precision as median_high_khz
from public.device_calibrations
where created_at > now() - interval '180 days'
group by device_model, client_type, optimal_mode
having count(*) >= 3;

grant select on public.device_calibration_presets to anon, authenticated;

create or replace function public.calibration_hint(p_device_model text, p_client_type text)
returns table (
  optimal_mode text,
  avg_snr_db double precision,
  median_low_khz double precision,
  median_high_khz double precision,
  samples integer
)
language sql
security definer
set search_path = public
stable
as $$
  select
    optimal_mode,
    round(avg(snr_db)::numeric, 2)::double precision,
    percentile_cont(0.5) within group (order by peak_low_khz)::double precision,
    percentile_cont(0.5) within group (order by peak_high_khz)::double precision,
    count(*)::integer
  from public.device_calibrations
  where device_model = p_device_model
    and client_type = p_client_type
    and created_at > now() - interval '180 days'
  group by optimal_mode
  having count(*) >= 3
  order by avg(snr_db) desc
  limit 5;
$$;

revoke all on function public.calibration_hint(text, text) from public;
grant execute on function public.calibration_hint(text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Live caregiver session (one row per pair_code)
-- ---------------------------------------------------------------------------

create table if not exists public.caregiver_sessions (
  pair_code text primary key check (pair_code ~ '^[A-Za-z0-9_-]{22,64}$'),
  session_id uuid not null default gen_random_uuid(),
  status text not null default 'MONITORING'
    check (status in ('CALIBRATING', 'MONITORING', 'MOTION_PAUSE', 'BED_EMPTY', 'SENSOR_FAULT', 'TIERED_ESCALATION', 'OFFLINE')),
  patient_profile jsonb not null default '{}'::jsonb,
  address_text text check (address_text is null or char_length(address_text) <= 240),
  patient_phone text check (patient_phone is null or patient_phone ~ '^[0-9+() -]{3,32}$'),
  last_heartbeat_ts timestamptz not null default now(),
  latest_telemetry_json jsonb,
  active_alert_id uuid,
  alert_acked_at timestamptz,
  alert_acked_by text,
  push_subscriptions jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists caregiver_sessions_heartbeat_idx
  on public.caregiver_sessions (last_heartbeat_ts desc);

alter table public.caregiver_sessions enable row level security;

-- The exact pair_code must be supplied in the x-pair-code header. A missing or
-- different header yields '' and matches nothing, so enumeration returns zero
-- rows rather than an error that leaks existence.
drop policy if exists caregiver_sessions_pair_code on public.caregiver_sessions;
create policy caregiver_sessions_pair_code
  on public.caregiver_sessions
  for all
  to anon, authenticated
  using (pair_code = coalesce(current_setting('request.headers', true)::jsonb ->> 'x-pair-code', ''))
  with check (pair_code = coalesce(current_setting('request.headers', true)::jsonb ->> 'x-pair-code', ''));

grant select, insert, update on public.caregiver_sessions to anon, authenticated;

-- Explicit acknowledgement by a caregiver or the bedside user. SECURITY DEFINER
-- so the caregiver only needs the 128-bit code, never a Supabase account.
create or replace function public.ack_alert(p_pair_code text, p_acked_by text default 'caregiver')
returns void
language sql
security definer
set search_path = public
as $$
  update public.caregiver_sessions
     set alert_acked_at = now(),
         alert_acked_by = left(coalesce(p_acked_by, 'caregiver'), 80),
         updated_at = now()
   -- Only an alert that is still active can be acknowledged. Without this a late
   -- tap from last night stamps `alert_acked_at` on a cleared row, and the next
   -- poller can mistake that stale timestamp for an acknowledgement.
   where pair_code = p_pair_code
     and active_alert_id is not null;
$$;

revoke all on function public.ack_alert(text, text) from public;
grant execute on function public.ack_alert(text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Scalar-only overnight summaries + 7-day doctor report
-- ---------------------------------------------------------------------------

create table if not exists public.overnight_summaries (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null,
  pair_code text not null references public.caregiver_sessions (pair_code) on delete cascade,
  -- The share token is a household capability, not a per-night secret: every
  -- night for the same family shares it, so the report RPC can return 7 rows.
  share_token text not null check (share_token ~ '^[A-Za-z0-9_-]{22,64}$'),
  start_ts timestamptz not null,
  end_ts timestamptz not null,
  min_bpm double precision,
  avg_bpm double precision,
  max_bpm double precision,
  apnea_count integer not null default 0 check (apnea_count >= 0),
  osa_count integer not null default 0 check (osa_count >= 0),
  cough_count integer not null default 0 check (cough_count >= 0),
  wheeze_count integer not null default 0 check (wheeze_count >= 0),
  bed_exits integer not null default 0 check (bed_exits >= 0),
  avg_sqi double precision,
  created_at timestamptz not null default now(),
  constraint summary_window check (end_ts >= start_ts),
  constraint summary_no_audio check (true) -- documentation: no audio/blob columns exist
);

create index if not exists overnight_summaries_pair_idx
  on public.overnight_summaries (pair_code, start_ts desc);
create index if not exists overnight_summaries_share_idx
  on public.overnight_summaries (share_token, start_ts desc);
-- One summary per night, so an accidental re-finish cannot double-count a night.
create unique index if not exists overnight_summaries_session_idx
  on public.overnight_summaries (session_id);

alter table public.overnight_summaries enable row level security;

drop policy if exists overnight_summaries_pair_code on public.overnight_summaries;
create policy overnight_summaries_pair_code
  on public.overnight_summaries
  for all
  to anon, authenticated
  using (pair_code = coalesce(current_setting('request.headers', true)::jsonb ->> 'x-pair-code', ''))
  with check (pair_code = coalesce(current_setting('request.headers', true)::jsonb ->> 'x-pair-code', ''));

grant select, insert, update on public.overnight_summaries to anon, authenticated;

-- The doctor report is read by an unguessable 128-bit share_token, not by
-- pair_code. Only the five scalar columns below are returned.
create or replace function public.report_by_share_token(p_share_token text)
returns table (
  start_ts timestamptz,
  end_ts timestamptz,
  min_bpm double precision,
  avg_bpm double precision,
  max_bpm double precision,
  apnea_count integer,
  osa_count integer,
  cough_count integer,
  wheeze_count integer,
  bed_exits integer,
  avg_sqi double precision
)
language sql
security definer
set search_path = public
stable
as $$
  select
    start_ts, end_ts, min_bpm, avg_bpm, max_bpm,
    apnea_count, osa_count, cough_count, wheeze_count, bed_exits, avg_sqi
  from public.overnight_summaries
  where share_token = p_share_token
  order by start_ts desc
  limit 7;
$$;

revoke all on function public.report_by_share_token(text) from public;
grant execute on function public.report_by_share_token(text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. Realtime
-- ---------------------------------------------------------------------------
-- The live view primarily uses public broadcast channels named
-- breathbud:<pair_code> (the pair_code is the capability). The publication entry
-- below additionally lets a client opt into postgres_changes on its own row.

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'caregiver_sessions'
     ) then
    alter publication supabase_realtime add table public.caregiver_sessions;
  end if;
end
$$;

-- Keep updated_at honest for heartbeat upserts.
create or replace function public.touch_caregiver_session()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists caregiver_sessions_touch on public.caregiver_sessions;
create trigger caregiver_sessions_touch
  before update on public.caregiver_sessions
  for each row execute function public.touch_caregiver_session();
