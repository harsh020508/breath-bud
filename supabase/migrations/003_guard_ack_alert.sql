-- Migration 003: ensure existing databases guard `ack_alert` on active alerts
-- and clear any stale pre-existing acknowledgement on idle sessions.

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
   where pair_code = p_pair_code
     and active_alert_id is not null;
$$;

update public.caregiver_sessions
   set alert_acked_at = null,
       alert_acked_by = null
 where active_alert_id is null
   and alert_acked_at is not null;
