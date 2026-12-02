-- Repo-only: subscription-driven monthly billing.
-- Do NOT apply to production without explicit operator approval.
-- Adds next_charge_date / contract term / charges.source / period uniqueness,
-- backfills active subscriptions, and installs a pg_cron schedule that is a
-- no-op when pg_cron is not installed (local default).

-- ---------------------------------------------------------------------------
-- Schema
-- ---------------------------------------------------------------------------

alter table public.subscriptions
  add column if not exists next_charge_date date;

alter table public.subscriptions
  add column if not exists term_end date;

alter table public.subscriptions
  add column if not exists billing_mode text not null default 'monthly';

alter table public.subscriptions
  add column if not exists pending_plan_definition_id uuid
    references public.plan_definitions(id) on delete restrict;

comment on column public.subscriptions.next_charge_date is
  'Next monthly_period charge date (America/New_York). NULL means the generator will not bill this subscription.';

comment on column public.subscriptions.term_end is
  'Inclusive contract end. Recurring billing stops after this date. Distinct from ends_at (access window).';

comment on column public.subscriptions.billing_mode is
  'monthly: charge the catalog price each period until term_end. upfront: one enrollment charge, no recurrence.';

comment on column public.subscriptions.pending_plan_definition_id is
  'Plan that takes effect at next_charge_date. Current plan_definition_id remains until that billing date.';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'check_subscription_billing_mode'
      and conrelid = 'public.subscriptions'::regclass
  ) then
    alter table public.subscriptions
      add constraint check_subscription_billing_mode
      check (billing_mode in ('monthly', 'upfront'));
  end if;
end $$;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'check_subscription_term_end'
      and conrelid = 'public.subscriptions'::regclass
  ) then
    alter table public.subscriptions
      add constraint check_subscription_term_end
      check (term_end is null or term_end >= starts_at);
  end if;
end $$;

alter table public.charges
  add column if not exists source text not null default 'manual';

alter table public.charges
  add column if not exists period_start date;

comment on column public.charges.source is
  'Who created the charge: subscription generator, enrollment, manual ledger, or proration. Ledger writes use source=manual.';

comment on column public.charges.period_start is
  'Subscription billing-period start. Unique with subscription_id so a period cannot be double-charged. NULL for manual/proration/per-class.';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'check_charge_source'
      and conrelid = 'public.charges'::regclass
  ) then
    alter table public.charges
      add constraint check_charge_source
      check (source in ('subscription', 'manual', 'enrollment', 'proration'));
  end if;
end $$;

-- Classify existing rows before the unique index. Obligation charges stay
-- source=manual (subscription_id is null). Parallel ledger writes use 'manual'.
-- Disable row triggers so backfill does not rewrite updated_at or emit events.
alter table public.charges disable trigger user;
alter table public.subscriptions disable trigger user;

update public.charges
set source = 'proration'
where source = 'manual'
  and charge_kind = 'proration';

update public.charges
set source = 'enrollment'
where source = 'manual'
  and charge_kind = 'monthly_period'
  and subscription_id is not null
  and (
    notes like 'Initial monthly charge for plan %'
    or notes like 'Initial monthly charge from per-session conversion (%'
  );

update public.charges
set source = 'subscription'
where source = 'manual'
  and charge_kind = 'monthly_period'
  and subscription_id is not null
  and notes like 'Auto-generated for subscription period %';

update public.charges
set period_start = coverage_start
where period_start is null
  and subscription_id is not null
  and status <> 'void'
  and charge_kind = 'monthly_period'
  and source in ('subscription', 'enrollment');

create unique index if not exists uq_charges_subscription_period
  on public.charges (subscription_id, period_start);

comment on index public.uq_charges_subscription_period is
  'One charge row per (subscription_id, period_start). NULLs do not collide, so manual/proration rows may omit period_start.';

update public.subscriptions
set term_end = ends_at
where term_end is null
  and ends_at is not null;

update public.subscriptions s
set next_charge_date = case
  when s.billing_mode = 'upfront' then null
  else coalesce(
    (
      select max(ch.coverage_end) + 1
      from public.charges ch
      where ch.subscription_id = s.id
        and ch.status <> 'void'
        and ch.charge_kind = 'monthly_period'
    ),
    s.automatic_billing_starts_at
  )
end
where s.status = 'active'
  and s.next_charge_date is null;

update public.subscriptions
set next_charge_date = null
where next_charge_date is not null
  and (
    billing_mode = 'upfront'
    or (term_end is not null and next_charge_date > term_end)
    or (ends_at is not null and next_charge_date > ends_at)
  );

alter table public.charges enable trigger user;
alter table public.subscriptions enable trigger user;

create index if not exists idx_subscriptions_next_charge_date
  on public.subscriptions (next_charge_date)
  where status = 'active' and next_charge_date is not null;

-- Safety net so enrollment/conversion RPCs that set automatic_billing_starts_at
-- also get a next_charge_date without copying every function body.
create or replace function private.subscriptions_default_recurring_fields()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.term_end is null then
      new.term_end := new.ends_at;
    end if;
    if new.billing_mode is null then
      new.billing_mode := 'monthly';
    end if;
    if new.billing_mode = 'monthly' and new.next_charge_date is null then
      new.next_charge_date := new.automatic_billing_starts_at;
    end if;
  end if;
  if new.billing_mode = 'upfront' then
    new.next_charge_date := null;
  end if;
  return new;
end;
$$;

drop trigger if exists subscriptions_default_recurring_fields on public.subscriptions;
create trigger subscriptions_default_recurring_fields
  before insert or update of billing_mode, automatic_billing_starts_at, ends_at, term_end, next_charge_date
  on public.subscriptions
  for each row execute function private.subscriptions_default_recurring_fields();

revoke all on function private.subscriptions_default_recurring_fields() from public, anon, authenticated;
grant execute on function private.subscriptions_default_recurring_fields() to service_role;

create or replace function private.subscription_month_end(p_start date)
returns date
language sql
immutable
strict
set search_path = pg_catalog
as $$
  select (date_trunc('month', p_start::timestamp) + interval '1 month' - interval '1 day')::date;
$$;

revoke all on function private.subscription_month_end(date) from public, anon, authenticated;
grant execute on function private.subscription_month_end(date) to service_role;

-- ---------------------------------------------------------------------------
-- create_subscription: persist next_charge_date and enrollment source
-- ---------------------------------------------------------------------------

create or replace function public.create_subscription(
  p_participant_id uuid,
  p_plan_definition_id uuid,
  p_starts_at date default current_date,
  p_ends_at date default null,
  p_account_id uuid default null,
  p_create_initial_charge boolean default false,
  p_notes text default null,
  p_created_by text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_participant record;
  v_plan record;
  v_account_id uuid;
  v_subscription_id uuid;
  v_initial_charge_id uuid;
  v_coverage_start date;
  v_initial_coverage_start date;
  v_coverage_end date;
  v_automatic_billing_starts_at date;
  v_next_charge_date date;
  v_recurring boolean;
begin
  if p_participant_id is null then
    raise exception 'participant id is required';
  end if;
  if p_plan_definition_id is null then
    raise exception 'plan definition id is required';
  end if;

  v_coverage_start := coalesce(p_starts_at, current_date);
  if p_ends_at is not null and p_ends_at < v_coverage_start then
    raise exception 'ends_at must be on or after starts_at';
  end if;

  select p.id into v_participant
  from public.participants p
  where p.id = p_participant_id
  for update;
  if v_participant.id is null then
    raise exception 'Participant not found: %', p_participant_id;
  end if;

  select
    pd.id,
    pd.price_cents,
    pd.currency,
    pd.billing_cadence,
    pd.is_active,
    pd.name
  into v_plan
  from public.plan_definitions pd
  where pd.id = p_plan_definition_id;
  if v_plan.id is null then
    raise exception 'Plan not found: %', p_plan_definition_id;
  end if;
  if not v_plan.is_active then
    raise exception 'Plan is not active: %', p_plan_definition_id;
  end if;

  v_recurring := v_plan.billing_cadence in ('monthly', 'contract') and coalesce(v_plan.price_cents, 0) > 0;
  if v_recurring then
    v_initial_coverage_start := greatest(v_coverage_start, current_date);
    if p_ends_at is null or p_ends_at >= v_initial_coverage_start then
      v_coverage_end := private.subscription_month_end(v_initial_coverage_start);
      if p_ends_at is not null and p_ends_at < v_coverage_end then
        v_coverage_end := p_ends_at;
      end if;
      v_automatic_billing_starts_at := v_coverage_end + 1;
      v_next_charge_date := v_automatic_billing_starts_at;
    end if;
  end if;

  v_account_id := p_account_id;
  if v_account_id is null then
    select am.account_id into v_account_id
    from public.account_members am
    where am.participant_id = p_participant_id
    order by am.created_at asc
    limit 1;
  end if;
  if v_account_id is null then
    raise exception 'No account for participant %; provide account_id or bind account first', p_participant_id;
  end if;
  if not exists (
    select 1 from public.accounts a where a.id = v_account_id and a.status = 'active'
  ) then
    raise exception 'Account not found or not active: %', v_account_id;
  end if;
  if not exists (
    select 1
    from public.account_members am
    where am.account_id = v_account_id
      and am.participant_id = p_participant_id
  ) then
    raise exception 'Participant % is not a member of account %', p_participant_id, v_account_id;
  end if;

  if exists (
    select 1 from public.subscriptions s
    where s.participant_id = p_participant_id and s.status = 'active'
      and daterange(s.starts_at, s.ends_at, '[]')
          && daterange(v_coverage_start, p_ends_at, '[]')
  ) then
    raise exception 'overlapping_active_subscription';
  end if;

  insert into public.subscriptions (
    account_id,
    participant_id,
    plan_definition_id,
    status,
    starts_at,
    ends_at,
    term_end,
    billing_mode,
    automatic_billing_starts_at,
    next_charge_date,
    notes
  )
  values (
    v_account_id,
    p_participant_id,
    p_plan_definition_id,
    'active',
    v_coverage_start,
    p_ends_at,
    p_ends_at,
    'monthly',
    v_automatic_billing_starts_at,
    v_next_charge_date,
    nullif(btrim(coalesce(p_notes, '')), '')
  )
  returning id into v_subscription_id;

  if coalesce(p_create_initial_charge, false)
    and v_recurring
    and v_automatic_billing_starts_at is not null
  then
    insert into public.charges (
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
      v_account_id,
      v_subscription_id,
      v_plan.price_cents,
      coalesce(v_plan.currency, 'USD'),
      v_initial_coverage_start,
      v_coverage_end,
      v_initial_coverage_start,
      'open',
      'monthly_period',
      'enrollment',
      v_initial_coverage_start,
      concat_ws(
        ' | ',
        format('Initial monthly charge for plan %s', v_plan.name),
        case
          when p_created_by is not null and btrim(p_created_by) <> ''
            then 'created_by=' || btrim(p_created_by)
          else null
        end
      )
    )
    on conflict (subscription_id, period_start) do nothing
    returning id into v_initial_charge_id;
  elsif coalesce(p_create_initial_charge, false)
    and v_plan.billing_cadence not in ('monthly', 'contract')
  then
    raise exception
      'create_initial_charge only applies to monthly or contract plans (plan % has cadence %)',
      p_plan_definition_id,
      v_plan.billing_cadence;
  end if;

  return jsonb_build_object(
    'subscription_id', v_subscription_id,
    'account_id', v_account_id,
    'participant_id', p_participant_id,
    'plan_definition_id', p_plan_definition_id,
    'initial_charge_id', v_initial_charge_id,
    'automatic_billing_starts_at', v_automatic_billing_starts_at,
    'next_charge_date', v_next_charge_date
  );
end;
$$;

comment on function public.create_subscription(uuid, uuid, date, date, uuid, boolean, text, text) is
  'Creates an active monthly-mode subscription, stamps next_charge_date, and optionally inserts one enrollment monthly_period charge.';

revoke all on function public.create_subscription(uuid, uuid, date, date, uuid, boolean, text, text) from public;
revoke all on function public.create_subscription(uuid, uuid, date, date, uuid, boolean, text, text) from anon;
revoke all on function public.create_subscription(uuid, uuid, date, date, uuid, boolean, text, text) from authenticated;
grant execute on function public.create_subscription(uuid, uuid, date, date, uuid, boolean, text, text) to service_role;

-- ---------------------------------------------------------------------------
-- Plan-based generator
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

    v_end := private.subscription_month_end(v_start);
    if v_term is not null and v_term < v_end then
      v_end := v_term;
    end if;
    if v_end < v_start then
      continue;
    end if;

    v_next := v_end + 1;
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

create or replace function public.generate_subscription_charges(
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
language sql
volatile
set search_path = public, private
as $$
  select *
  from private.generate_subscription_charges_as_of(
    (now() at time zone 'America/New_York')::date,
    coalesce(p_dry_run, false)
  );
$$;

comment on function public.generate_subscription_charges(boolean) is
  'Creates at most one currently due monthly_period charge per active monthly-mode subscription. dry_run lists rows without writing. Service-role only.';

comment on function private.generate_subscription_charges_as_of(date, boolean) is
  'Dated subscription charge generator for tests and the public wrapper. America/New_York as_of is supplied by the caller.';

revoke all on function private.generate_subscription_charges_as_of(date, boolean) from public;
revoke all on function private.generate_subscription_charges_as_of(date, boolean) from anon;
revoke all on function private.generate_subscription_charges_as_of(date, boolean) from authenticated;
revoke all on function public.generate_subscription_charges(boolean) from public;
revoke all on function public.generate_subscription_charges(boolean) from anon;
revoke all on function public.generate_subscription_charges(boolean) from authenticated;
grant execute on function private.generate_subscription_charges_as_of(date, boolean) to service_role;
grant execute on function public.generate_subscription_charges(boolean) to service_role;

-- ---------------------------------------------------------------------------
-- Daily schedule: skip cleanly when pg_cron is absent
-- ---------------------------------------------------------------------------

do $cron$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      if not exists (
        select 1 from cron.job where jobname = 'generate_subscription_charges_daily'
      ) then
        perform cron.schedule(
          'generate_subscription_charges_daily',
          '15 5 * * *',
          $job$select * from public.generate_subscription_charges(false)$job$
        );
      end if;
    exception
      when others then
        raise notice 'pg_cron schedule skipped: %', sqlerrm;
    end;
  else
    raise notice 'pg_cron is not installed; skipping generate_subscription_charges_daily schedule';
  end if;
end;
$cron$;
