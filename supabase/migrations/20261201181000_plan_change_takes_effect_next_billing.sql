-- Repo-only: plan change takes effect at the next billing date.
-- Do NOT apply to production without explicit operator approval.
-- Does not edit 20261201103000. Replaces change_subscription_plan_no_charge so
-- the current paid period is unchanged and the next generated charge uses the
-- new plan. Never inserts charges or prorations.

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
  v_note text;
  v_takes_effect_on date;
  v_pending uuid;
  v_current uuid;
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

  v_current := v_old.plan_definition_id;
  v_pending := v_old.pending_plan_definition_id;

  if coalesce(v_pending, v_current) = p_new_plan_definition_id then
    raise exception 'same_plan';
  end if;

  -- Keep the paid current period. The new plan is billed at next_charge_date.
  -- When there is no future charge date, apply immediately without a charge.
  if v_old.next_charge_date is not null then
    v_takes_effect_on := v_old.next_charge_date;
    v_pending := p_new_plan_definition_id;
    update public.subscriptions s
    set
      pending_plan_definition_id = p_new_plan_definition_id,
      updated_at = now(),
      notes = concat_ws(
        ' | ',
        s.notes,
        format(
          'Plan change to %s scheduled for next billing date %s (no charge)',
          p_new_plan_definition_id,
          v_takes_effect_on
        ),
        case
          when p_created_by is not null and btrim(p_created_by) <> ''
            then 'created_by=' || btrim(p_created_by)
          else null
        end,
        v_note
      )
    where s.id = v_old.id;
  else
    v_takes_effect_on := v_eff;
    v_pending := null;
    v_current := p_new_plan_definition_id;
    update public.subscriptions s
    set
      plan_definition_id = p_new_plan_definition_id,
      pending_plan_definition_id = null,
      updated_at = now(),
      notes = concat_ws(
        ' | ',
        s.notes,
        format('Plan change to %s effective %s (no charge, no next billing date)', p_new_plan_definition_id, v_eff),
        case
          when p_created_by is not null and btrim(p_created_by) <> ''
            then 'created_by=' || btrim(p_created_by)
          else null
        end,
        v_note
      )
    where s.id = v_old.id;
  end if;

  return jsonb_build_object(
    'old_subscription_id', v_old.id,
    'new_subscription_id', v_old.id,
    'account_id', v_old.account_id,
    'participant_id', v_participant_id,
    'plan_definition_id', p_new_plan_definition_id,
    'current_plan_definition_id', v_current,
    'pending_plan_definition_id', v_pending,
    'effective_date', v_eff,
    'takes_effect_on', v_takes_effect_on,
    'next_charge_date', v_old.next_charge_date,
    'initial_charge_id', null,
    'automatic_billing_starts_at', v_old.automatic_billing_starts_at
  );
end;
$$;

comment on function public.change_subscription_plan_no_charge(uuid, uuid, uuid, date, text, text) is
  'Staff plan change with no charge: keep the current paid period and apply the new plan at next_charge_date. Service-role only. Repo-only until explicitly applied.';

revoke all on function public.change_subscription_plan_no_charge(uuid, uuid, uuid, date, text, text) from public;
revoke all on function public.change_subscription_plan_no_charge(uuid, uuid, uuid, date, text, text) from anon;
revoke all on function public.change_subscription_plan_no_charge(uuid, uuid, uuid, date, text, text) from authenticated;
grant execute on function public.change_subscription_plan_no_charge(uuid, uuid, uuid, date, text, text) to service_role;
