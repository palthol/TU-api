-- Anniversary-day billing for plan-based recurrence.
-- In-repo only. Do NOT apply to production without explicit operator approval.
-- Timestamp sorts after 20261211191000.
--
-- Adds:
--   subscriptions.billing_day smallint (nullable 1..31)
--   private.subscription_anniversary_in_month(billing_day, month)
--   generate_subscription_charges uses billing_day when set; NULL keeps
--   calendar-month period ends (existing behavior)
--   create_subscription_with_initial_payment optional p_billing_day
--
-- Rollback (do not ship as a follow-up without operator approval):
--   drop function if exists public.create_subscription_with_initial_payment(
--     uuid, uuid, date, date, uuid, boolean, text, text,
--     integer, text, timestamptz, text, text, boolean, text, text, date, integer
--   );
--   -- restore the 17-arg prepaid helper from 20261211184500
--   -- restore generate_subscription_charges_as_of from 20261201234420
--   drop function if exists private.subscription_anniversary_in_month(integer, date);
--   alter table public.subscriptions drop constraint if exists check_subscription_billing_day;
--   alter table public.subscriptions drop column if exists billing_day;

-- ---------------------------------------------------------------------------
-- Schema
-- ---------------------------------------------------------------------------

alter table public.subscriptions
  add column if not exists billing_day smallint;

comment on column public.subscriptions.billing_day is
  'Anniversary day of month (1-31) for recurring charges. NULL keeps calendar-month billing (period ends on the last day of the month containing next_charge_date). When set, the next period starts on this day in the following calendar month, clamped to that month''s last day.';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'check_subscription_billing_day'
      and conrelid = 'public.subscriptions'::regclass
  ) then
    alter table public.subscriptions
      add constraint check_subscription_billing_day
      check (billing_day is null or (billing_day >= 1 and billing_day <= 31));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Anniversary helper: clamp billing_day into p_month independently of the
-- previous period's clamped date (Jan 29 → Feb 28 → Mar 29 in a common year).
-- integer (not smallint) so literal 16 matches without a cast.
-- ---------------------------------------------------------------------------

drop function if exists private.subscription_anniversary_in_month(smallint, date);

create or replace function private.subscription_anniversary_in_month(
  p_billing_day integer,
  p_month date
)
returns date
language sql
immutable
strict
set search_path = pg_catalog
as $$
  select date_trunc('month', p_month::timestamp)::date
    + (
        least(
          p_billing_day::integer,
          extract(
            day from (date_trunc('month', p_month::timestamp) + interval '1 month' - interval '1 day')
          )::integer
        ) - 1
      );
$$;

comment on function private.subscription_anniversary_in_month(integer, date) is
  'Date in p_month whose day is LEAST(billing_day, last day of that month). Used by anniversary subscription billing.';

revoke all on function private.subscription_anniversary_in_month(integer, date) from public;
revoke all on function private.subscription_anniversary_in_month(integer, date) from anon;
revoke all on function private.subscription_anniversary_in_month(integer, date) from authenticated;
grant execute on function private.subscription_anniversary_in_month(integer, date) to service_role;

-- ---------------------------------------------------------------------------
-- Generator: calendar-month when billing_day is null; anniversary otherwise.
-- Signature unchanged. Unique (subscription_id, period_start) still prevents
-- a duplicate charge on retry.
-- ---------------------------------------------------------------------------

create or replace function private.generate_subscription_charges_as_of(
  p_as_of date,
  p_dry_run boolean default false
)
returns table (
  charge_id uuid,
  account_id uuid,
  subscription_id uuid,
  amount_cents integer,
  coverage_start date,
  coverage_end date,
  due_at date,
  period_start date,
  dry_run boolean
)
language plpgsql
set search_path = public, private
as $$
#variable_conflict use_column
declare
  sub_record record;
  v_plan_id uuid;
  v_price integer;
  v_currency text;
  v_cadence text;
  v_plan_name text;
  v_start date;
  v_end date;
  v_next date;
  v_term date;
  v_charge_id uuid;
  v_exists uuid;
begin
  if p_as_of is null or not isfinite(p_as_of) then
    raise exception 'finite_as_of_date_required';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('public.generate_subscription_charges', 0));

  for sub_record in
    select
      s.id,
      s.account_id,
      s.plan_definition_id,
      s.pending_plan_definition_id,
      s.next_charge_date,
      s.billing_day,
      s.term_end,
      s.ends_at,
      s.billing_mode,
      pd.price_cents,
      pd.currency,
      pd.billing_cadence,
      pd.name as plan_name,
      pending_pd.id as pending_plan_id,
      pending_pd.price_cents as pending_price_cents,
      pending_pd.currency as pending_currency,
      pending_pd.billing_cadence as pending_billing_cadence,
      pending_pd.name as pending_plan_name,
      pending_pd.is_active as pending_is_active
    from public.subscriptions s
    join public.plan_definitions pd on pd.id = s.plan_definition_id
    left join public.plan_definitions pending_pd on pending_pd.id = s.pending_plan_definition_id
    where s.status = 'active'
      and s.billing_mode = 'monthly'
      and s.next_charge_date is not null
      and s.next_charge_date <= p_as_of
    order by s.id
    for update of s
  loop
    v_start := sub_record.next_charge_date;
    v_term := least(
      coalesce(sub_record.term_end, sub_record.ends_at),
      coalesce(sub_record.ends_at, sub_record.term_end)
    );

    if v_term is not null and v_start > v_term then
      if not p_dry_run then
        update public.subscriptions
        set next_charge_date = null, updated_at = now()
        where id = sub_record.id;
      end if;
      continue;
    end if;

    if sub_record.pending_plan_id is not null then
      if sub_record.pending_is_active is not true then
        continue;
      end if;
      v_plan_id := sub_record.pending_plan_id;
      v_price := sub_record.pending_price_cents;
      v_currency := sub_record.pending_currency;
      v_cadence := sub_record.pending_billing_cadence;
      v_plan_name := sub_record.pending_plan_name;
    else
      v_plan_id := sub_record.plan_definition_id;
      v_price := sub_record.price_cents;
      v_currency := sub_record.currency;
      v_cadence := sub_record.billing_cadence;
      v_plan_name := sub_record.plan_name;
    end if;

    if v_cadence not in ('monthly', 'contract') or coalesce(v_price, 0) <= 0 then
      continue;
    end if;

    if sub_record.billing_day is null then
      v_end := private.subscription_month_end(v_start);
      v_next := v_end + 1;
    else
      v_next := private.subscription_anniversary_in_month(
        sub_record.billing_day,
        (date_trunc('month', v_start::timestamp) + interval '1 month')::date
      );
      v_end := v_next - 1;
    end if;

    if v_term is not null and v_term < v_end then
      v_end := v_term;
    end if;
    if v_end < v_start then
      continue;
    end if;

    if sub_record.billing_day is null then
      v_next := v_end + 1;
    end if;
    if v_term is not null and v_next > v_term then
      v_next := null;
    end if;

    select ch.id into v_exists
    from public.charges ch
    where ch.subscription_id = sub_record.id
      and ch.period_start = v_start
    limit 1;

    if p_dry_run then
      if v_exists is not null then
        if sub_record.next_charge_date is distinct from v_next then
          -- Already billed this period; a live run would only advance the cursor.
          continue;
        end if;
        continue;
      end if;
      charge_id := null;
      account_id := sub_record.account_id;
      subscription_id := sub_record.id;
      amount_cents := v_price;
      coverage_start := v_start;
      coverage_end := v_end;
      due_at := v_start;
      period_start := v_start;
      dry_run := true;
      return next;
      continue;
    end if;

    if sub_record.pending_plan_id is not null then
      update public.subscriptions
      set
        plan_definition_id = v_plan_id,
        pending_plan_definition_id = null,
        updated_at = now(),
        notes = concat_ws(
          ' | ',
          notes,
          format('Pending plan %s applied at %s', v_plan_id, v_start)
        )
      where id = sub_record.id;
    end if;

    v_charge_id := v_exists;
    if v_charge_id is null then
      insert into public.charges as inserted_charge (
        account_id,
        subscription_id,
        amount_cents,
        currency,
        coverage_start,
        coverage_end,
        due_at,
        status,
        charge_kind,
        source,
        period_start,
        notes
      )
      values (
        sub_record.account_id,
        sub_record.id,
        v_price,
        coalesce(v_currency, 'USD'),
        v_start,
        v_end,
        v_start,
        'open',
        'monthly_period',
        'subscription',
        v_start,
        format(
          'Auto-generated for subscription period %s to %s (plan %s)',
          v_start,
          v_end,
          v_plan_name
        )
      )
      on conflict (subscription_id, period_start) do nothing
      returning inserted_charge.id into v_charge_id;
    end if;

    update public.subscriptions
    set next_charge_date = v_next, updated_at = now()
    where id = sub_record.id;

    if v_charge_id is not null and v_exists is null then
      charge_id := v_charge_id;
      account_id := sub_record.account_id;
      subscription_id := sub_record.id;
      amount_cents := v_price;
      coverage_start := v_start;
      coverage_end := v_end;
      due_at := v_start;
      period_start := v_start;
      dry_run := false;
      return next;
    end if;
  end loop;
end;
$$;

comment on function private.generate_subscription_charges_as_of(date, boolean) is
  'Dated subscription charge generator. billing_day NULL = calendar month; set = anniversary clamp. America/New_York as_of is supplied by the caller.';

comment on function public.generate_subscription_charges(boolean) is
  'Creates at most one currently due monthly_period charge per active monthly-mode subscription. billing_day NULL keeps calendar-month ends. dry_run lists rows without writing. Service-role only.';

revoke all on function private.generate_subscription_charges_as_of(date, boolean) from public;
revoke all on function private.generate_subscription_charges_as_of(date, boolean) from anon;
revoke all on function private.generate_subscription_charges_as_of(date, boolean) from authenticated;
grant execute on function private.generate_subscription_charges_as_of(date, boolean) to service_role;

-- ---------------------------------------------------------------------------
-- Prepaid / billing-anchor enrollment: optional p_billing_day
-- ---------------------------------------------------------------------------

drop function if exists private.subscription_anniversary_in_month(smallint, date);

drop function if exists public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date
);
drop function if exists public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date, smallint
);

create or replace function public.create_subscription_with_initial_payment(
  p_participant_id uuid,
  p_plan_definition_id uuid,
  p_starts_at date default null,
  p_ends_at date default null,
  p_account_id uuid default null,
  p_create_initial_charge boolean default false,
  p_notes text default null,
  p_created_by text default null,
  p_amount_cents integer default null,
  p_method text default null,
  p_paid_at timestamptz default null,
  p_reference text default null,
  p_payment_notes text default null,
  p_issue_receipt boolean default true,
  p_issued_by text default null,
  p_idempotency_key text default null,
  p_next_charge_date date default null,
  p_billing_day integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_record_payment boolean;
  v_create_initial_charge boolean;
  v_enroll jsonb;
  v_subscription_id uuid;
  v_account_id uuid;
  v_charge_id uuid;
  v_coverage_start date;
  v_coverage_end date;
  v_next date;
  v_ends_at date;
  v_amount integer;
  v_issued_by text;
  v_payment jsonb;
  v_anchor date;
  v_this_month date;
begin
  if p_billing_day is not null and (p_billing_day < 1 or p_billing_day > 31) then
    raise exception 'invalid_billing_day';
  end if;

  v_record_payment :=
    p_amount_cents is not null
    or p_method is not null
    or p_paid_at is not null
    or nullif(btrim(coalesce(p_reference, '')), '') is not null
    or nullif(btrim(coalesce(p_payment_notes, '')), '') is not null
    or nullif(btrim(coalesce(p_idempotency_key, '')), '') is not null
    or p_issued_by is not null;

  if v_record_payment then
    if p_amount_cents is null or p_amount_cents <= 0 then
      raise exception 'invalid_amount_cents';
    end if;
    if p_method is null or p_method not in ('cash', 'card', 'cashapp', 'venmo', 'paypal', 'zelle', 'other') then
      raise exception 'invalid_payment_method';
    end if;
    v_create_initial_charge := true;
  else
    v_create_initial_charge := coalesce(p_create_initial_charge, false);
  end if;

  v_enroll := public.create_subscription(
    p_participant_id,
    p_plan_definition_id,
    p_starts_at,
    p_ends_at,
    p_account_id,
    v_create_initial_charge,
    p_notes,
    p_created_by
  );

  v_subscription_id := (v_enroll->>'subscription_id')::uuid;
  v_account_id := (v_enroll->>'account_id')::uuid;
  v_charge_id := (v_enroll->>'initial_charge_id')::uuid;

  if p_billing_day is not null then
    if v_subscription_id is null then
      raise exception 'subscription_not_found';
    end if;
    update public.subscriptions
    set billing_day = p_billing_day, updated_at = now()
    where id = v_subscription_id;
  end if;

  v_anchor := p_next_charge_date;
  if v_anchor is null and p_billing_day is not null then
    if v_charge_id is not null then
      select ch.coverage_start
        into v_coverage_start
      from public.charges ch
      where ch.id = v_charge_id;
    end if;
    if v_coverage_start is null then
      select s.starts_at
        into v_coverage_start
      from public.subscriptions s
      where s.id = v_subscription_id;
    end if;
    if v_coverage_start is null then
      v_coverage_start := coalesce(p_starts_at, current_date);
    end if;
    v_this_month := private.subscription_anniversary_in_month(p_billing_day, v_coverage_start);
    if v_this_month > v_coverage_start then
      v_anchor := v_this_month;
    else
      v_anchor := private.subscription_anniversary_in_month(
        p_billing_day,
        (date_trunc('month', v_coverage_start::timestamp) + interval '1 month')::date
      );
    end if;
  end if;

  if v_anchor is not null then
    if v_subscription_id is null then
      raise exception 'subscription_not_found';
    end if;

    select s.starts_at, s.ends_at
      into v_coverage_start, v_ends_at
    from public.subscriptions s
    where s.id = v_subscription_id
    for update;

    if v_charge_id is not null then
      select ch.coverage_start
        into v_coverage_start
      from public.charges ch
      where ch.id = v_charge_id
      for update;
    end if;

    if v_coverage_start is null then
      v_coverage_start := coalesce(p_starts_at, current_date);
    end if;

    if v_anchor <= v_coverage_start then
      raise exception 'invalid_next_charge_date';
    end if;

    v_coverage_end := v_anchor - 1;
    if v_ends_at is not null and v_coverage_end > v_ends_at then
      v_coverage_end := v_ends_at;
    end if;
    if v_coverage_end < v_coverage_start then
      raise exception 'invalid_next_charge_date';
    end if;

    if v_charge_id is not null then
      update public.charges
      set coverage_end = v_coverage_end, updated_at = now()
      where id = v_charge_id;
    end if;

    v_next := v_anchor;
    if v_ends_at is not null and v_next > v_ends_at then
      v_next := null;
    end if;

    update public.subscriptions
    set
      automatic_billing_starts_at = v_next,
      next_charge_date = v_next,
      updated_at = now()
    where id = v_subscription_id;

    v_enroll := v_enroll || jsonb_build_object(
      'automatic_billing_starts_at', v_next,
      'next_charge_date', v_next
    );
  end if;

  v_enroll := v_enroll || jsonb_build_object('billing_day', p_billing_day);

  if v_record_payment then
    if v_charge_id is null then
      raise exception 'initial_charge_required';
    end if;

    select ch.amount_cents into v_amount
    from public.charges ch
    where ch.id = v_charge_id;

    if v_amount is null then
      raise exception 'initial_charge_required';
    end if;
    if p_amount_cents > v_amount then
      raise exception 'allocation_exceeds_net_due' using
        detail = jsonb_build_object(
          'charge_id', v_charge_id,
          'allocatable_cents', v_amount
        )::text;
    end if;

    v_issued_by := nullif(btrim(coalesce(p_issued_by, p_created_by, '')), '');
    if v_issued_by is null then
      v_issued_by := 'admin_api';
    end if;

    v_payment := public.record_payment(
      v_account_id,
      p_amount_cents,
      p_method,
      v_issued_by,
      jsonb_build_array(
        jsonb_build_object(
          'charge_id', v_charge_id,
          'amount_cents', p_amount_cents
        )
      ),
      p_paid_at,
      p_reference,
      p_payment_notes,
      coalesce(p_issue_receipt, true),
      p_idempotency_key
    );

    v_enroll := v_enroll || jsonb_build_object(
      'payment_id', v_payment->>'payment_id',
      'receipt_id', v_payment->>'receipt_id'
    );
  else
    v_enroll := v_enroll || jsonb_build_object(
      'payment_id', null,
      'receipt_id', null
    );
  end if;

  return v_enroll;
end;
$$;

comment on function public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date, integer
) is
  'Atomic enrollment with optional prepaid payment, optional next_charge_date, and optional billing_day anniversary. Service-role only. Existing create_subscription remains the no-payment calendar-month path.';

revoke all on function public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date, integer
) from public;
revoke all on function public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date, integer
) from anon;
revoke all on function public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date, integer
) from authenticated;
grant execute on function public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date, integer
) to service_role;
