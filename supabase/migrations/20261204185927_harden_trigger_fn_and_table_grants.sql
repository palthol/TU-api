-- Harden capture_session_cancelled_event() and strip leftover client-role table grants.
-- Timestamp sorts after the 20261201234413/234416/234420/234424 rename set.
-- No RLS policies. No default-privilege changes. Not applied to production from this change.

-- Empty search_path is safe: the body only uses public.event_ledger and pg_catalog builtins.
create or replace function public.capture_session_cancelled_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.cancelled_at is null and new.cancelled_at is not null then
    insert into public.event_ledger (
      event_name,
      event_category,
      entity_type,
      entity_id,
      actor_type,
      source_system,
      reason_code,
      payload_before,
      payload_after,
      payload_meta
    )
    values (
      'session.cancelled',
      'system',
      'session',
      new.id,
      'service',
      'cancel_session',
      'manual_cancellation',
      pg_catalog.to_jsonb(old),
      pg_catalog.to_jsonb(new),
      pg_catalog.jsonb_build_object('table', 'sessions', 'captured_via', 'session_cancel')
    );
  end if;

  return new;
end;
$$;

comment on function public.capture_session_cancelled_event() is
  'Append one session.cancelled event_ledger row when cancelled_at transitions from null. Repeats do not insert. Empty search_path; client roles cannot execute.';

alter function public.capture_session_cancelled_event() set search_path = '';
revoke execute on function public.capture_session_cancelled_event() from public, anon, authenticated;
-- PUBLIC execute was the service_role grant; restore it so service_role access is unchanged.
grant execute on function public.capture_session_cancelled_event() to service_role;

revoke all on table public.staff_users, public.payment_processor_events, public.payment_processor_refs from anon, authenticated;
revoke all on table public.billing_obligations, public.billing_obligation_participants from anon, authenticated;

-- MAINTAIN exists on PostgreSQL 17 (local Supabase / CI). Parse it dynamically so
-- PostgreSQL 16 runners (PGlite / apt) can still apply this migration.
do $revoke$
begin
  execute 'revoke truncate, references, trigger, maintain on all tables in schema public from anon, authenticated';
exception
  when others then
    if sqlerrm ilike '%maintain%' then
      execute 'revoke truncate, references, trigger on all tables in schema public from anon, authenticated';
    else
      raise;
    end if;
end
$revoke$;
