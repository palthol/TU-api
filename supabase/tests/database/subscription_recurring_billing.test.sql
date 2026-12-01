begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

create function pg_temp.uid(n integer) returns uuid language sql immutable as $$
  select ('a1000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

insert into public.participants (id, full_name, date_of_birth, email)
select pg_temp.uid(n), '[TU-TEST] Recurring ' || n, '1990-01-01', 'recurring-' || n || '@tu-test.invalid'
from generate_series(1, 6) n;

insert into public.accounts (id, status, primary_contact_name)
select pg_temp.uid(10 + n), 'active', '[TU-TEST] Recurring payer ' || n
from generate_series(1, 6) n;

insert into public.account_members (account_id, participant_id, role)
select pg_temp.uid(10 + n), pg_temp.uid(n), 'member'
from generate_series(1, 6) n;

insert into public.plan_definitions (id, name, description, plan_category, billing_cadence, price_cents, currency, is_active)
values
  (pg_temp.uid(90), '[TU-TEST] Recurring Basic', 'Isolated basic plan.', 'group', 'monthly', 10000, 'USD', true),
  (pg_temp.uid(91), '[TU-TEST] Recurring Core', 'Isolated core plan.', 'group', 'monthly', 15000, 'USD', true),
  (pg_temp.uid(92), '[TU-TEST] Recurring Unlimited', 'Isolated unlimited plan.', 'group', 'monthly', 20000, 'USD', true);

create temp table enrolled as
select public.create_subscription(
  pg_temp.uid(1),
  pg_temp.uid(90),
  '2036-01-10',
  null,
  pg_temp.uid(11),
  true,
  'recurring fixture',
  'pgtap'
) as result;

select is(
  (select (result->>'next_charge_date')::date from enrolled),
  '2036-02-01'::date,
  'enrollment stamps next_charge_date at the period after the initial charge'
);
select is(
  (
    select ch.source
    from public.charges ch
    where ch.id = (select (result->>'initial_charge_id')::uuid from enrolled)
  ),
  'enrollment',
  'initial charge is sourced as enrollment'
);
select is(
  (
    select ch.period_start
    from public.charges ch
    where ch.id = (select (result->>'initial_charge_id')::uuid from enrolled)
  ),
  '2036-01-10'::date,
  'initial charge period_start matches coverage start'
);

select is(
  (
    select count(*)
    from private.generate_subscription_charges_as_of('2036-01-20', false) g
    where g.subscription_id = (select (result->>'subscription_id')::uuid from enrolled)
  ),
  0::bigint,
  'generator does nothing before next_charge_date'
);

create temp table feb as
select g.*
from private.generate_subscription_charges_as_of('2036-02-01', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from enrolled);

select is((select count(*) from feb), 1::bigint, 'generator creates one February charge');
select is((select amount_cents from feb limit 1), 10000, 'February charge uses the current plan price');
select is((select coverage_start from feb limit 1), '2036-02-01'::date, 'February coverage starts on next_charge_date');
select is((select coverage_end from feb limit 1), '2036-02-29'::date, 'February coverage ends at month end');
select is(
  (select source from public.charges where id = (select charge_id from feb limit 1)),
  'subscription',
  'generated charge source is subscription'
);
select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from enrolled)
  ),
  '2036-03-01'::date,
  'generator advances next_charge_date by one month'
);

select is(
  (
    select count(*)
    from private.generate_subscription_charges_as_of('2036-02-01', false) g
    where g.subscription_id = (select (result->>'subscription_id')::uuid from enrolled)
  ),
  0::bigint,
  'second run on the same as_of is idempotent'
);
select is(
  (
    select count(*)
    from public.charges
    where subscription_id = (select (result->>'subscription_id')::uuid from enrolled)
      and status <> 'void'
  ),
  2::bigint,
  'idempotent rerun does not insert a second February charge'
);

create temp table mar_dry as
select g.*
from private.generate_subscription_charges_as_of('2036-03-01', true) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from enrolled);

select is((select count(*) from mar_dry), 1::bigint, 'dry_run returns the March charge it would create');
select is((select charge_id from mar_dry limit 1), null, 'dry_run charge_id is null');
select is((select dry_run from mar_dry limit 1), true, 'dry_run flag is true');
select is(
  (
    select count(*)
    from public.charges
    where subscription_id = (select (result->>'subscription_id')::uuid from enrolled)
  ),
  2::bigint,
  'dry_run does not insert charges'
);
select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from enrolled)
  ),
  '2036-03-01'::date,
  'dry_run does not advance next_charge_date'
);

create temp table term_enrolled as
select public.create_subscription(
  pg_temp.uid(2),
  pg_temp.uid(91),
  '2036-04-01',
  '2036-05-15',
  pg_temp.uid(12),
  true,
  'term fixture',
  'pgtap'
) as result;

select is(
  (
    select term_end
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from term_enrolled)
  ),
  '2036-05-15'::date,
  'create_subscription copies ends_at onto term_end'
);
select is(
  (select (result->>'next_charge_date')::date from term_enrolled),
  '2036-05-01'::date,
  'term enrollment next_charge_date is the following period'
);

create temp table term_may as
select g.*
from private.generate_subscription_charges_as_of('2036-05-01', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from term_enrolled);

select is((select count(*) from term_may), 1::bigint, 'in-term May period is billed');
select is((select coverage_end from term_may limit 1), '2036-05-15'::date, 'final period clamps coverage_end to term_end');
select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from term_enrolled)
  ),
  null,
  'next_charge_date clears once the next period would pass term_end'
);
select is(
  (
    select count(*)
    from private.generate_subscription_charges_as_of('2036-06-01', false) g
    where g.subscription_id = (select (result->>'subscription_id')::uuid from term_enrolled)
  ),
  0::bigint,
  'generator does not bill after term end'
);

create temp table upfront_enrolled as
select public.create_subscription(
  pg_temp.uid(3),
  pg_temp.uid(92),
  '2036-04-01',
  '2036-06-30',
  pg_temp.uid(13),
  true,
  'upfront fixture',
  'pgtap'
) as result;

update public.subscriptions
set billing_mode = 'upfront'
where id = (select (result->>'subscription_id')::uuid from upfront_enrolled);

select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from upfront_enrolled)
  ),
  null,
  'upfront mode clears next_charge_date'
);
select is(
  (
    select count(*)
    from private.generate_subscription_charges_as_of('2036-05-01', false) g
    where g.subscription_id = (select (result->>'subscription_id')::uuid from upfront_enrolled)
  ),
  0::bigint,
  'upfront contracts are not billed by the monthly generator'
);

create temp table swap_enrolled as
select public.create_subscription(
  pg_temp.uid(4),
  pg_temp.uid(90),
  '2036-07-01',
  null,
  pg_temp.uid(14),
  true,
  'swap fixture',
  'pgtap'
) as result;

create temp table swap_prior as
select *
from public.charges
where id = (select (result->>'initial_charge_id')::uuid from swap_enrolled);

create temp table swapped as
select public.change_subscription_plan_no_charge(
  (select (result->>'subscription_id')::uuid from swap_enrolled),
  null,
  pg_temp.uid(91),
  '2036-07-10',
  'timing',
  'pgtap'
) as result;

select is(
  (select (result->>'old_subscription_id')::uuid from swapped),
  (select (result->>'new_subscription_id')::uuid from swapped),
  'plan change keeps the same subscription row'
);
select is(
  (
    select plan_definition_id
    from public.subscriptions
    where id = (select (result->>'old_subscription_id')::uuid from swapped)
  ),
  pg_temp.uid(90),
  'current plan stays Basic through the paid July period'
);
select is(
  (
    select pending_plan_definition_id
    from public.subscriptions
    where id = (select (result->>'old_subscription_id')::uuid from swapped)
  ),
  pg_temp.uid(91),
  'Core is pending until next_charge_date'
);
select is(
  (
    select count(*)
    from public.charges
    where subscription_id = (select (result->>'subscription_id')::uuid from swap_enrolled)
  ),
  1::bigint,
  'plan change inserts no charge'
);
select is(
  (select amount_cents from swap_prior),
  10000,
  'already-paid July charge stays at Basic price'
);

select is(
  (
    select count(*)
    from private.generate_subscription_charges_as_of('2036-07-15', false) g
    where g.subscription_id = (select (result->>'subscription_id')::uuid from swap_enrolled)
  ),
  0::bigint,
  'plan change does not bill the current paid period'
);

create temp table swap_aug as
select g.*
from private.generate_subscription_charges_as_of('2036-08-01', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from swap_enrolled);

select is((select count(*) from swap_aug), 1::bigint, 'August charge is created after the plan change');
select is((select amount_cents from swap_aug limit 1), 15000, 'next generated charge uses the new Core price');
select is(
  (
    select plan_definition_id
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from swap_enrolled)
  ),
  pg_temp.uid(91),
  'pending plan is applied when the next period is billed'
);
select is(
  (
    select pending_plan_definition_id
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from swap_enrolled)
  ),
  null,
  'pending plan is cleared after it takes effect'
);

select throws_ok(
  format(
    $sql$
      insert into public.charges (
        account_id, subscription_id, amount_cents, coverage_start, coverage_end, due_at,
        charge_kind, source, period_start
      )
      select
        account_id, subscription_id, 1, coverage_start, coverage_end, due_at,
        'monthly_period', 'subscription', period_start
      from public.charges
      where id = %L
    $sql$,
    (select charge_id from feb limit 1)
  ),
  '23505',
  null,
  'unique (subscription_id, period_start) rejects a double-charged period'
);

select ok(
  not has_function_privilege(
    'anon',
    'generate_subscription_charges(boolean)',
    'execute'
  ),
  'anon cannot generate subscription charges'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'generate_subscription_charges(boolean)',
    'execute'
  ),
  'authenticated cannot generate subscription charges'
);
select ok(
  has_function_privilege(
    'service_role',
    'generate_subscription_charges(boolean)',
    'execute'
  ),
  'service_role can generate subscription charges'
);

select * from finish();
rollback;
