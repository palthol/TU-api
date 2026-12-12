begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

select ok(
  not has_function_privilege(
    'anon',
    'public.capture_session_cancelled_event()',
    'execute'
  ),
  'anonymous cannot execute capture_session_cancelled_event'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.capture_session_cancelled_event()',
    'execute'
  ),
  'authenticated cannot execute capture_session_cancelled_event'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.capture_session_cancelled_event()',
    'execute'
  ),
  'service_role can execute capture_session_cancelled_event'
);
select ok(
  has_function_privilege('service_role', 'public.cancel_session(uuid)', 'execute'),
  'service_role can still cancel sessions'
);

select ok(
  (
    select option_value
    from pg_options_to_table((
      select proconfig
      from pg_proc
      where oid = 'public.capture_session_cancelled_event()'::regprocedure
    ))
    where option_name = 'search_path'
  ) in ('', '""'),
  'capture_session_cancelled_event has empty search_path'
);

select ok(not has_table_privilege('anon', 'public.staff_users', 'SELECT'), 'anon cannot select staff_users');
select ok(not has_table_privilege('anon', 'public.staff_users', 'INSERT'), 'anon cannot insert staff_users');
select ok(not has_table_privilege('anon', 'public.staff_users', 'UPDATE'), 'anon cannot update staff_users');
select ok(not has_table_privilege('anon', 'public.staff_users', 'DELETE'), 'anon cannot delete staff_users');
select ok(not has_table_privilege('authenticated', 'public.staff_users', 'SELECT'), 'authenticated cannot select staff_users');
select ok(not has_table_privilege('authenticated', 'public.staff_users', 'INSERT'), 'authenticated cannot insert staff_users');
select ok(not has_table_privilege('authenticated', 'public.staff_users', 'UPDATE'), 'authenticated cannot update staff_users');
select ok(not has_table_privilege('authenticated', 'public.staff_users', 'DELETE'), 'authenticated cannot delete staff_users');

select ok(not has_table_privilege('anon', 'public.payment_processor_events', 'SELECT'), 'anon cannot select payment_processor_events');
select ok(not has_table_privilege('anon', 'public.payment_processor_events', 'INSERT'), 'anon cannot insert payment_processor_events');
select ok(not has_table_privilege('anon', 'public.payment_processor_events', 'UPDATE'), 'anon cannot update payment_processor_events');
select ok(not has_table_privilege('anon', 'public.payment_processor_events', 'DELETE'), 'anon cannot delete payment_processor_events');
select ok(not has_table_privilege('authenticated', 'public.payment_processor_events', 'SELECT'), 'authenticated cannot select payment_processor_events');
select ok(not has_table_privilege('authenticated', 'public.payment_processor_events', 'INSERT'), 'authenticated cannot insert payment_processor_events');
select ok(not has_table_privilege('authenticated', 'public.payment_processor_events', 'UPDATE'), 'authenticated cannot update payment_processor_events');
select ok(not has_table_privilege('authenticated', 'public.payment_processor_events', 'DELETE'), 'authenticated cannot delete payment_processor_events');

select ok(not has_table_privilege('anon', 'public.payment_processor_refs', 'SELECT'), 'anon cannot select payment_processor_refs');
select ok(not has_table_privilege('anon', 'public.payment_processor_refs', 'INSERT'), 'anon cannot insert payment_processor_refs');
select ok(not has_table_privilege('anon', 'public.payment_processor_refs', 'UPDATE'), 'anon cannot update payment_processor_refs');
select ok(not has_table_privilege('anon', 'public.payment_processor_refs', 'DELETE'), 'anon cannot delete payment_processor_refs');
select ok(not has_table_privilege('authenticated', 'public.payment_processor_refs', 'SELECT'), 'authenticated cannot select payment_processor_refs');
select ok(not has_table_privilege('authenticated', 'public.payment_processor_refs', 'INSERT'), 'authenticated cannot insert payment_processor_refs');
select ok(not has_table_privilege('authenticated', 'public.payment_processor_refs', 'UPDATE'), 'authenticated cannot update payment_processor_refs');
select ok(not has_table_privilege('authenticated', 'public.payment_processor_refs', 'DELETE'), 'authenticated cannot delete payment_processor_refs');

select ok(has_table_privilege('service_role', 'public.staff_users', 'SELECT'), 'service_role can select staff_users');
select ok(has_table_privilege('service_role', 'public.staff_users', 'INSERT'), 'service_role can insert staff_users');
select ok(has_table_privilege('service_role', 'public.staff_users', 'UPDATE'), 'service_role can update staff_users');
select ok(has_table_privilege('service_role', 'public.payment_processor_events', 'SELECT'), 'service_role can select payment_processor_events');
select ok(has_table_privilege('service_role', 'public.payment_processor_events', 'INSERT'), 'service_role can insert payment_processor_events');
select ok(has_table_privilege('service_role', 'public.payment_processor_refs', 'SELECT'), 'service_role can select payment_processor_refs');
select ok(has_table_privilege('service_role', 'public.payment_processor_refs', 'INSERT'), 'service_role can insert payment_processor_refs');
select ok(has_table_privilege('service_role', 'public.billing_obligations', 'SELECT'), 'service_role can select billing_obligations');
select ok(has_table_privilege('service_role', 'public.billing_obligations', 'INSERT'), 'service_role can insert billing_obligations');
select ok(has_table_privilege('service_role', 'public.billing_obligations', 'UPDATE'), 'service_role can update billing_obligations');
select ok(has_table_privilege('service_role', 'public.billing_obligation_participants', 'SELECT'), 'service_role can select billing_obligation_participants');
select ok(has_table_privilege('service_role', 'public.billing_obligation_participants', 'INSERT'), 'service_role can insert billing_obligation_participants');

insert into public.sessions (id, starts_at, ends_at, session_label)
values
  (
    'a8000000-0000-4000-8000-000000000001',
    timestamptz '2026-12-02 23:00:00+00',
    timestamptz '2026-12-03 00:00:00+00',
    'Harden cancel_session'
  ),
  (
    'a8000000-0000-4000-8000-000000000002',
    timestamptz '2026-12-03 23:00:00+00',
    timestamptz '2026-12-04 00:00:00+00',
    'Harden direct cancel'
  );

select is(
  (select count(*) from public.event_ledger
    where entity_id in (
      'a8000000-0000-4000-8000-000000000001',
      'a8000000-0000-4000-8000-000000000002'
    )
    and event_name = 'session.cancelled'),
  0::bigint,
  'inserting sessions does not record cancel events'
);

select is(
  (public.cancel_session('a8000000-0000-4000-8000-000000000001')->>'already_cancelled')::boolean,
  false,
  'cancel_session first cancel is not a repeat'
);

select is(
  (select count(*) from public.event_ledger
    where entity_id = 'a8000000-0000-4000-8000-000000000001'
      and event_name = 'session.cancelled'),
  1::bigint,
  'cancel_session writes exactly one session.cancelled event'
);

select is(
  (public.cancel_session('a8000000-0000-4000-8000-000000000001')->>'already_cancelled')::boolean,
  true,
  'cancel_session repeat is already cancelled'
);

select is(
  (select count(*) from public.event_ledger
    where entity_id = 'a8000000-0000-4000-8000-000000000001'
      and event_name = 'session.cancelled'),
  1::bigint,
  'cancel_session repeat does not append another event'
);

update public.sessions
set cancelled_at = clock_timestamp()
where id = 'a8000000-0000-4000-8000-000000000002';

select is(
  (select count(*) from public.event_ledger
    where entity_id = 'a8000000-0000-4000-8000-000000000002'
      and event_name = 'session.cancelled'),
  1::bigint,
  'direct cancelled_at update writes exactly one session.cancelled event'
);

update public.sessions
set cancelled_at = clock_timestamp()
where id = 'a8000000-0000-4000-8000-000000000002';

select is(
  (select count(*) from public.event_ledger
    where entity_id = 'a8000000-0000-4000-8000-000000000002'
      and event_name = 'session.cancelled'),
  1::bigint,
  'direct re-cancel does not append another event'
);

select * from finish();
rollback;
