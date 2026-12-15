begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

select has_function('public', 'gym_week_start', array['timestamp with time zone'], 'gym_week_start exists');
select has_function('public', 'class_credit_balance', array['uuid', 'timestamp with time zone', 'uuid'], 'class_credit_balance exists');
select has_function('public', 'adjust_class_credits', array['uuid', 'integer', 'text', 'uuid', 'timestamp with time zone', 'date'], 'adjust_class_credits exists');
select has_column('public', 'entitlement_credits', 'issued_by', 'issued_by column exists');
select has_column('public', 'entitlement_credits', 'week_start', 'week_start column exists');
select col_type_is('public', 'entitlement_credits', 'issued_by', 'uuid', 'issued_by is uuid');

select ok(
  not has_function_privilege('anon', 'public.class_credit_balance(uuid, timestamptz, uuid)', 'execute'),
  'anonymous cannot read class credits'
);
select ok(
  not has_function_privilege('authenticated', 'public.class_credit_balance(uuid, timestamptz, uuid)', 'execute'),
  'authenticated cannot read class credits'
);
select ok(
  has_function_privilege('service_role', 'public.class_credit_balance(uuid, timestamptz, uuid)', 'execute'),
  'service_role can read class credits'
);
select ok(
  not has_function_privilege('anon', 'public.adjust_class_credits(uuid, integer, text, uuid, timestamptz, date)', 'execute'),
  'anonymous cannot adjust class credits'
);
select ok(
  has_function_privilege('service_role', 'public.adjust_class_credits(uuid, integer, text, uuid, timestamptz, date)', 'execute'),
  'service_role can adjust class credits'
);

select is(
  public.gym_week_start(timestamptz '2026-12-15 17:00:00+00'),
  date '2026-12-14',
  'Tuesday afternoon Eastern is the Monday of that week'
);
select is(
  public.gym_week_start(timestamptz '2026-12-14 05:00:00+00'),
  date '2026-12-14',
  'Monday 00:00 Eastern is week start'
);
select is(
  public.gym_week_start(timestamptz '2026-12-14 04:30:00+00'),
  date '2026-12-07',
  'Sunday evening Eastern still belongs to the previous Monday'
);

insert into public.staff_users (
  id, email, display_name, role, key_hash, key_prefix, active
) values (
  'a1500000-0000-4000-8000-000000000001',
  'credits-desk@tu-test.invalid',
  'Credits Desk',
  'front_desk',
  repeat('b', 64),
  'tu_sk_bbbbbb',
  true
);

insert into public.plan_definitions (
  id, name, description, plan_category, billing_cadence, price_cents, currency, is_active
) values
  (
    'b1500000-0000-4000-8000-000000000001',
    '[TU-TEST] Limited Weekday',
    'One weekday class per week',
    'group',
    'monthly',
    1000,
    'USD',
    true
  ),
  (
    'b1500000-0000-4000-8000-000000000002',
    '[TU-TEST] Unlimited Group',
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
  ('b1500000-0000-4000-8000-000000000001', 'group', 'session', 'limited', 1, 'calendar_week', 'monday', 'weekday'),
  ('b1500000-0000-4000-8000-000000000001', 'group', 'session', 'unlimited', null, 'none', 'monday', 'open_mat'),
  ('b1500000-0000-4000-8000-000000000002', 'group', 'session', 'unlimited', null, 'none', 'monday', null);

insert into public.participants (id, full_name, email, date_of_birth)
values
  ('d1500000-0000-4000-8000-000000000001', '[TU-TEST] Limited Pat', 'limited-pat@tu-test.invalid', '1990-01-01'),
  ('d1500000-0000-4000-8000-000000000002', '[TU-TEST] Unlimited Pat', 'unlimited-pat@tu-test.invalid', '1990-01-01'),
  ('d1500000-0000-4000-8000-000000000003', '[TU-TEST] No Plan Pat', 'no-plan-pat@tu-test.invalid', '1990-01-01');

insert into public.accounts (id, primary_contact_name, primary_contact_email)
values
  ('ac150000-0000-4000-8000-000000000001', '[TU-TEST] Limited Pat', 'limited-pat@tu-test.invalid'),
  ('ac150000-0000-4000-8000-000000000002', '[TU-TEST] Unlimited Pat', 'unlimited-pat@tu-test.invalid');

insert into public.subscriptions (
  account_id, participant_id, plan_definition_id, status, starts_at
) values
  (
    'ac150000-0000-4000-8000-000000000001',
    'd1500000-0000-4000-8000-000000000001',
    'b1500000-0000-4000-8000-000000000001',
    'active',
    date '2026-12-01'
  ),
  (
    'ac150000-0000-4000-8000-000000000002',
    'd1500000-0000-4000-8000-000000000002',
    'b1500000-0000-4000-8000-000000000002',
    'active',
    date '2026-12-01'
  );

insert into public.classes (
  id, name, instructor, day_of_week, start_time, duration_minutes, capacity
) values
  ('c1500000-0000-4000-8000-000000000001', 'Gi Fundamentals', 'Alex', 1, '19:00', 60, 8),
  ('c1500000-0000-4000-8000-000000000002', 'Sunday Open Mat', 'Alex', 7, '10:00', 90, 12);

insert into public.sessions (
  id, starts_at, ends_at, session_label, class_id, capacity
) values
  (
    'e1500000-0000-4000-8000-000000000001',
    timestamptz '2026-12-15 00:00:00+00',
    timestamptz '2026-12-15 01:00:00+00',
    'Gi Fundamentals',
    'c1500000-0000-4000-8000-000000000001',
    8
  ),
  (
    'e1500000-0000-4000-8000-000000000002',
    timestamptz '2026-12-20 15:00:00+00',
    timestamptz '2026-12-20 16:30:00+00',
    'Sunday Open Mat',
    'c1500000-0000-4000-8000-000000000002',
    12
  );

select is(
  public.class_credit_kind('e1500000-0000-4000-8000-000000000001'),
  'weekday',
  'Gi class is weekday kind'
);
select is(
  public.class_credit_kind('e1500000-0000-4000-8000-000000000002'),
  'open_mat',
  'Open Mat class is open_mat kind'
);

select is(
  public.class_credit_balance(
    'd1500000-0000-4000-8000-000000000001',
    timestamptz '2026-12-15 17:00:00+00',
    null
  )->>'mode',
  'limited',
  'limited plan weekday pool is limited'
);
select is(
  (
    public.class_credit_balance(
      'd1500000-0000-4000-8000-000000000001',
      timestamptz '2026-12-15 17:00:00+00',
      null
    )->>'weekly_limit'
  )::integer,
  1,
  'limited plan weekly_limit is 1'
);
select is(
  (
    public.class_credit_balance(
      'd1500000-0000-4000-8000-000000000001',
      timestamptz '2026-12-15 17:00:00+00',
      null
    )->>'remaining'
  )::integer,
  1,
  'limited plan remaining starts at weekly_limit'
);

select is(
  public.class_credit_balance(
    'd1500000-0000-4000-8000-000000000001',
    timestamptz '2026-12-15 17:00:00+00',
    'e1500000-0000-4000-8000-000000000002'
  )->>'mode',
  'unlimited',
  'open mat on a limited plan does not use credits'
);

select is(
  public.class_credit_balance(
    'd1500000-0000-4000-8000-000000000002',
    timestamptz '2026-12-15 17:00:00+00',
    'e1500000-0000-4000-8000-000000000001'
  )->>'mode',
  'unlimited',
  'unlimited plan never uses credits'
);
select is(
  public.class_credit_balance(
    'd1500000-0000-4000-8000-000000000002',
    timestamptz '2026-12-15 17:00:00+00',
    null
  )->>'remaining',
  null,
  'unlimited remaining is null'
);

select is(
  public.class_credit_balance(
    'd1500000-0000-4000-8000-000000000003',
    timestamptz '2026-12-15 17:00:00+00',
    null
  )->>'mode',
  'none',
  'no group plan means no credits'
);

select is(
  (
    public.adjust_class_credits(
      'd1500000-0000-4000-8000-000000000001',
      2,
      'makeup class',
      'a1500000-0000-4000-8000-000000000001',
      timestamptz '2026-12-15 17:00:00+00',
      date '2026-12-14'
    )->'balance'->>'remaining'
  )::integer,
  3,
  'positive adjustment adds to remaining'
);

select is(
  (
    select issued_by
    from public.entitlement_credits
    where participant_id = 'd1500000-0000-4000-8000-000000000001'
  ),
  'a1500000-0000-4000-8000-000000000001'::uuid,
  'adjustment stores staff actor'
);

select is(
  (
    public.adjust_class_credits(
      'd1500000-0000-4000-8000-000000000001',
      -1,
      'desk correction',
      'a1500000-0000-4000-8000-000000000001',
      timestamptz '2026-12-15 17:00:00+00',
      date '2026-12-14'
    )->'balance'->>'remaining'
  )::integer,
  2,
  'negative adjustment deducts from remaining'
);

select throws_ok(
  $$select public.adjust_class_credits(
    'd1500000-0000-4000-8000-000000000001',
    0,
    'zero',
    null,
    timestamptz '2026-12-15 17:00:00+00',
    date '2026-12-14'
  )$$,
  'P0001',
  'invalid_quantity',
  'zero quantity is rejected'
);

select throws_ok(
  $$select public.adjust_class_credits(
    'd1500000-0000-4000-8000-000000000001',
    1,
    '   ',
    null,
    timestamptz '2026-12-15 17:00:00+00',
    date '2026-12-14'
  )$$,
  'P0001',
  'invalid_reason',
  'blank reason is rejected'
);

select is(
  (
    public.class_credit_balance(
      'd1500000-0000-4000-8000-000000000001',
      timestamptz '2026-12-22 17:00:00+00',
      null
    )->>'remaining'
  )::integer,
  1,
  'week-scoped adjustments reset the following Eastern Monday'
);

select * from finish();
rollback;
