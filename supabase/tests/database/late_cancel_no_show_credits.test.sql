begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

select has_function('public', 'bookings_apply_credit_outcome', 'credit outcome trigger function exists');

insert into public.plan_definitions (
  id, name, description, plan_category, billing_cadence, price_cents, currency, is_active
) values (
  'b1700000-0000-4000-8000-000000000001',
  '[TU-TEST] Late Limited',
  'One weekday class per week',
  'group',
  'monthly',
  1000,
  'USD',
  true
);

insert into public.plan_entitlements (
  plan_definition_id, scope, unit, limit_type, quantity, reset_rule, week_starts_on, applies_to
) values
  ('b1700000-0000-4000-8000-000000000001', 'group', 'session', 'limited', 1, 'calendar_week', 'monday', 'weekday');

insert into public.participants (id, full_name, email, date_of_birth)
values
  ('d1700000-0000-4000-8000-000000000001', '[TU-TEST] Late Pat', 'late-pat@tu-test.invalid', '1990-01-01'),
  ('d1700000-0000-4000-8000-000000000002', '[TU-TEST] NoShow Pat', 'noshow-pat@tu-test.invalid', '1990-01-01');

insert into public.accounts (id, primary_contact_name, primary_contact_email)
values
  ('ac170000-0000-4000-8000-000000000001', '[TU-TEST] Late Pat', 'late-pat@tu-test.invalid'),
  ('ac170000-0000-4000-8000-000000000002', '[TU-TEST] NoShow Pat', 'noshow-pat@tu-test.invalid');

insert into public.subscriptions (
  account_id, participant_id, plan_definition_id, status, starts_at
) values
  ('ac170000-0000-4000-8000-000000000001', 'd1700000-0000-4000-8000-000000000001', 'b1700000-0000-4000-8000-000000000001', 'active', date '2026-12-01'),
  ('ac170000-0000-4000-8000-000000000002', 'd1700000-0000-4000-8000-000000000002', 'b1700000-0000-4000-8000-000000000001', 'active', date '2026-12-01');

insert into public.classes (
  id, name, instructor, day_of_week, start_time, duration_minutes, capacity
) values
  ('c1700000-0000-4000-8000-000000000001', 'Gi Fundamentals', 'Alex', 1, '19:00', 60, 8);

insert into public.sessions (
  id, starts_at, ends_at, session_label, class_id, capacity
) values
  (
    'e1700000-0000-4000-8000-000000000001',
    timestamptz '2026-12-15 00:00:00+00',
    timestamptz '2026-12-15 01:00:00+00',
    'Gi Fundamentals',
    'c1700000-0000-4000-8000-000000000001',
    8
  ),
  (
    'e1700000-0000-4000-8000-000000000002',
    timestamptz '2026-12-16 00:00:00+00',
    timestamptz '2026-12-16 01:00:00+00',
    'Gi Fundamentals',
    'c1700000-0000-4000-8000-000000000001',
    8
  );

select public.book_session(
  'e1700000-0000-4000-8000-000000000001',
  'd1700000-0000-4000-8000-000000000001',
  'desk',
  timestamptz '2026-12-14 12:00:00+00',
  null,
  false
);

select is(
  public.cancel_booking(
    (
      select id from public.bookings
      where session_id = 'e1700000-0000-4000-8000-000000000001'
        and participant_id = 'd1700000-0000-4000-8000-000000000001'
    ),
    'desk',
    timestamptz '2026-12-14 22:00:00+00',
    null
  )->'booking'->>'credit_state',
  'consumed',
  'late cancel consumes the held credit'
);

select is(
  (
    public.class_credit_balance(
      'd1700000-0000-4000-8000-000000000001',
      timestamptz '2026-12-14 22:00:00+00',
      'e1700000-0000-4000-8000-000000000001'
    )->>'remaining'
  )::integer,
  0,
  'late cancel does not return the credit'
);

select throws_ok(
  $$select public.book_session(
    'e1700000-0000-4000-8000-000000000002',
    'd1700000-0000-4000-8000-000000000001',
    'desk',
    timestamptz '2026-12-14 12:00:00+00',
    null,
    false
  )$$,
  'P0001',
  'no_credit',
  'consumed late-cancel credit still blocks another weekday book'
);

select public.book_session(
  'e1700000-0000-4000-8000-000000000002',
  'd1700000-0000-4000-8000-000000000002',
  'desk',
  timestamptz '2026-12-14 12:00:00+00',
  null,
  false
);

select is(
  public.mark_booking_no_show(
    (
      select id from public.bookings
      where session_id = 'e1700000-0000-4000-8000-000000000002'
        and participant_id = 'd1700000-0000-4000-8000-000000000002'
    ),
    'desk',
    timestamptz '2026-12-16 00:05:00+00',
    null
  )->>'credit_state',
  'consumed',
  'no-show consumes the held credit'
);

select * from finish();
rollback;
