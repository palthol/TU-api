-- Optional prepaid / initial-payment enrollment helper.
-- In-repo only. Do NOT apply to production without explicit operator approval.
-- Timestamp sorts after 20261204185927.
--
-- Adds service_role RPC create_subscription_with_initial_payment, which wraps
-- create_subscription + optional next_charge_date coverage adjustment +
-- record_payment in one transaction. The existing 8-arg create_subscription
-- contract is unchanged.
--
-- Rollback (do not ship as a follow-up without operator approval):
--   drop function if exists public.create_subscription_with_initial_payment(
--     uuid, uuid, date, date, uuid, boolean, text, text,
--     integer, text, timestamptz, text, text, boolean, text, text, date
--   );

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
  p_next_charge_date date default null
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
begin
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

  if p_next_charge_date is not null then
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

    if p_next_charge_date <= v_coverage_start then
      raise exception 'invalid_next_charge_date';
    end if;

    v_coverage_end := p_next_charge_date - 1;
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

    v_next := p_next_charge_date;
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
  integer, text, timestamptz, text, text, boolean, text, text, date
) is
  'Atomic enrollment with optional prepaid payment (record_payment + allocation + receipt) and optional next_charge_date billing anchor. Service-role only. Existing create_subscription remains the no-payment path.';

revoke all on function public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date
) from public;
revoke all on function public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date
) from anon;
revoke all on function public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date
) from authenticated;
grant execute on function public.create_subscription_with_initial_payment(
  uuid, uuid, date, date, uuid, boolean, text, text,
  integer, text, timestamptz, text, text, boolean, text, text, date
) to service_role;
