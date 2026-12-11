begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

create function pg_temp.uid(n integer) returns uuid language sql immutable as $$
  select ('a2000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

insert into public.participants (id, full_name, date_of_birth, email)
select pg_temp.uid(n), '[TU-TEST] Anniversary ' || n, '1991-02-02', 'anniversary-' || n || '@tu-test.invalid'
from generate_series(1, 8) n;

insert into public.accounts (id, status, primary_contact_name)
select pg_temp.uid(10 + n), 'active', '[TU-TEST] Anniversary payer ' || n
from generate_series(1, 8) n;

insert into public.account_members (account_id, participant_id, role)
select pg_temp.uid(10 + n), pg_temp.uid(n), 'member'
from generate_series(1, 8) n;

insert into public.plan_definitions (id, name, description, plan_category, billing_cadence, price_cents, currency, is_active)
values
  (pg_temp.uid(90), '[TU-TEST] Anniversary Basic', 'Isolated anniversary plan.', 'group', 'monthly', 11000, 'USD', true);

select is(
  private.subscription_anniversary_in_month(16, '2036-12-01'),
  '2036-12-16'::date,
  'day 16 is unchanged in a 31-day month'
);
select is(
  private.subscription_anniversary_in_month(29, '2037-02-01'),
  '2037-02-28'::date,
  'day 29 clamps in common February'
);
select is(
  private.subscription_anniversary_in_month(31, '2037-02-01'),
  '2037-02-28'::date,
  'day 31 clamps in common February'
);
select is(
  private.subscription_anniversary_in_month(29, '2040-02-01'),
  '2040-02-29'::date,
  'day 29 is valid in leap February'
);
select is(
  private.subscription_anniversary_in_month(31, '2040-02-01'),
  '2040-02-29'::date,
  'day 31 clamps to leap February 29'
);
select is(
  private.subscription_anniversary_in_month(29, '2037-03-01'),
  '2037-03-29'::date,
  'day 29 is restored in March after a common February clamp'
);
select is(
  private.subscription_anniversary_in_month(31, '2037-03-01'),
  '2037-03-31'::date,
  'day 31 is restored in March after a common February clamp'
);
select is(
  private.subscription_anniversary_in_month(29, '2040-03-01'),
  '2040-03-29'::date,
  'day 29 is restored in March after a leap February'
);

create temp table calendar_enrolled as
select public.create_subscription(
  pg_temp.uid(1),
  pg_temp.uid(90),
  '2036-12-10',
  null,
  pg_temp.uid(11),
  false,
  'calendar fixture',
  'pgtap'
) as result;

update public.subscriptions
set next_charge_date = '2036-12-10'
where id = (select (result->>'subscription_id')::uuid from calendar_enrolled);

select is(
  (
    select billing_day
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from calendar_enrolled)
  ),
  null,
  'enrollment without billing_day leaves the column null'
);

create temp table calendar_dec as
select g.*
from private.generate_subscription_charges_as_of('2036-12-10', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from calendar_enrolled);

select is((select count(*) from calendar_dec), 1::bigint, 'null billing_day still generates a calendar-month charge');
select is((select coverage_start from calendar_dec limit 1), '2036-12-10'::date, 'calendar period starts on next_charge_date');
select is((select coverage_end from calendar_dec limit 1), '2036-12-31'::date, 'null billing_day still ends at calendar month end');
select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from calendar_enrolled)
  ),
  '2037-01-01'::date,
  'null billing_day still advances next_charge_date to the 1st of the next month'
);

create temp table day16 as
select public.create_subscription_with_initial_payment(
  p_participant_id := pg_temp.uid(2),
  p_plan_definition_id := pg_temp.uid(90),
  p_starts_at := '2036-12-16',
  p_account_id := pg_temp.uid(12),
  p_create_initial_charge := false,
  p_notes := 'day 16 fixture',
  p_created_by := 'pgtap',
  p_billing_day := 16
) as result;

select is(
  (select (result->>'billing_day')::smallint from day16),
  16::smallint,
  'enrollment stores billing_day 16'
);
select is(
  (select (result->>'next_charge_date')::date from day16),
  '2037-01-16'::date,
  'billing_day 16 without next_charge_date anchors the following 16th'
);

create temp table day16_paid as
select public.create_subscription_with_initial_payment(
  p_participant_id := pg_temp.uid(8),
  p_plan_definition_id := pg_temp.uid(90),
  p_starts_at := '2036-12-16',
  p_account_id := pg_temp.uid(18),
  p_create_initial_charge := true,
  p_notes := 'day 16 paid fixture',
  p_created_by := 'pgtap',
  p_billing_day := 16
) as result;

select is(
  (
    select ch.coverage_end
    from public.charges ch
    where ch.id = (select (result->>'initial_charge_id')::uuid from day16_paid)
  ),
  '2037-01-15'::date,
  'enrollment with billing_day 16 extends the initial charge through Jan 15'
);
select is(
  (select (result->>'next_charge_date')::date from day16_paid),
  '2037-01-16'::date,
  'paid anniversary enrollment stamps next_charge_date at Jan 16'
);

update public.subscriptions
set next_charge_date = '2036-12-16'
where id = (select (result->>'subscription_id')::uuid from day16);

create temp table day16_dec as
select g.*
from private.generate_subscription_charges_as_of('2036-12-16', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from day16);

select is((select count(*) from day16_dec), 1::bigint, 'billing_day 16 generates one December charge');
select is((select coverage_start from day16_dec limit 1), '2036-12-16'::date, 'anniversary coverage starts Dec 16');
select is((select coverage_end from day16_dec limit 1), '2037-01-15'::date, 'anniversary coverage ends Jan 15');
select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from day16)
  ),
  '2037-01-16'::date,
  'billing_day 16 advances next_charge_date to Jan 16'
);
select is(
  (
    select count(*)
    from private.generate_subscription_charges_as_of('2036-12-16', false) g
    where g.subscription_id = (select (result->>'subscription_id')::uuid from day16)
  ),
  0::bigint,
  're-running generate_subscription_charges on Dec 16 creates no second charge'
);
select is(
  (
    select count(*)
    from public.charges
    where subscription_id = (select (result->>'subscription_id')::uuid from day16)
      and status <> 'void'
  ),
  1::bigint,
  'idempotent rerun does not insert a duplicate anniversary charge'
);

create temp table day29 as
select public.create_subscription(
  pg_temp.uid(3),
  pg_temp.uid(90),
  '2037-01-29',
  null,
  pg_temp.uid(13),
  false,
  'day 29 common-year fixture',
  'pgtap'
) as result;

update public.subscriptions
set billing_day = 29, next_charge_date = '2037-01-29'
where id = (select (result->>'subscription_id')::uuid from day29);

create temp table day29_jan as
select g.*
from private.generate_subscription_charges_as_of('2037-01-29', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from day29);

select is((select coverage_start from day29_jan limit 1), '2037-01-29'::date, '29th period starts Jan 29');
select is((select coverage_end from day29_jan limit 1), '2037-02-27'::date, 'Jan 29 coverage ends the day before Feb 28 in a common year');
select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from day29)
  ),
  '2037-02-28'::date,
  'billing_day 29 clamps next_charge_date to Feb 28 in a common year'
);

create temp table day29_feb as
select g.*
from private.generate_subscription_charges_as_of('2037-02-28', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from day29);

select is((select coverage_start from day29_feb limit 1), '2037-02-28'::date, 'clamped February period starts Feb 28');
select is((select coverage_end from day29_feb limit 1), '2037-03-28'::date, 'February coverage ends the day before restored Mar 29');
select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from day29)
  ),
  '2037-03-29'::date,
  'billing_day 29 restores March 29 after a common February clamp'
);

create temp table day29_leap as
select public.create_subscription(
  pg_temp.uid(4),
  pg_temp.uid(90),
  '2040-01-29',
  null,
  pg_temp.uid(14),
  false,
  'day 29 leap-year fixture',
  'pgtap'
) as result;

update public.subscriptions
set billing_day = 29, next_charge_date = '2040-01-29'
where id = (select (result->>'subscription_id')::uuid from day29_leap);

create temp table day29_leap_jan as
select g.*
from private.generate_subscription_charges_as_of('2040-01-29', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from day29_leap);

select is((select coverage_end from day29_leap_jan limit 1), '2040-02-28'::date, 'leap Jan 29 coverage ends the day before Feb 29');
select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from day29_leap)
  ),
  '2040-02-29'::date,
  'billing_day 29 uses Feb 29 in a leap year'
);

create temp table day29_leap_feb as
select g.*
from private.generate_subscription_charges_as_of('2040-02-29', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from day29_leap);

select is((select coverage_end from day29_leap_feb limit 1), '2040-03-28'::date, 'leap February coverage ends the day before Mar 29');
select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from day29_leap)
  ),
  '2040-03-29'::date,
  'billing_day 29 restores March 29 after leap February'
);

create temp table day31 as
select public.create_subscription(
  pg_temp.uid(5),
  pg_temp.uid(90),
  '2037-01-31',
  null,
  pg_temp.uid(15),
  false,
  'day 31 common-year fixture',
  'pgtap'
) as result;

update public.subscriptions
set billing_day = 31, next_charge_date = '2037-01-31'
where id = (select (result->>'subscription_id')::uuid from day31);

create temp table day31_jan as
select g.*
from private.generate_subscription_charges_as_of('2037-01-31', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from day31);

select is((select coverage_end from day31_jan limit 1), '2037-02-27'::date, 'Jan 31 coverage ends the day before Feb 28 in a common year');
select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from day31)
  ),
  '2037-02-28'::date,
  'billing_day 31 clamps next_charge_date to Feb 28 in a common year'
);

create temp table day31_feb as
select g.*
from private.generate_subscription_charges_as_of('2037-02-28', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from day31);

select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from day31)
  ),
  '2037-03-31'::date,
  'billing_day 31 restores March 31 after a common February clamp'
);

create temp table day31_leap as
select public.create_subscription(
  pg_temp.uid(6),
  pg_temp.uid(90),
  '2040-01-31',
  null,
  pg_temp.uid(16),
  false,
  'day 31 leap-year fixture',
  'pgtap'
) as result;

update public.subscriptions
set billing_day = 31, next_charge_date = '2040-01-31'
where id = (select (result->>'subscription_id')::uuid from day31_leap);

create temp table day31_leap_jan as
select g.*
from private.generate_subscription_charges_as_of('2040-01-31', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from day31_leap);

select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from day31_leap)
  ),
  '2040-02-29'::date,
  'billing_day 31 clamps to Feb 29 in a leap year'
);

create temp table day31_leap_feb as
select g.*
from private.generate_subscription_charges_as_of('2040-02-29', false) g
where g.subscription_id = (select (result->>'subscription_id')::uuid from day31_leap);

select is(
  (
    select next_charge_date
    from public.subscriptions
    where id = (select (result->>'subscription_id')::uuid from day31_leap)
  ),
  '2040-03-31'::date,
  'billing_day 31 restores March 31 after leap February'
);

select throws_ok(
  $$select public.create_subscription_with_initial_payment(
    p_participant_id := 'a2000000-0000-4000-8000-000000000007'::uuid,
    p_plan_definition_id := 'a2000000-0000-4000-8000-000000000090'::uuid,
    p_starts_at := '2036-12-01',
    p_account_id := 'a2000000-0000-4000-8000-000000000017'::uuid,
    p_create_initial_charge := false,
    p_billing_day := 0
  )$$,
  'P0001',
  'invalid_billing_day',
  'billing_day 0 is rejected'
);

select throws_ok(
  $$select public.create_subscription_with_initial_payment(
    p_participant_id := 'a2000000-0000-4000-8000-000000000007'::uuid,
    p_plan_definition_id := 'a2000000-0000-4000-8000-000000000090'::uuid,
    p_starts_at := '2036-12-01',
    p_account_id := 'a2000000-0000-4000-8000-000000000017'::uuid,
    p_create_initial_charge := false,
    p_billing_day := 32
  )$$,
  'P0001',
  'invalid_billing_day',
  'billing_day 32 is rejected'
);

select throws_ok(
  $$update public.subscriptions set billing_day = 0
    where id = (select (result->>'subscription_id')::uuid from day16)$$,
  '23514',
  null,
  'check constraint rejects billing_day 0'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.create_subscription_with_initial_payment(uuid,uuid,date,date,uuid,boolean,text,text,integer,text,timestamptz,text,text,boolean,text,text,date,smallint)',
    'execute'
  ),
  'anon cannot execute prepaid enrollment with billing_day'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.create_subscription_with_initial_payment(uuid,uuid,date,date,uuid,boolean,text,text,integer,text,timestamptz,text,text,boolean,text,text,date,smallint)',
    'execute'
  ),
  'service_role can execute prepaid enrollment with billing_day'
);

select * from finish();
rollback;
