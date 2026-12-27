begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

select has_column('public', 'bookings', 'credit_state', 'credit_state column exists');
select has_function(
  'public',
  'book_session',
  array['uuid', 'uuid', 'text', 'timestamp with time zone', 'uuid', 'boolean'],
  'book_session accepts override'
);
select ok(
  not has_function_privilege(
    'anon',
    'public.book_session(uuid, uuid, text, timestamptz, uuid, boolean)',
    'execute'
  ),
  'anonymous cannot book with override signature'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.book_session(uuid, uuid, text, timestamptz, uuid, boolean)',
    'execute'
  ),
  'service_role can book with override signature'
);

insert into public.staff_users (
  id, email, display_name, role, key_hash, key_prefix, active
) values (
  'a1600000-0000-4000-8000-000000000001',
  'holds-desk@tu-test.invalid',
  'Holds Desk',
  'front_desk',
  repeat('c', 64),
  'tu_sk_cccccc',
  true
);

insert into public.plan_definitions (
  id, name, description, plan_category, billing_cadence, price_cents, currency, is_active
) values
  (
    'b1600000-0000-4000-8000-000000000001',
    '[TU-TEST] Hold Limited',
    'One weekday class per week',
    'group',
    'monthly',
    1000,
    'USD',
    true
  ),
  (
    'b1600000-0000-4000-8000-000000000002',
    '[TU-TEST] Hold Unlimited',
    'Unlimited group access',
    'group',
    'monthly',
    2000,
    'USD',
    true
  );

insert into public.plan_entitlements (
  plan_definition_id, scope, unit, limit_type, quantity, reset_rule, week_starts_on, applies_to
) values
  ('b1600000-0000-4000-8000-000000000001', 'group', 'session', 'limited', 1, 'calendar_week', 'monday', 'weekday'),
  ('b1600000-0000-4000-8000-000000000002', 'group', 'session', 'unlimited', null, 'none', 'monday', null);

insert into public.participants (id, full_name, email, date_of_birth)
values
  ('d1600000-0000-4000-8000-000000000001', '[TU-TEST] Hold Limited', 'hold-limited@tu-test.invalid', '1990-01-01'),
  ('d1600000-0000-4000-8000-000000000002', '[TU-TEST] Hold Unlimited', 'hold-unlimited@tu-test.invalid', '1990-01-01'),
  ('d1600000-0000-4000-8000-000000000003', '[TU-TEST] Hold Wait A', 'hold-wait-a@tu-test.invalid', '1990-01-01'),
  ('d1600000-0000-4000-8000-000000000004', '[TU-TEST] Hold Wait B', 'hold-wait-b@tu-test.invalid', '1990-01-01'),
  ('d1600000-0000-4000-8000-000000000005', '[TU-TEST] Hold Wait C', 'hold-wait-c@tu-test.invalid', '1990-01-01');

insert into public.accounts (id, primary_contact_name, primary_contact_email)
values
  ('ac160000-0000-4000-8000-000000000001', '[TU-TEST] Hold Limited', 'hold-limited@tu-test.invalid'),
  ('ac160000-0000-4000-8000-000000000002', '[TU-TEST] Hold Unlimited', 'hold-unlimited@tu-test.invalid'),
  ('ac160000-0000-4000-8000-000000000003', '[TU-TEST] Hold Wait A', 'hold-wait-a@tu-test.invalid'),
  ('ac160000-0000-4000-8000-000000000004', '[TU-TEST] Hold Wait B', 'hold-wait-b@tu-test.invalid'),
  ('ac160000-0000-4000-8000-000000000005', '[TU-TEST] Hold Wait C', 'hold-wait-c@tu-test.invalid');

insert into public.subscriptions (
  account_id, participant_id, plan_definition_id, status, starts_at
) values
  ('ac160000-0000-4000-8000-000000000001', 'd1600000-0000-4000-8000-000000000001', 'b1600000-0000-4000-8000-000000000001', 'active', date '2026-12-01'),
  ('ac160000-0000-4000-8000-000000000002', 'd1600000-0000-4000-8000-000000000002', 'b1600000-0000-4000-8000-000000000002', 'active', date '2026-12-01'),
  ('ac160000-0000-4000-8000-000000000003', 'd1600000-0000-4000-8000-000000000003', 'b1600000-0000-4000-8000-000000000001', 'active', date '2026-12-01'),
  ('ac160000-0000-4000-8000-000000000004', 'd1600000-0000-4000-8000-000000000004', 'b1600000-0000-4000-8000-000000000001', 'active', date '2026-12-01'),
  ('ac160000-0000-4000-8000-000000000005', 'd1600000-0000-4000-8000-000000000005', 'b1600000-0000-4000-8000-000000000002', 'active', date '2026-12-01');

insert into public.classes (
  id, name, instructor, day_of_week, start_time, duration_minutes, capacity
) values
  ('c1600000-0000-4000-8000-000000000001', 'Gi Fundamentals', 'Alex', 1, '19:00', 60, 8);

insert into public.sessions (
  id, starts_at, ends_at, session_label, class_id, capacity
) values
  (
    'e1600000-0000-4000-8000-000000000001',
    timestamptz '2026-12-15 00:00:00+00',
    timestamptz '2026-12-15 01:00:00+00',
    'Gi Fundamentals',
    'c1600000-0000-4000-8000-000000000001',
    1
  ),
  (
    'e1600000-0000-4000-8000-000000000002',
    timestamptz '2026-12-16 00:00:00+00',
    timestamptz '2026-12-16 01:00:00+00',
    'Gi Fundamentals',
    'c1600000-0000-4000-8000-000000000001',
    8
  ),
  (
    'e1600000-0000-4000-8000-000000000003',
    timestamptz '2026-12-17 00:00:00+00',
    timestamptz '2026-12-17 01:00:00+00',
    'Gi Fundamentals',
    'c1600000-0000-4000-8000-000000000001',
    1
  );

select is(
  public.book_session(
    'e1600000-0000-4000-8000-000000000002',
    'd1600000-0000-4000-8000-000000000001',
    'desk',
    timestamptz '2026-12-14 12:00:00+00',
    'a1600000-0000-4000-8000-000000000001',
    false
  )->>'credit_state',
  'held',
  'limited booked participant holds a credit'
);

select is(
  (
    public.class_credit_balance(
      'd1600000-0000-4000-8000-000000000001',
      timestamptz '2026-12-14 12:00:00+00',
      'e1600000-0000-4000-8000-000000000002'
    )->>'remaining'
  )::integer,
  0,
  'held credit reduces remaining to 0'
);

select throws_ok(
  $$select public.book_session(
    'e1600000-0000-4000-8000-000000000001',
    'd1600000-0000-4000-8000-000000000001',
    'desk',
    timestamptz '2026-12-14 12:00:00+00',
    null,
    false
  )$$,
  'P0001',
  'no_credit',
  'second weekday book without remaining is no_credit'
);

select is(
  public.book_session(
    'e1600000-0000-4000-8000-000000000001',
    'd1600000-0000-4000-8000-000000000001',
    'desk',
    timestamptz '2026-12-14 12:00:00+00',
    'a1600000-0000-4000-8000-000000000001',
    true
  )->>'credit_state',
  'none',
  'staff override books without holding a credit'
);

select is(
  public.book_session(
    'e1600000-0000-4000-8000-000000000002',
    'd1600000-0000-4000-8000-000000000002',
    'desk',
    timestamptz '2026-12-14 12:00:00+00',
    null,
    false
  )->>'credit_state',
  'none',
  'unlimited plan never holds a credit'
);

-- Waitlist does not hold. Capacity-1 session 3: A occupies, B waitlists.
select is(
  public.book_session(
    'e1600000-0000-4000-8000-000000000003',
    'd1600000-0000-4000-8000-000000000003',
    'desk',
    timestamptz '2026-12-14 12:00:00+00',
    null,
    false
  )->>'credit_state',
  'held',
  'first booked spot on the waitlist session holds'
);

select is(
  public.book_session(
    'e1600000-0000-4000-8000-000000000003',
    'd1600000-0000-4000-8000-000000000004',
    'desk',
    timestamptz '2026-12-14 12:00:00+00',
    null,
    false
  )->>'status',
  'waitlisted',
  'full session waitlists even with remaining credits'
);

select is(
  (
    select credit_state
    from public.bookings
    where session_id = 'e1600000-0000-4000-8000-000000000003'
      and participant_id = 'd1600000-0000-4000-8000-000000000004'
  ),
  'none',
  'waitlisted booking does not hold a credit'
);

-- Spend B's only credit on session 2 so promote should skip B.
select is(
  public.book_session(
    'e1600000-0000-4000-8000-000000000002',
    'd1600000-0000-4000-8000-000000000004',
    'desk',
    timestamptz '2026-12-14 12:00:00+00',
    null,
    false
  )->>'credit_state',
  'held',
  'waitlisted person can still hold on a different session'
);

select is(
  public.book_session(
    'e1600000-0000-4000-8000-000000000003',
    'd1600000-0000-4000-8000-000000000005',
    'desk',
    timestamptz '2026-12-14 12:00:00+00',
    null,
    false
  )->>'status',
  'waitlisted',
  'unlimited participant joins the waitlist behind B'
);

select is(
  (
    public.cancel_booking(
      (
        select id from public.bookings
        where session_id = 'e1600000-0000-4000-8000-000000000003'
          and participant_id = 'd1600000-0000-4000-8000-000000000003'
      ),
      'desk',
      timestamptz '2026-12-14 12:00:00+00',
      null
    )->'promoted'->>'participant_id'
  ),
  'd1600000-0000-4000-8000-000000000005',
  'promote skips the waitlisted person with no remaining credit'
);

select is(
  (
    select status from public.bookings
    where session_id = 'e1600000-0000-4000-8000-000000000003'
      and participant_id = 'd1600000-0000-4000-8000-000000000004'
  ),
  'waitlisted',
  'skipped waitlisted person stays waitlisted'
);

select is(
  (
    public.check_in_booking(
      (
        select id from public.bookings
        where session_id = 'e1600000-0000-4000-8000-000000000002'
          and participant_id = 'd1600000-0000-4000-8000-000000000001'
      ),
      'desk',
      timestamptz '2026-12-15 00:05:00+00',
      null
    )->>'credit_state'
  ),
  'consumed',
  'check-in consumes the held credit'
);

select is(
  (
    public.class_credit_balance(
      'd1600000-0000-4000-8000-000000000001',
      timestamptz '2026-12-15 00:05:00+00',
      'e1600000-0000-4000-8000-000000000002'
    )->>'consumed'
  )::integer,
  1,
  'balance consumed count is 1 after check-in'
);

-- Early cancel releases. Use a fresh limited person via adjustment? Wait A cancelled
-- already. Unlimited C is now booked on session 3. Book wait A on session 2 after
-- giving them remaining: they already used their 1 credit on session 3 which was
-- released on early cancel, so remaining is 1 again.
select is(
  (
    public.class_credit_balance(
      'd1600000-0000-4000-8000-000000000003',
      timestamptz '2026-12-14 12:00:00+00',
      'e1600000-0000-4000-8000-000000000003'
    )->>'remaining'
  )::integer,
  1,
  'early cancel releases the held credit back to remaining'
);

select * from finish();
rollback;
