-- Formal invoices + per-person billing ledger helpers.
-- In-repo only. Do NOT apply to production (jhxzecxkccqlgyazhsnb is out of bounds).
-- Version 20261201120000 sorts after 20261201103000.
--
-- Adds:
--   charges.participant_id, charges.voided_at, charges.void_reason
--   invoices + invoice_charges + invoice_number_counters
--   view_charge_outstanding, view_person_billing_balance
--   service_role RPCs record_ledger_payment, create_invoice_from_open_charges
--
-- Does NOT add charges.source. A parallel change is expected to add that
-- column; API insert paths set source='manual' and retry without it when the
-- column is missing.
--
-- Rollback (do not ship as a follow-up without operator approval):
--   drop function if exists public.create_invoice_from_open_charges(uuid, uuid, date, date, text, uuid[]);
--   drop function if exists public.record_ledger_payment(uuid, integer, text, text, uuid, timestamptz, text, text);
--   drop function if exists public.charge_attributed_participant_id(uuid);
--   drop function if exists private.next_invoice_number();
--   drop view if exists public.view_person_billing_balance;
--   drop view if exists public.view_charge_outstanding;
--   drop table if exists public.invoice_charges;
--   drop table if exists public.invoices;
--   drop table if exists public.invoice_number_counters;
--   -- drop column is optional and not required to roll the API back:
--   -- alter table public.charges drop column if exists participant_id;
--   -- alter table public.charges drop column if exists voided_at;
--   -- alter table public.charges drop column if exists void_reason;

-- ---------------------------------------------------------------------------
-- Charge attribution + void metadata
-- ---------------------------------------------------------------------------

alter table public.charges
  add column if not exists participant_id uuid references public.participants(id) on delete set null;

alter table public.charges
  add column if not exists voided_at timestamptz;

alter table public.charges
  add column if not exists void_reason text;

comment on column public.charges.participant_id is
  'Optional person this charge is attributed to. Manual ledger charges set this. Subscription charges may also be attributed via subscriptions.participant_id.';

comment on column public.charges.voided_at is
  'Set when status becomes void. Charges are never deleted from the ledger.';

comment on column public.charges.void_reason is
  'Required by the admin void route when status is set to void.';

create index if not exists idx_charges_participant_id
  on public.charges (participant_id)
  where participant_id is not null;

create index if not exists idx_charges_open_due
  on public.charges (account_id, due_at, created_at, id)
  where status = 'open';

-- ---------------------------------------------------------------------------
-- Invoice numbering (gap-safe under concurrency)
-- ---------------------------------------------------------------------------

create table if not exists public.invoice_number_counters (
  id smallint primary key default 1 check (id = 1),
  last_number integer not null default 0 check (last_number >= 0)
);

insert into public.invoice_number_counters (id, last_number)
values (1, 0)
on conflict (id) do nothing;

comment on table public.invoice_number_counters is
  'Single-row counter for formal invoice numbers. UPDATE of id=1 serializes concurrent issuers; rollback restores the number (no gaps).';

create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  invoice_number text not null,
  account_id uuid not null references public.accounts(id) on delete restrict,
  participant_id uuid not null references public.participants(id) on delete restrict,
  issued_at date not null default ((timezone('America/New_York', now()))::date),
  due_at date not null,
  status text not null default 'issued',
  total_cents integer not null,
  currency text not null default 'USD',
  notes text,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint invoices_invoice_number_key unique (invoice_number),
  constraint invoices_status_check check (status in ('issued', 'paid', 'void')),
  constraint invoices_total_cents_check check (total_cents > 0),
  constraint invoices_invoice_number_format check (invoice_number ~ '^INV-[0-9]{4,}$')
);

create index if not exists idx_invoices_participant_issued
  on public.invoices (participant_id, issued_at desc, created_at desc);

create index if not exists idx_invoices_account_issued
  on public.invoices (account_id, issued_at desc);

comment on table public.invoices is
  'Formal numbered invoices (INV-0001, …) for the admin billing ledger. Not personal_finance_entries invoice drafts. In-repo until applied.';

create table if not exists public.invoice_charges (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  charge_id uuid not null references public.charges(id) on delete restrict,
  amount_cents integer not null,
  created_at timestamptz not null default now(),
  constraint invoice_charges_amount_check check (amount_cents > 0),
  constraint invoice_charges_unique unique (invoice_id, charge_id)
);

create index if not exists idx_invoice_charges_charge_id
  on public.invoice_charges (charge_id);

comment on table public.invoice_charges is
  'Invoice line items. amount_cents is the outstanding snapshot at issue time.';

alter table public.invoice_number_counters enable row level security;
alter table public.invoices enable row level security;
alter table public.invoice_charges enable row level security;

drop policy if exists admin_all_invoice_number_counters on public.invoice_number_counters;
create policy admin_all_invoice_number_counters on public.invoice_number_counters
  for all to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));

drop policy if exists admin_all_invoices on public.invoices;
create policy admin_all_invoices on public.invoices
  for all to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));

drop policy if exists admin_all_invoice_charges on public.invoice_charges;
create policy admin_all_invoice_charges on public.invoice_charges
  for all to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));

grant select, insert, update, delete on public.invoice_number_counters to service_role;
grant select, insert, update, delete on public.invoices to service_role;
grant select, insert, update, delete on public.invoice_charges to service_role;

-- ---------------------------------------------------------------------------
-- Helpers + views
-- ---------------------------------------------------------------------------

create or replace function public.charge_attributed_participant_id(p_charge_id uuid)
returns uuid
language sql
stable
set search_path = public
as $$
  select coalesce(c.participant_id, s.participant_id)
  from public.charges c
  left join public.subscriptions s on s.id = c.subscription_id
  where c.id = p_charge_id
$$;

comment on function public.charge_attributed_participant_id(uuid) is
  'Person a charge belongs to: charges.participant_id, else the linked subscription''s participant.';

revoke all on function public.charge_attributed_participant_id(uuid) from public;
revoke all on function public.charge_attributed_participant_id(uuid) from anon;
revoke all on function public.charge_attributed_participant_id(uuid) from authenticated;
grant execute on function public.charge_attributed_participant_id(uuid) to service_role;

create or replace view public.view_charge_outstanding
with (security_invoker = on) as
select
  c.id as charge_id,
  c.account_id,
  coalesce(c.participant_id, s.participant_id) as participant_id,
  c.subscription_id,
  c.status,
  c.due_at,
  c.created_at,
  c.amount_cents,
  c.charge_kind,
  c.notes,
  coalesce(n.net_due_cents, c.amount_cents) as net_due_cents,
  coalesce(a.allocated_cents, 0) as allocated_cents,
  greatest(
    0,
    coalesce(n.net_due_cents, c.amount_cents) - coalesce(a.allocated_cents, 0)
  )::integer as outstanding_cents
from public.charges c
left join public.subscriptions s on s.id = c.subscription_id
left join public.view_charge_net n on n.charge_id = c.id
left join (
  select
    pa.charge_id,
    coalesce(sum(pa.amount_cents), 0)::integer as allocated_cents
  from public.payment_allocations pa
  group by pa.charge_id
) a on a.charge_id = c.id
where c.status is distinct from 'void';

comment on view public.view_charge_outstanding is
  'Non-void charges with remaining cents after net due minus payment allocations.';

create or replace view public.view_person_billing_balance
with (security_invoker = on) as
select
  p.id as participant_id,
  p.full_name,
  p.email,
  p.cell_phone,
  coalesce((
    select sum(o.outstanding_cents)::integer
    from public.view_charge_outstanding o
    where o.participant_id = p.id
      and o.status = 'open'
  ), 0) as balance_owed_cents
from public.participants p
where p.merged_into_participant_id is null;

comment on view public.view_person_billing_balance is
  'Unmerged people with integer-cent open balance for the admin billing people list.';

grant select on public.view_charge_outstanding to service_role;
grant select on public.view_person_billing_balance to service_role;

create or replace function private.next_invoice_number()
returns text
language plpgsql
set search_path = public, private
as $$
declare
  v_n integer;
begin
  insert into public.invoice_number_counters (id, last_number)
  values (1, 0)
  on conflict (id) do nothing;

  -- Row lock from UPDATE serializes concurrent issuers. A rolled-back
  -- transaction restores last_number, so numbers do not gap.
  update public.invoice_number_counters
  set last_number = last_number + 1
  where id = 1
  returning last_number into v_n;

  if v_n is null then
    raise exception 'invoice_number_counter_missing';
  end if;

  return 'INV-' || lpad(v_n::text, 4, '0');
end;
$$;

comment on function private.next_invoice_number() is
  'Gap-safe INV-0001 numbering. Call inside the invoice-create transaction.';

revoke all on function private.next_invoice_number() from public;
revoke all on function private.next_invoice_number() from anon;
revoke all on function private.next_invoice_number() from authenticated;
grant execute on function private.next_invoice_number() to service_role;

-- ---------------------------------------------------------------------------
-- record_ledger_payment: oldest-open-first allocation + receipt
-- ---------------------------------------------------------------------------

create or replace function public.record_ledger_payment(
  p_participant_id uuid,
  p_amount_cents integer,
  p_method text,
  p_issued_by text,
  p_account_id uuid default null,
  p_paid_at timestamptz default null,
  p_notes text default null,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_account_id uuid;
  v_balance integer := 0;
  v_remaining integer;
  v_headroom integer;
  v_net integer;
  v_allocated integer;
  v_apply integer;
  v_charge record;
  v_allocations jsonb := '[]'::jsonb;
  v_result jsonb;
begin
  if p_participant_id is null then
    raise exception 'person_id_required';
  end if;
  if p_amount_cents is null or p_amount_cents <= 0 then
    raise exception 'invalid_amount_cents';
  end if;
  if p_method is null or p_method not in ('cash', 'card', 'other') then
    raise exception 'invalid_payment_method';
  end if;
  if p_issued_by is null or length(btrim(p_issued_by)) = 0 then
    raise exception 'issued_by_required';
  end if;

  perform 1 from public.participants p where p.id = p_participant_id;
  if not found then
    raise exception 'participant_not_found';
  end if;

  if p_account_id is not null then
    if not exists (
      select 1
      from public.account_members m
      where m.account_id = p_account_id
        and m.participant_id = p_participant_id
    ) then
      raise exception 'not_account_member';
    end if;
    v_account_id := p_account_id;
  else
    select c.account_id
      into v_account_id
    from public.charges c
    left join public.subscriptions s on s.id = c.subscription_id
    where c.status = 'open'
      and coalesce(c.participant_id, s.participant_id) = p_participant_id
    order by c.due_at asc, c.created_at asc, c.id asc
    limit 1;

    if v_account_id is null then
      select m.account_id
        into v_account_id
      from public.account_members m
      join public.accounts a on a.id = m.account_id
      where m.participant_id = p_participant_id
      order by
        case
          when a.status = 'active' and m.role in ('payer', 'guardian') then 0
          when a.status = 'active' then 1
          else 2
        end,
        m.created_at asc
      limit 1;
    end if;
  end if;

  if v_account_id is null then
    raise exception 'account_not_found';
  end if;

  -- Lock this person's open charges on the account in id order (deadlock-safe
  -- with record_payment), then allocate in due_at order.
  perform c.id
  from public.charges c
  left join public.subscriptions s on s.id = c.subscription_id
  where c.account_id = v_account_id
    and c.status = 'open'
    and coalesce(c.participant_id, s.participant_id) = p_participant_id
  order by c.id
  for update of c;

  for v_charge in
    select c.id
    from public.charges c
    left join public.subscriptions s on s.id = c.subscription_id
    where c.account_id = v_account_id
      and c.status = 'open'
      and coalesce(c.participant_id, s.participant_id) = p_participant_id
    order by c.due_at asc, c.created_at asc, c.id asc
  loop
    select coalesce(
      (select vcn.net_due_cents from public.view_charge_net vcn where vcn.charge_id = v_charge.id),
      (select c.amount_cents from public.charges c where c.id = v_charge.id),
      0
    ) into v_net;

    select coalesce(sum(pa.amount_cents), 0)::integer into v_allocated
    from public.payment_allocations pa
    where pa.charge_id = v_charge.id;

    v_headroom := greatest(0, v_net - v_allocated);
    v_balance := v_balance + v_headroom;
  end loop;

  if v_balance <= 0 then
    raise exception 'nothing_owed' using
      detail = jsonb_build_object('balance_owed_cents', 0)::text;
  end if;
  if p_amount_cents > v_balance then
    raise exception 'overpayment_not_allowed' using
      detail = jsonb_build_object('balance_owed_cents', v_balance)::text;
  end if;

  v_remaining := p_amount_cents;
  for v_charge in
    select c.id
    from public.charges c
    left join public.subscriptions s on s.id = c.subscription_id
    where c.account_id = v_account_id
      and c.status = 'open'
      and coalesce(c.participant_id, s.participant_id) = p_participant_id
    order by c.due_at asc, c.created_at asc, c.id asc
  loop
    exit when v_remaining <= 0;

    select coalesce(
      (select vcn.net_due_cents from public.view_charge_net vcn where vcn.charge_id = v_charge.id),
      (select c.amount_cents from public.charges c where c.id = v_charge.id),
      0
    ) into v_net;

    select coalesce(sum(pa.amount_cents), 0)::integer into v_allocated
    from public.payment_allocations pa
    where pa.charge_id = v_charge.id;

    v_headroom := greatest(0, v_net - v_allocated);
    if v_headroom <= 0 then
      continue;
    end if;

    v_apply := least(v_remaining, v_headroom);
    v_allocations := v_allocations || jsonb_build_array(
      jsonb_build_object('charge_id', v_charge.id, 'amount_cents', v_apply)
    );
    v_remaining := v_remaining - v_apply;
  end loop;

  if v_remaining <> 0 or jsonb_array_length(v_allocations) = 0 then
    raise exception 'allocation_failed';
  end if;

  v_result := public.record_payment(
    v_account_id,
    p_amount_cents,
    p_method,
    btrim(p_issued_by),
    v_allocations,
    p_paid_at,
    null,
    nullif(btrim(coalesce(p_notes, '')), ''),
    true,
    nullif(btrim(coalesce(p_idempotency_key, '')), '')
  );

  return jsonb_build_object(
    'payment_id', v_result->>'payment_id',
    'receipt_id', v_result->>'receipt_id',
    'account_id', v_account_id,
    'participant_id', p_participant_id,
    'amount_cents', p_amount_cents,
    'allocations', v_allocations,
    'balance_owed_cents', v_balance - p_amount_cents
  );
end;
$$;

comment on function public.record_ledger_payment(uuid, integer, text, text, uuid, timestamptz, text, text) is
  'Apply a cash/card/other payment to a person''s oldest open charges first, always issuing a money_in receipt. Blocks nothing-owed and overpayment. Service-role only. Repo-only until applied.';

revoke all on function public.record_ledger_payment(uuid, integer, text, text, uuid, timestamptz, text, text) from public;
revoke all on function public.record_ledger_payment(uuid, integer, text, text, uuid, timestamptz, text, text) from anon;
revoke all on function public.record_ledger_payment(uuid, integer, text, text, uuid, timestamptz, text, text) from authenticated;
grant execute on function public.record_ledger_payment(uuid, integer, text, text, uuid, timestamptz, text, text) to service_role;

-- ---------------------------------------------------------------------------
-- create_invoice_from_open_charges
-- ---------------------------------------------------------------------------

create or replace function public.create_invoice_from_open_charges(
  p_participant_id uuid,
  p_account_id uuid default null,
  p_due_at date default null,
  p_issued_at date default null,
  p_created_by text default null,
  p_charge_ids uuid[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_account_id uuid;
  v_issued_at date;
  v_due_at date;
  v_invoice_id uuid;
  v_number text;
  v_total integer := 0;
  v_charge record;
  v_headroom integer;
  v_ids uuid[] := '{}';
  v_lines jsonb := '[]'::jsonb;
  v_max_due date;
begin
  if p_participant_id is null then
    raise exception 'person_id_required';
  end if;

  perform 1 from public.participants p where p.id = p_participant_id;
  if not found then
    raise exception 'participant_not_found';
  end if;

  if p_account_id is not null then
    if not exists (
      select 1
      from public.account_members m
      where m.account_id = p_account_id
        and m.participant_id = p_participant_id
    ) then
      raise exception 'not_account_member';
    end if;
    v_account_id := p_account_id;
  else
    select c.account_id
      into v_account_id
    from public.charges c
    left join public.subscriptions s on s.id = c.subscription_id
    where c.status = 'open'
      and coalesce(c.participant_id, s.participant_id) = p_participant_id
    order by c.due_at asc, c.created_at asc, c.id asc
    limit 1;

    if v_account_id is null then
      select m.account_id
        into v_account_id
      from public.account_members m
      join public.accounts a on a.id = m.account_id
      where m.participant_id = p_participant_id
      order by
        case
          when a.status = 'active' and m.role in ('payer', 'guardian') then 0
          when a.status = 'active' then 1
          else 2
        end,
        m.created_at asc
      limit 1;
    end if;
  end if;

  if v_account_id is null then
    raise exception 'account_not_found';
  end if;

  v_issued_at := coalesce(p_issued_at, (timezone('America/New_York', now()))::date);
  v_due_at := p_due_at;

  perform c.id
  from public.charges c
  left join public.subscriptions s on s.id = c.subscription_id
  where c.account_id = v_account_id
    and c.status = 'open'
    and coalesce(c.participant_id, s.participant_id) = p_participant_id
    and (p_charge_ids is null or c.id = any (p_charge_ids))
  order by c.id
  for update of c;

  if p_charge_ids is not null then
    if exists (
      select 1
      from unnest(p_charge_ids) as wanted(id)
      where not exists (
        select 1
        from public.charges c
        left join public.subscriptions s on s.id = c.subscription_id
        where c.id = wanted.id
          and c.account_id = v_account_id
          and c.status = 'open'
          and coalesce(c.participant_id, s.participant_id) = p_participant_id
      )
    ) then
      raise exception 'charge_not_found';
    end if;
  end if;

  for v_charge in
    select
      c.id,
      c.due_at,
      greatest(
        0,
        coalesce(
          (select vcn.net_due_cents from public.view_charge_net vcn where vcn.charge_id = c.id),
          c.amount_cents,
          0
        )
        - coalesce((select sum(pa.amount_cents) from public.payment_allocations pa where pa.charge_id = c.id), 0)
      )::integer as outstanding_cents
    from public.charges c
    left join public.subscriptions s on s.id = c.subscription_id
    where c.account_id = v_account_id
      and c.status = 'open'
      and coalesce(c.participant_id, s.participant_id) = p_participant_id
      and (p_charge_ids is null or c.id = any (p_charge_ids))
      and not exists (
        select 1
        from public.invoice_charges ic
        join public.invoices i on i.id = ic.invoice_id
        where ic.charge_id = c.id
          and i.status is distinct from 'void'
      )
    order by c.due_at asc, c.created_at asc, c.id asc
  loop
    v_headroom := v_charge.outstanding_cents;
    if v_headroom <= 0 then
      continue;
    end if;
    v_lines := v_lines || jsonb_build_array(
      jsonb_build_object(
        'charge_id', v_charge.id,
        'amount_cents', v_headroom,
        'due_at', v_charge.due_at
      )
    );
    v_total := v_total + v_headroom;
    v_ids := array_append(v_ids, v_charge.id);
    if v_max_due is null or v_charge.due_at > v_max_due then
      v_max_due := v_charge.due_at;
    end if;
  end loop;

  if v_total <= 0 or coalesce(array_length(v_ids, 1), 0) = 0 then
    raise exception 'nothing_to_invoice';
  end if;

  if v_due_at is null then
    v_due_at := coalesce(v_max_due, v_issued_at);
  end if;

  v_number := private.next_invoice_number();

  insert into public.invoices (
    invoice_number,
    account_id,
    participant_id,
    issued_at,
    due_at,
    status,
    total_cents,
    currency,
    created_by
  )
  values (
    v_number,
    v_account_id,
    p_participant_id,
    v_issued_at,
    v_due_at,
    'issued',
    v_total,
    'USD',
    nullif(btrim(coalesce(p_created_by, '')), '')
  )
  returning id into v_invoice_id;

  insert into public.invoice_charges (invoice_id, charge_id, amount_cents)
  select
    v_invoice_id,
    (elem->>'charge_id')::uuid,
    (elem->>'amount_cents')::integer
  from jsonb_array_elements(v_lines) as elem
  order by (elem->>'due_at')::date asc, (elem->>'charge_id')::uuid asc;

  return jsonb_build_object(
    'invoice_id', v_invoice_id,
    'invoice_number', v_number,
    'account_id', v_account_id,
    'participant_id', p_participant_id,
    'issued_at', v_issued_at,
    'due_at', v_due_at,
    'status', 'issued',
    'total_cents', v_total,
    'currency', 'USD',
    'charge_ids', to_jsonb(v_ids)
  );
end;
$$;

comment on function public.create_invoice_from_open_charges(uuid, uuid, date, date, text, uuid[]) is
  'Issue a gap-safe INV-0001-style invoice from a person''s open uninvoiced charges. Service-role only. Repo-only until applied.';

revoke all on function public.create_invoice_from_open_charges(uuid, uuid, date, date, text, uuid[]) from public;
revoke all on function public.create_invoice_from_open_charges(uuid, uuid, date, date, text, uuid[]) from anon;
revoke all on function public.create_invoice_from_open_charges(uuid, uuid, date, date, text, uuid[]) from authenticated;
grant execute on function public.create_invoice_from_open_charges(uuid, uuid, date, date, text, uuid[]) to service_role;
