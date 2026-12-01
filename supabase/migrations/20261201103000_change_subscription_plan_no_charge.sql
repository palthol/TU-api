-- Repo-only: staff no-charge plan change. Do not apply to production without
-- explicit operator approval. Ends the current active subscription and inserts
-- a successor on the same person/account. Never inserts charges or prorations.
create or replace function public.change_subscription_plan_no_charge(
  p_subscription_id uuid default null,
  p_participant_id uuid default null,
  p_new_plan_definition_id uuid default null,
  p_effective_date date default null,
  p_notes text default null,
  p_created_by text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_eff date;
  v_participant_id uuid;
  v_old public.subscriptions%rowtype;
  v_plan record;
  v_new_ends date;
  v_new_id uuid;
  v_automatic_billing_starts_at date;
  v_coverage_end date;
  v_note text;
begin
  if p_subscription_id is null and p_participant_id is null then
    raise exception 'subscription_or_person_id_required';
  end if;
  if p_subscription_id is not null and p_participant_id is not null then
    raise exception 'subscription_xor_person_id';
  end if;
  if p_new_plan_definition_id is null then
    raise exception 'plan_id_required';
  end if;

  v_eff := coalesce(p_effective_date, (now() at time zone 'America/New_York')::date);
  v_note := nullif(btrim(coalesce(p_notes, '')), '');

  if p_subscription_id is not null then
    select * into v_old
    from public.subscriptions s
    where s.id = p_subscription_id
    for update;
    if v_old.id is null then
      raise exception 'subscription_not_found';
    end if;
    v_participant_id := v_old.participant_id;
  else
    v_participant_id := p_participant_id;
  end if;

  perform 1 from public.participants p where p.id = v_participant_id for update;
  if not found then
    raise exception 'participant_not_found';
  end if;

  if v_old.id is null then
    select * into v_old
    from public.subscriptions
    where id = (
      select s.id
      from public.subscriptions s
      where s.participant_id = v_participant_id
        and s.status = 'active'
        and s.starts_at <= v_eff
        and (s.ends_at is null or s.ends_at >= v_eff)
      order by s.starts_at desc, s.created_at desc
      limit 1
    )
    for update;
  end if;

  if v_old.id is null
    or v_old.status <> 'active'
    or v_old.starts_at > v_eff
    or (v_old.ends_at is not null and v_old.ends_at < v_eff)
  then
    raise exception 'no_active_subscription';
  end if;

  select
    pd.id,
    pd.price_cents,
    pd.billing_cadence,
    pd.is_active
  into v_plan
  from public.plan_definitions pd
  where pd.id = p_new_plan_definition_id;

  if v_plan.id is null then
    raise exception 'plan_not_found';
  end if;
  if not v_plan.is_active then
    raise exception 'inactive_plan';
  end if;
  if v_old.plan_definition_id = p_new_plan_definition_id then
    raise exception 'same_plan';
  end if;

  v_new_ends := case
    when v_old.ends_at is not null and v_old.ends_at >= v_eff then v_old.ends_at
    else null
  end;

  if exists (
    select 1
    from public.subscriptions s
    where s.participant_id = v_participant_id
      and s.status = 'active'
      and s.id <> v_old.id
      and daterange(s.starts_at, s.ends_at, '[]') && daterange(v_eff, v_new_ends, '[]')
  ) then
    raise exception 'overlapping_active_subscription';
  end if;

  if v_old.starts_at < v_eff then
    update public.subscriptions s
    set
      ends_at = v_eff - 1,
      updated_at = now(),
      notes = concat_ws(
        ' | ',
        s.notes,
        format('Plan change to %s effective %s (no charge)', p_new_plan_definition_id, v_eff),
        case
          when p_created_by is not null and btrim(p_created_by) <> ''
            then 'created_by=' || btrim(p_created_by)
          else null
        end,
        v_note
      )
    where s.id = v_old.id;
  else
    update public.subscriptions s
    set
      status = 'cancelled',
      cancelled_at = now(),
      ends_at = least(coalesce(s.ends_at, v_eff), v_eff),
      updated_at = now(),
      notes = concat_ws(
        ' | ',
        s.notes,
        format('Plan change to %s effective %s (no charge)', p_new_plan_definition_id, v_eff),
        case
          when p_created_by is not null and btrim(p_created_by) <> ''
            then 'created_by=' || btrim(p_created_by)
          else null
        end,
        v_note
      )
    where s.id = v_old.id;
  end if;

  if v_plan.billing_cadence = 'monthly' and coalesce(v_plan.price_cents, 0) > 0 then
    if v_new_ends is null or v_new_ends >= v_eff then
      v_coverage_end := (
        date_trunc('month', v_eff::timestamp)
        + interval '1 month'
        - interval '1 day'
      )::date;
      if v_new_ends is not null and v_new_ends < v_coverage_end then
        v_coverage_end := v_new_ends;
      end if;
      v_automatic_billing_starts_at := v_coverage_end + 1;
    end if;
  end if;

  insert into public.subscriptions (
    account_id,
    participant_id,
    plan_definition_id,
    status,
    starts_at,
    ends_at,
    automatic_billing_starts_at,
    notes
  )
  values (
    v_old.account_id,
    v_participant_id,
    p_new_plan_definition_id,
    'active',
    v_eff,
    v_new_ends,
    v_automatic_billing_starts_at,
    concat_ws(
      ' | ',
      format('Replaced subscription %s; no charge', v_old.id),
      case
        when p_created_by is not null and btrim(p_created_by) <> ''
          then 'created_by=' || btrim(p_created_by)
        else null
      end,
      v_note
    )
  )
  returning id into v_new_id;

  return jsonb_build_object(
    'old_subscription_id', v_old.id,
    'new_subscription_id', v_new_id,
    'account_id', v_old.account_id,
    'participant_id', v_participant_id,
    'plan_definition_id', p_new_plan_definition_id,
    'effective_date', v_eff,
    'initial_charge_id', null,
    'automatic_billing_starts_at', v_automatic_billing_starts_at
  );
end;
$$;

comment on function public.change_subscription_plan_no_charge(uuid, uuid, uuid, date, text, text) is
  'Staff plan change: end the current active subscription and insert a successor for the same person/account. Never inserts charges or prorations. Service-role only. Repo-only until explicitly applied.';

revoke all on function public.change_subscription_plan_no_charge(uuid, uuid, uuid, date, text, text) from public;
revoke all on function public.change_subscription_plan_no_charge(uuid, uuid, uuid, date, text, text) from anon;
revoke all on function public.change_subscription_plan_no_charge(uuid, uuid, uuid, date, text, text) from authenticated;
grant execute on function public.change_subscription_plan_no_charge(uuid, uuid, uuid, date, text, text) to service_role;
