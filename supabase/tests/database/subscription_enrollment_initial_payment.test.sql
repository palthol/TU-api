begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

create function pg_temp.uid(n integer) returns uuid language sql immutable as $$
  select ('b2000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

insert into public.participants (id, full_name, date_of_birth, email)
select pg_temp.uid(n), '[TU-TEST] Prepaid enroll ' || n, '1990-01-01', 'prepaid-enroll-' || n || '@tu-test.invalid'
from generate_series(1, 4) n;

insert into public.accounts (id, status, primary_contact_name)
select pg_temp.uid(10 + n), 'active', '[TU-TEST] Prepaid payer ' || n
from generate_series(1, 4) n;

insert into public.account_members (account_id, participant_id, role)
select pg_temp.uid(10 + n), pg_temp.uid(n), 'member'
from generate_series(1, 4) n;

insert into public.plan_definitions (id, name, description, plan_category, billing_cadence, price_cents, currency, is_active)
values
  (pg_temp.uid(90), '[TU-TEST] Prepaid Monthly', 'Isolated prepaid enrollment plan.', 'group', 'monthly', 10000, 'USD', true);

-- Unpaid enrollment still creates an open first-period charge (existing behavior).
create temp table unpaid as
select public.create_subscription(
  pg_temp.uid(1),
  pg_temp.uid(90),
  (now() at time zone 'America/New_York')::date,
  null,
  pg_temp.uid(11),
  true,
  'unpaid fixture',
  'pgtap'
) as result;

select is(
  (
    select ch.status
    from public.charges ch
    where ch.id = (select (result->>'initial_charge_id')::uuid from unpaid)
  ),
  'open',
  'enrollment without prepaid leaves the initial charge open'
);
select ok(
  exists (
    select 1
    from public.view_payer_payment_reminders r
    where r.charge_id = (select (result->>'initial_charge_id')::uuid from unpaid)
  ),
  'unpaid initial charge appears in payer payment reminders'
);

create temp table prepaid as
select public.create_subscription_with_initial_payment(
  pg_temp.uid(2),
  pg_temp.uid(90),
  (now() at time zone 'America/New_York')::date,
  null,
  pg_temp.uid(12),
  true,
  'prepaid fixture',
  'pgtap',
  10000,
  'card',
  now(),
  'paylink_synthetic_fixture',
  'prepaid first period',
  true,
  'pgtap',
  null,
  null
) as result;

select isnt(
  (select result->>'payment_id' from prepaid),
  null,
  'prepaid enrollment returns a payment_id'
);
select isnt(
  (select result->>'receipt_id' from prepaid),
  null,
  'prepaid enrollment issues a money_in receipt'
);
select is(
  (
    select ch.status
    from public.charges ch
    where ch.id = (select (result->>'initial_charge_id')::uuid from prepaid)
  ),
  'paid',
  'prepaid enrollment marks the initial charge paid'
);
select is(
  (
    select pa.amount_cents
    from public.payment_allocations pa
    where pa.payment_id = (select (result->>'payment_id')::uuid from prepaid)
      and pa.charge_id = (select (result->>'initial_charge_id')::uuid from prepaid)
  ),
  10000,
  'prepaid payment is allocated to the initial charge'
);
select is(
  (
    select p.method
    from public.payments p
    where p.id = (select (result->>'payment_id')::uuid from prepaid)
  ),
  'card',
  'prepaid payment stores the requested method'
);
select ok(
  not exists (
    select 1
    from public.view_payer_payment_reminders r
    where r.charge_id = (select (result->>'initial_charge_id')::uuid from prepaid)
  ),
  'settled prepaid charge does not appear in payer payment reminders'
);

create temp table anchored as
select public.create_subscription_with_initial_payment(
  pg_temp.uid(3),
  pg_temp.uid(90),
  '2036-01-10',
  null,
  pg_temp.uid(13),
  true,
  'anchor fixture',
  'pgtap',
  10000,
  'cash',
  '2036-01-10T15:00:00+00'::timestamptz,
  null,
  null,
  true,
  'pgtap',
  null,
  '2036-02-10'
) as result;

select is(
  (select (result->>'next_charge_date')::date from anchored),
  '2036-02-10'::date,
  'prepaid enrollment can set a non-1st next_charge_date'
);
select is(
  (
    select ch.coverage_end
    from public.charges ch
    where ch.id = (select (result->>'initial_charge_id')::uuid from anchored)
  ),
  '2036-02-09'::date,
  'prepaid billing anchor extends initial coverage through the day before next_charge_date'
);
select is(
  (
    select ch.status
    from public.charges ch
    where ch.id = (select (result->>'initial_charge_id')::uuid from anchored)
  ),
  'paid',
  'anchored prepaid charge is still settled'
);

select throws_ok(
  $$select public.create_subscription_with_initial_payment(
    pg_temp.uid(4), pg_temp.uid(90), current_date, null, pg_temp.uid(14), true,
    'bad amount', 'pgtap', 0, 'card', null, null, null, true, 'pgtap', null, null
  )$$,
  'P0001',
  'invalid_amount_cents',
  'zero prepaid amount is rejected'
);
select throws_ok(
  $$select public.create_subscription_with_initial_payment(
    pg_temp.uid(4), pg_temp.uid(90), current_date, null, pg_temp.uid(14), true,
    'bad method', 'pgtap', 10000, 'bitcoin', null, null, null, true, 'pgtap', null, null
  )$$,
  'P0001',
  'invalid_payment_method',
  'unknown prepaid method is rejected'
);
select throws_ok(
  $$select public.create_subscription_with_initial_payment(
    pg_temp.uid(4), pg_temp.uid(90), '2036-03-10', null, pg_temp.uid(14), true,
    'bad date', 'pgtap', 10000, 'card', null, null, null, true, 'pgtap', null, '2036-03-10'
  )$$,
  'P0001',
  'invalid_next_charge_date',
  'next_charge_date on the coverage start is rejected'
);
select is(
  (select count(*) from public.subscriptions where participant_id = pg_temp.uid(4)),
  0::bigint,
  'rejected prepaid enrollment creates no subscription'
);
select is(
  (select count(*) from public.charges where account_id = pg_temp.uid(14)),
  0::bigint,
  'rejected prepaid enrollment creates no charge'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.create_subscription_with_initial_payment(uuid,uuid,date,date,uuid,boolean,text,text,integer,text,timestamptz,text,text,boolean,text,text,date,smallint)',
    'execute'
  ),
  'anon cannot execute prepaid enrollment RPC'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.create_subscription_with_initial_payment(uuid,uuid,date,date,uuid,boolean,text,text,integer,text,timestamptz,text,text,boolean,text,text,date,smallint)',
    'execute'
  ),
  'authenticated cannot execute prepaid enrollment RPC'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.create_subscription_with_initial_payment(uuid,uuid,date,date,uuid,boolean,text,text,integer,text,timestamptz,text,text,boolean,text,text,date,smallint)',
    'execute'
  ),
  'service_role can execute prepaid enrollment RPC'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.create_subscription(uuid,uuid,date,date,uuid,boolean,text,text)',
    'execute'
  ),
  'legacy create_subscription remains service-only'
);

select * from finish();
rollback;
