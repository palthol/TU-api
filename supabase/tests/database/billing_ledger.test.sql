begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

create function pg_temp.uid(n integer) returns uuid language sql immutable as $$
  select ('a0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

select has_column('public', 'charges', 'participant_id', 'charges.participant_id exists');
select has_column('public', 'charges', 'voided_at', 'charges.voided_at exists');
select has_column('public', 'charges', 'void_reason', 'charges.void_reason exists');
select has_table('public', 'invoices', 'invoices table exists');
select has_table('public', 'invoice_charges', 'invoice_charges table exists');
select has_table('public', 'invoice_number_counters', 'invoice_number_counters table exists');
select has_view('public', 'view_charge_outstanding', 'view_charge_outstanding exists');
select has_view('public', 'view_person_billing_balance', 'view_person_billing_balance exists');

select ok(
  not has_function_privilege(
    'anon',
    'public.record_ledger_payment(uuid, integer, text, text, uuid, timestamptz, text, text)',
    'execute'
  ),
  'anonymous cannot record ledger payments'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.record_ledger_payment(uuid, integer, text, text, uuid, timestamptz, text, text)',
    'execute'
  ),
  'authenticated cannot record ledger payments'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.record_ledger_payment(uuid, integer, text, text, uuid, timestamptz, text, text)',
    'execute'
  ),
  'service_role can record ledger payments'
);
select ok(
  has_function_privilege(
    'service_role',
    'public.create_invoice_from_open_charges(uuid, uuid, date, date, text, uuid[])',
    'execute'
  ),
  'service_role can create invoices'
);
select ok(
  not has_function_privilege(
    'anon',
    'public.create_invoice_from_open_charges(uuid, uuid, date, date, text, uuid[])',
    'execute'
  ),
  'anonymous cannot create invoices'
);

insert into public.participants (id, full_name, date_of_birth, email)
values
  (pg_temp.uid(1), '[TU-TEST] Alex Billtest', '1990-01-01', 'alex.billtest@tu-test.invalid'),
  (pg_temp.uid(2), '[TU-TEST] Sam Faketest', '1991-02-02', 'sam.faketest@tu-test.invalid');

insert into public.accounts (id, status, primary_contact_name)
values (pg_temp.uid(10), 'active', '[TU-TEST] Alex Billtest household');

insert into public.account_members (account_id, participant_id, role)
values
  (pg_temp.uid(10), pg_temp.uid(1), 'member'),
  (pg_temp.uid(10), pg_temp.uid(2), 'member');

insert into public.charges (
  id, account_id, participant_id, amount_cents, coverage_start, coverage_end, due_at, status, notes, charge_kind
)
values
  (pg_temp.uid(21), pg_temp.uid(10), pg_temp.uid(1), 3000, '2026-01-01', '2026-01-01', '2026-01-01', 'open', 'oldest open', 'manual'),
  (pg_temp.uid(22), pg_temp.uid(10), pg_temp.uid(1), 5000, '2026-02-01', '2026-02-01', '2026-02-01', 'open', 'newer open', 'manual'),
  (pg_temp.uid(23), pg_temp.uid(10), pg_temp.uid(1), 2000, '2026-03-01', '2026-03-01', '2026-03-01', 'open', 'newest open', 'manual');

select is(
  (select balance_owed_cents from public.view_person_billing_balance where participant_id = pg_temp.uid(1)),
  10000,
  'person balance is the sum of open outstanding charges'
);
select is(
  (select balance_owed_cents from public.view_person_billing_balance where participant_id = pg_temp.uid(2)),
  0,
  'person with no charges has a zero balance'
);

select throws_ok(
  $$select public.record_ledger_payment(pg_temp.uid(2), 100, 'cash', 'pgtap')$$,
  'P0001',
  'nothing_owed',
  'payment is blocked when the person owes nothing'
);

select throws_ok(
  $$select public.record_ledger_payment(pg_temp.uid(1), 10001, 'cash', 'pgtap')$$,
  'P0001',
  'overpayment_not_allowed',
  'payment is blocked when the amount exceeds the open balance'
);

create temp table paid_oldest as
select public.record_ledger_payment(pg_temp.uid(1), 3000, 'cash', 'pgtap') as result;

select is(
  (select result->>'receipt_id' is not null from paid_oldest),
  true,
  'ledger payment always creates a receipt'
);
select is(
  (select result->'allocations'->0->>'charge_id' from paid_oldest),
  pg_temp.uid(21)::text,
  'first allocation hits the oldest open charge'
);
select is(
  (select jsonb_array_length(result->'allocations') from paid_oldest),
  1,
  'exact oldest-charge payment does not spill'
);
select is(
  (select status from public.charges where id = pg_temp.uid(21)),
  'paid',
  'oldest charge is marked paid when fully allocated'
);
select is(
  (select count(*)::integer from public.receipts where id = (select (result->>'receipt_id')::uuid from paid_oldest)),
  1,
  'receipt row exists for the ledger payment'
);

create temp table paid_split as
select public.record_ledger_payment(pg_temp.uid(1), 6000, 'card', 'pgtap') as result;

select is(
  (select jsonb_array_length(result->'allocations') from paid_split),
  2,
  'payment splits across remaining oldest-first charges'
);
select is(
  (select result->'allocations'->0->>'charge_id' from paid_split),
  pg_temp.uid(22)::text,
  'split starts at the next oldest open charge'
);
select is(
  (select (result->'allocations'->0->>'amount_cents')::integer from paid_split),
  5000,
  'split fills the older remaining charge first'
);
select is(
  (select (result->'allocations'->1->>'amount_cents')::integer from paid_split),
  1000,
  'split remainder goes to the next charge'
);
select is(
  (select (result->>'balance_owed_cents')::integer from paid_split),
  1000,
  'returned balance is what remains after the split'
);

create temp table first_invoice as
select public.create_invoice_from_open_charges(pg_temp.uid(1)) as result;

select is(
  (select result->>'invoice_number' from first_invoice),
  'INV-0001',
  'first invoice is INV-0001'
);
select is(
  (select (result->>'total_cents')::integer from first_invoice),
  1000,
  'invoice total is the remaining open outstanding'
);
select is(
  (select result->'charge_ids'->0 from first_invoice),
  to_jsonb(pg_temp.uid(23)::text),
  'invoice links the remaining open charge'
);

insert into public.charges (
  id, account_id, participant_id, amount_cents, coverage_start, coverage_end, due_at, status, notes, charge_kind
)
values
  (pg_temp.uid(24), pg_temp.uid(10), pg_temp.uid(1), 1500, '2026-04-01', '2026-04-01', '2026-04-01', 'open', 'later owed', 'manual');

create temp table second_invoice as
select public.create_invoice_from_open_charges(pg_temp.uid(1)) as result;

select is(
  (select result->>'invoice_number' from second_invoice),
  'INV-0002',
  'second invoice is INV-0002 with no gap'
);
select is(
  (select count(*)::integer from public.invoices where participant_id = pg_temp.uid(1)),
  2,
  'two formal invoices exist'
);

select throws_ok(
  $$select public.create_invoice_from_open_charges(pg_temp.uid(1))$$,
  'P0001',
  'nothing_to_invoice',
  'a third invoice is blocked while remaining open charges are already invoiced'
);

update public.charges
set status = 'void', voided_at = now(), void_reason = 'wrong person'
where id = pg_temp.uid(24);

select is(
  (select count(*)::integer from public.charges where id = pg_temp.uid(24)),
  1,
  'voiding a charge does not delete the row'
);
select is(
  (select status from public.charges where id = pg_temp.uid(24)),
  'void',
  'voided charge status is void'
);
select is(
  (select void_reason from public.charges where id = pg_temp.uid(24)),
  'wrong person',
  'void reason is stored on the charge'
);

select * from finish();
rollback;
