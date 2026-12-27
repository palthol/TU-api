-- SCH-5: class credits from existing plan_entitlements + entitlement_credits.
-- 1 credit = 1 class. Unlimited group entitlements never use credits.
-- Limited weekly quantity comes from plan_entitlements (calendar_week, Monday).
-- Weeks are America/New_York Mondays, not UTC date_trunc('week').
-- Manual adjustments reuse entitlement_credits (signed quantity, staff actor, week_start).
-- Affiliate money RPCs (apply_credits_to_account, get_referrer_credit_balance) are untouched.
-- Needs owner OK before production apply. Do not db push from this PR.

create or replace function public.gym_week_start(p_at timestamptz default clock_timestamp())
returns date
language sql
stable
set search_path = public
as $$
  select (
    (p_at at time zone 'America/New_York')::date
    - ((extract(isodow from (p_at at time zone 'America/New_York')::date)::integer) - 1)
  );
$$;

comment on function public.gym_week_start(timestamptz) is
  'ISO Monday of the America/New_York calendar date containing p_at.';

revoke all on function public.gym_week_start(timestamptz) from public;
revoke all on function public.gym_week_start(timestamptz) from anon;
revoke all on function public.gym_week_start(timestamptz) from authenticated;
grant execute on function public.gym_week_start(timestamptz) to service_role;

alter table public.entitlement_credits
  add column if not exists issued_by uuid references public.staff_users (id) on delete set null;

alter table public.entitlement_credits
  add column if not exists week_start date;

comment on column public.entitlement_credits.issued_by is
  'staff_users.id of the authenticated staff key that recorded this class-credit adjustment. Null for historical / non-staff rows.';
comment on column public.entitlement_credits.week_start is
  'Eastern Monday the adjustment applies to. Null means a rolling bonus until expires_at.';

alter table public.entitlement_credits
  drop constraint if exists check_entitlement_credit_quantity;

alter table public.entitlement_credits
  add constraint check_entitlement_credit_quantity check (quantity <> 0);

create index if not exists idx_entitlement_credits_class_week
  on public.entitlement_credits (participant_id, scope, unit, week_start);

create or replace function public.class_credit_kind(p_session_id uuid)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  v_label text;
  v_class_name text;
begin
  select lower(coalesce(s.session_label, '')), lower(coalesce(c.name, ''))
    into v_label, v_class_name
  from public.sessions s
  left join public.classes c on c.id = s.class_id
  where s.id = p_session_id;

  if not found then
    return 'weekday';
  end if;

  if v_label like '%open mat%' or v_class_name like '%open mat%' then
    return 'open_mat';
  end if;
  return 'weekday';
end;
$$;

comment on function public.class_credit_kind(uuid) is
  'Maps a session to plan_entitlements.applies_to: open_mat when the label or class name contains that phrase, otherwise weekday.';

revoke all on function public.class_credit_kind(uuid) from public;
revoke all on function public.class_credit_kind(uuid) from anon;
revoke all on function public.class_credit_kind(uuid) from authenticated;
grant execute on function public.class_credit_kind(uuid) to service_role;

create or replace function public.class_credit_matches_applies_to(
  p_applies_to text,
  p_kind text,
  p_session_label text,
  p_class_name text
)
returns boolean
language sql
immutable
set search_path = public
as $$
  select
    p_applies_to is null
    or p_applies_to = p_kind
    or (p_session_label is not null and p_applies_to = p_session_label)
    or (p_class_name is not null and p_applies_to = p_class_name);
$$;

comment on function public.class_credit_matches_applies_to(text, text, text, text) is
  'True when a plan_entitlements.applies_to row covers this session kind/label/class name.';

revoke all on function public.class_credit_matches_applies_to(text, text, text, text) from public;
revoke all on function public.class_credit_matches_applies_to(text, text, text, text) from anon;
revoke all on function public.class_credit_matches_applies_to(text, text, text, text) from authenticated;
grant execute on function public.class_credit_matches_applies_to(text, text, text, text) to service_role;

create or replace function public.class_credit_spent(
  p_participant_id uuid,
  p_week_start date,
  p_kind text,
  p_at timestamptz default clock_timestamp()
)
returns integer
language plpgsql
stable
set search_path = public
as $$
begin
  -- SCH-6 counts held + consumed booking credits for this Eastern week and kind.
  return 0;
end;
$$;

comment on function public.class_credit_spent(uuid, date, text, timestamptz) is
  'Credits already held or consumed this gym week. SCH-5 returns 0; SCH-6 fills booking holds.';

revoke all on function public.class_credit_spent(uuid, date, text, timestamptz) from public;
revoke all on function public.class_credit_spent(uuid, date, text, timestamptz) from anon;
revoke all on function public.class_credit_spent(uuid, date, text, timestamptz) from authenticated;
grant execute on function public.class_credit_spent(uuid, date, text, timestamptz) to service_role;

create or replace function public.class_credit_balance(
  p_participant_id uuid,
  p_at timestamptz default null,
  p_session_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_at timestamptz := coalesce(p_at, clock_timestamp());
  v_week date := public.gym_week_start(v_at);
  v_kind text := 'weekday';
  v_label text := null;
  v_class_name text := null;
  v_override boolean := false;
  v_unlimited boolean := false;
  v_limit integer := null;
  v_entitlement_id uuid := null;
  v_applies_to text := null;
  v_adjustments integer := 0;
  v_spent integer := 0;
  v_remaining integer := null;
  v_mode text := 'none';
  v_session public.sessions;
begin
  if p_participant_id is null then
    raise exception 'participant_not_found' using errcode = 'P0001';
  end if;

  if not exists (select 1 from public.participants where id = p_participant_id) then
    raise exception 'participant_not_found' using errcode = 'P0001';
  end if;

  if p_session_id is not null then
    select * into v_session from public.sessions where id = p_session_id;
    if not found then
      raise exception 'session_not_found' using errcode = 'P0001';
    end if;
    v_week := public.gym_week_start(v_session.starts_at);
    v_kind := public.class_credit_kind(p_session_id);
    v_label := v_session.session_label;
    select c.name into v_class_name from public.classes c where c.id = v_session.class_id;
  end if;

  select exists(
    select 1
    from public.access_overrides ao
    where ao.participant_id = p_participant_id
      and ao.allow_until > v_at
  ) into v_override;

  select true, pe.id, pe.applies_to
    into v_unlimited, v_entitlement_id, v_applies_to
  from public.subscriptions s
  join public.plan_entitlements pe on pe.plan_definition_id = s.plan_definition_id
  where s.participant_id = p_participant_id
    and s.status = 'active'
    and (s.ends_at is null or s.ends_at >= (v_at at time zone 'America/New_York')::date)
    and pe.scope = 'group'
    and pe.unit = 'session'
    and pe.limit_type = 'unlimited'
    and public.class_credit_matches_applies_to(pe.applies_to, v_kind, v_label, v_class_name)
  order by (pe.applies_to is null)
  limit 1;

  if not coalesce(v_unlimited, false) then
    v_unlimited := false;
    select pe.quantity, pe.id, pe.applies_to
      into v_limit, v_entitlement_id, v_applies_to
    from public.subscriptions s
    join public.plan_entitlements pe on pe.plan_definition_id = s.plan_definition_id
    where s.participant_id = p_participant_id
      and s.status = 'active'
      and (s.ends_at is null or s.ends_at >= (v_at at time zone 'America/New_York')::date)
      and pe.scope = 'group'
      and pe.unit = 'session'
      and pe.limit_type = 'limited'
      and public.class_credit_matches_applies_to(pe.applies_to, v_kind, v_label, v_class_name)
    order by (pe.applies_to is null), pe.quantity desc
    limit 1;
  end if;

  if v_unlimited then
    v_mode := 'unlimited';
    v_limit := null;
    v_remaining := null;
  elsif v_limit is not null then
    v_mode := 'limited';
  else
    v_mode := 'none';
    v_limit := null;
    v_remaining := 0;
  end if;

  select coalesce(sum(ec.quantity), 0)::integer
    into v_adjustments
  from public.entitlement_credits ec
  where ec.participant_id = p_participant_id
    and ec.scope = 'group'
    and ec.unit = 'session'
    and (
      ec.week_start = v_week
      or (
        ec.week_start is null
        and (ec.expires_at is null or ec.expires_at > v_at)
      )
    );

  if v_mode = 'limited' then
    v_spent := public.class_credit_spent(p_participant_id, v_week, v_kind, v_at);
    v_remaining := greatest(0, v_limit + v_adjustments - v_spent);
  end if;

  return jsonb_build_object(
    'participant_id', p_participant_id,
    'week_start', v_week,
    'kind', v_kind,
    'mode', v_mode,
    'weekly_limit', v_limit,
    'adjustments', v_adjustments,
    'held', 0,
    'consumed', 0,
    'spent', coalesce(v_spent, 0),
    'remaining', v_remaining,
    'entitlement_id', v_entitlement_id,
    'applies_to', v_applies_to,
    'access_override', v_override
  );
end;
$$;

comment on function public.class_credit_balance(uuid, timestamptz, uuid) is
  'Current class-credit snapshot for a participant. Unlimited plans never use credits. Limited weekly_limit comes from plan_entitlements.';

revoke all on function public.class_credit_balance(uuid, timestamptz, uuid) from public;
revoke all on function public.class_credit_balance(uuid, timestamptz, uuid) from anon;
revoke all on function public.class_credit_balance(uuid, timestamptz, uuid) from authenticated;
grant execute on function public.class_credit_balance(uuid, timestamptz, uuid) to service_role;

create or replace function public.adjust_class_credits(
  p_participant_id uuid,
  p_quantity integer,
  p_reason text,
  p_staff_user_id uuid default null,
  p_now timestamptz default null,
  p_week_start date default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_week date := coalesce(p_week_start, public.gym_week_start(v_now));
  v_reason text := nullif(btrim(p_reason), '');
  v_staff uuid := public.staff_actor_id(p_staff_user_id);
  v_row public.entitlement_credits;
begin
  if p_participant_id is null then
    raise exception 'participant_not_found' using errcode = 'P0001';
  end if;
  if p_quantity is null or p_quantity = 0 then
    raise exception 'invalid_quantity' using errcode = 'P0001';
  end if;
  if v_reason is null or char_length(v_reason) > 500 then
    raise exception 'invalid_reason' using errcode = 'P0001';
  end if;

  perform 1 from public.participants where id = p_participant_id for update;
  if not found then
    raise exception 'participant_not_found' using errcode = 'P0001';
  end if;

  insert into public.entitlement_credits (
    participant_id,
    scope,
    unit,
    quantity,
    reason,
    issued_at,
    issued_by,
    week_start
  ) values (
    p_participant_id,
    'group',
    'session',
    p_quantity,
    v_reason,
    v_now,
    v_staff,
    v_week
  )
  returning * into v_row;

  return jsonb_build_object(
    'adjustment', to_jsonb(v_row),
    'balance', public.class_credit_balance(p_participant_id, v_now, null)
  );
end;
$$;

comment on function public.adjust_class_credits(uuid, integer, text, uuid, timestamptz, date) is
  'Staff class-credit grant or deduction on entitlement_credits. Quantity is signed. Reason required. Staff actor follows AUTH-2 (null if unknown).';

revoke all on function public.adjust_class_credits(uuid, integer, text, uuid, timestamptz, date) from public;
revoke all on function public.adjust_class_credits(uuid, integer, text, uuid, timestamptz, date) from anon;
revoke all on function public.adjust_class_credits(uuid, integer, text, uuid, timestamptz, date) from authenticated;
grant execute on function public.adjust_class_credits(uuid, integer, text, uuid, timestamptz, date) to service_role;
