-- Stage 5 follow-up: a family needs seven nights under one report link.
--
-- The first draft made `overnight_summaries.share_token` UNIQUE, which meant a
-- persistent household share token could only ever save one night. The token is
-- a capability for the report RPC, not a per-night identifier.
--
-- Safe to run on an existing project: both statements are idempotent.

alter table public.overnight_summaries
  drop constraint if exists overnight_summaries_share_token_key;

create unique index if not exists overnight_summaries_session_idx
  on public.overnight_summaries (session_id);
