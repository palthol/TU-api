begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

create function pg_temp.uid(n integer) returns uuid language sql immutable as $$
  select ('c3000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

select has_column('public', 'invoices', 'sent_at', 'invoices.sent_at exists');

insert into public.participants (id, full_name, date_of_birth, email)
values (pg_temp.uid(1), '[TU-TEST] Invoice Sent Pat', '1992-03-03', 'invoice.sent.pat@tu-test.invalid');

insert into public.accounts (id, status, primary_contact_name)
values (pg_temp.uid(10), 'active', '[TU-TEST] Invoice Sent household');

insert into public.account_members (account_id, participant_id, role)
values (pg_temp.uid(10), pg_temp.uid(1), 'member');

insert into public.invoices (
  id, invoice_number, account_id, participant_id, issued_at, due_at, status, total_cents, currency
)
values
  (pg_temp.uid(21), 'INV-9101', pg_temp.uid(10), pg_temp.uid(1), '2026-12-01', '2026-12-15', 'issued', 2500, 'USD'),
  (pg_temp.uid(22), 'INV-9102', pg_temp.uid(10), pg_temp.uid(1), '2026-12-02', '2026-12-16', 'paid', 1800, 'USD'),
  (pg_temp.uid(23), 'INV-9103', pg_temp.uid(10), pg_temp.uid(1), '2026-12-03', '2026-12-17', 'void', 900, 'USD');

select is(
  (select sent_at from public.invoices where id = pg_temp.uid(21)),
  null,
  'existing issued invoices keep a null sent_at'
);

update public.invoices
set status = 'sent', sent_at = '2026-12-04T15:00:00Z'
where id = pg_temp.uid(21);

select is(
  (select status from public.invoices where id = pg_temp.uid(21)),
  'sent',
  'issued invoices can transition to sent'
);
select is(
  (select sent_at from public.invoices where id = pg_temp.uid(21)),
  '2026-12-04T15:00:00Z'::timestamptz,
  'sent_at is stored when status becomes sent'
);

insert into public.invoices (
  id, invoice_number, account_id, participant_id, issued_at, due_at, status, total_cents, sent_at
)
values (
  pg_temp.uid(24), 'INV-9104', pg_temp.uid(10), pg_temp.uid(1), '2026-12-05', '2026-12-20', 'sent', 1200, now()
);

select is(
  (select count(*)::integer from public.invoices where status = 'sent' and participant_id = pg_temp.uid(1)),
  2,
  'sent invoices can be listed by status'
);

select is(
  (select status from public.invoices where id = pg_temp.uid(22)),
  'paid',
  'paid invoices remain paid after sent status is allowed'
);
select is(
  (select status from public.invoices where id = pg_temp.uid(23)),
  'void',
  'void invoices remain void after sent status is allowed'
);

select throws_ok(
  $$insert into public.invoices (
    id, invoice_number, account_id, participant_id, issued_at, due_at, status, total_cents
  ) values (
    'c3000000-0000-4000-8000-000000000099'::uuid,
    'INV-9109',
    'c3000000-0000-4000-8000-000000000010'::uuid,
    'c3000000-0000-4000-8000-000000000001'::uuid,
    '2026-12-06',
    '2026-12-21',
    'draft',
    500
  )$$,
  '23514',
  'new row for relation "invoices" violates check constraint "invoices_status_check"',
  'invoices_status_check still rejects unknown statuses'
);

select * from finish();
rollback;
