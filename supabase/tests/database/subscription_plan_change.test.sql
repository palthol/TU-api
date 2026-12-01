begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

create function pg_temp.uid(n integer) returns uuid language sql immutable as $$
  select ('e0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

insert into public.participants (id, full_name, date_of_birth, email)
select pg_temp.uid(n), '[TU-TEST] Plan change ' || n, '1990-01-01', 'plan-change-' || n || '@tu-test.invalid'
from generate_series(1, 4) n;

insert into public.accounts (id, status, primary_contact_name)
values
  (pg_temp.uid(10), 'active', '[TU-TEST] Plan change payer A'),
  (pg_temp.uid(11), 'active', '[TU-TEST] Plan change payer B');

insert into public.account_members (account_id, participant_id, role)
values
  (pg_temp.uid(10), pg_temp.uid(1), 'member'),
  (pg_temp.uid(10), pg_temp.uid(2), 'member'),
  (pg_temp.uid(11), pg_temp.uid(3), 'member'),
  (pg_temp.uid(10), pg_temp.uid(4), 'member');

insert into public.plan_definitions (id, name, description, plan_category, billing_cadence, price_cents, currency, is_active)
values (
  pg_temp.uid(90),
  '[TU-TEST] Inactive plan change target',
  'Inactive catalog row for plan-change rejection.',
  'group',
  'monthly',
  9999,
  'USD',
  false
);

-- Paid enrollment so a current-period charge exists before the plan change.
select public.create_subscription(
  pg_temp.uid(1),
  (select id from public.plan_definitions where name = 'Basic Group Plan'),
  current_date - 10,
  null,
  pg_temp.uid(10),
  true,
  'plan-change fixture',
  'pgtap'
);

create temp table prior_charges as
select * from public.charges where account_id = pg_temp.uid(10);

select ok((select count(*) from prior_charges) > 0, 'fixture enrollment created at least one charge');

create temp table changed as
select public.change_subscription_plan_no_charge(
  null,
  pg_temp.uid(1),
  (select id from public.plan_definitions where name = 'Core Group Plan'),
  current_date,
  'desk correction',
  'pgtap'
) as result;

select ok(
  (select result->'initial_charge_id' from changed) = 'null'::jsonb,
  'plan change response has no charge id'
);
select is(
  (select (result->>'old_subscription_id')::uuid from changed),
  (select (result->>'new_subscription_id')::uuid from changed),
  'plan change keeps the original subscription id'
);
select is(
  (select count(*) from public.charges where account_id = pg_temp.uid(10)),
  (select count(*) from prior_charges),
  'plan change inserts no additional charge rows'
);
select is(
  (
    select plan_definition_id
    from public.subscriptions
    where id = (select (result->>'old_subscription_id')::uuid from changed)
  ),
  (select id from public.plan_definitions where name = 'Basic Group Plan'),
  'current paid period stays on the old plan'
);
select is(
  (
    select pending_plan_definition_id
    from public.subscriptions
    where id = (select (result->>'new_subscription_id')::uuid from changed)
  ),
  (select id from public.plan_definitions where name = 'Core Group Plan'),
  'new plan is pending until the next billing date'
);
select is(
  (
    select account_id
    from public.subscriptions
    where id = (select (result->>'new_subscription_id')::uuid from changed)
  ),
  pg_temp.uid(10),
  'subscription stays on the same account'
);
select is(
  (
    select status
    from public.subscriptions
    where id = (select (result->>'old_subscription_id')::uuid from changed)
  ),
  'active',
  'subscription remains active; the paid period is not closed early'
);
select is(
  (select (result->>'takes_effect_on')::date from changed),
  (select next_charge_date from public.subscriptions where participant_id = pg_temp.uid(1)),
  'takes_effect_on is the next billing date'
);
select is(
  (select count(*) from public.subscriptions where participant_id = pg_temp.uid(1)),
  1::bigint,
  'plan change does not insert a successor subscription'
);

select throws_ok(
  $$select public.change_subscription_plan_no_charge(
    null,
    'e0000000-0000-4000-8000-000000000001',
    (select id from public.plan_definitions where name = 'Core Group Plan'),
    current_date
  )$$,
  'P0001',
  'same_plan',
  'same-plan change is rejected'
);

select throws_ok(
  $$select public.change_subscription_plan_no_charge(
    null,
    'e0000000-0000-4000-8000-000000000001',
    'e0000000-0000-4000-8000-000000000090',
    current_date
  )$$,
  'P0001',
  'inactive_plan',
  'inactive target plan is rejected'
);

select throws_ok(
  $$select public.change_subscription_plan_no_charge(
    null,
    'e0000000-0000-4000-8000-000000000002',
    (select id from public.plan_definitions where name = 'Core Group Plan'),
    current_date
  )$$,
  'P0001',
  'no_active_subscription',
  'person without current access is rejected'
);

-- Same-day start, no initial charge: still one active row, pending plan, no charges.
select public.create_subscription(
  pg_temp.uid(3),
  (select id from public.plan_definitions where name = 'Basic Group Plan'),
  current_date,
  null,
  pg_temp.uid(11),
  false,
  'same-day fixture',
  'pgtap'
);

create temp table same_day as
select public.change_subscription_plan_no_charge(
  null,
  pg_temp.uid(3),
  (select id from public.plan_definitions where name = 'Unlimited Group Plan'),
  current_date
) as result;

select is(
  (
    select status
    from public.subscriptions
    where id = (select (result->>'old_subscription_id')::uuid from same_day)
  ),
  'active',
  'same-day plan change does not cancel the current subscription'
);
select is(
  (
    select pending_plan_definition_id
    from public.subscriptions
    where id = (select (result->>'new_subscription_id')::uuid from same_day)
  ),
  (select id from public.plan_definitions where name = 'Unlimited Group Plan'),
  'same-day change still waits for the next billing date'
);
select is(
  (
    select count(*)
    from public.charges
    where account_id = pg_temp.uid(11)
  ),
  0::bigint,
  'same-day no-charge enrollment plus plan change still creates no charges'
);

select throws_ok(
  $$select public.change_subscription_plan_no_charge(
    'e0000000-0000-4000-8000-000000000099',
    null,
    (select id from public.plan_definitions where name = 'Core Group Plan'),
    current_date
  )$$,
  'P0001',
  'subscription_not_found',
  'unknown subscription id is rejected'
);

select ok(
  not has_function_privilege(
    'anon',
    'change_subscription_plan_no_charge(uuid,uuid,uuid,date,text,text)',
    'execute'
  ),
  'anon cannot change plans'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'change_subscription_plan_no_charge(uuid,uuid,uuid,date,text,text)',
    'execute'
  ),
  'authenticated cannot change plans'
);
select ok(
  has_function_privilege(
    'service_role',
    'change_subscription_plan_no_charge(uuid,uuid,uuid,date,text,text)',
    'execute'
  ),
  'service_role can change plans'
);

select * from finish();
rollback;
