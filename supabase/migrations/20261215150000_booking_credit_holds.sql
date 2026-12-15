-- SCH-6: hold a class credit at booking, consume it at check-in, release on
-- early cancel. Waitlisted rows do not hold until promoted. Staff override
-- books without a hold. Unlimited / access-override / no-plan do not hold.
-- Late cancel and no-show keep a held credit (SCH-7 consumes those).
-- Needs owner OK before production apply. Do not db push from this PR.

alter table public.bookings
  add column if not exists credit_state text not null default 'none';

alter table public.bookings
  drop constraint if exists bookings_credit_state_check;

alter table public.bookings
  add constraint bookings_credit_state_check check (
    credit_state in ('none', 'held', 'consumed', 'released')
  );

comment on column public.bookings.credit_state is
  'none = no class credit involved (unlimited, waitlist, override, drop-in). held = booked limited credit. consumed = checked in (SCH-6) or later late-cancel/no-show (SCH-7). released = early cancel returned the hold.';

create index if not exists idx_bookings_credit_state
  on public.bookings (participant_id, credit_state)
  where credit_state in ('held', 'consumed');

create or replace function public.class_credit_spent(
  p_participant_id uuid,
  p_week_start date,
  p_kind text,
  p_at timestamptz default clock_timestamp()
)
returns integer
language sql
stable
set search_path = public
as $$
  select count(*)::integer
  from public.bookings b
  join public.sessions s on s.id = b.session_id
  where b.participant_id = p_participant_id
    and b.credit_state in ('held', 'consumed')
    and public.gym_week_start(s.starts_at) = p_week_start
    and public.class_credit_kind(s.id) = coalesce(p_kind, 'weekday');
$$;

comment on function public.class_credit_spent(uuid, date, text, timestamptz) is
  'Class credits held or consumed this gym week for this kind (weekday vs open_mat).';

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
  v_held integer := 0;
  v_consumed integer := 0;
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

  select
    count(*) filter (where b.credit_state = 'held')::integer,
    count(*) filter (where b.credit_state = 'consumed')::integer
    into v_held, v_consumed
  from public.bookings b
  join public.sessions s on s.id = b.session_id
  where b.participant_id = p_participant_id
    and b.credit_state in ('held', 'consumed')
    and public.gym_week_start(s.starts_at) = v_week
    and public.class_credit_kind(s.id) = v_kind;

  v_spent := coalesce(v_held, 0) + coalesce(v_consumed, 0);

  if v_mode = 'limited' then
    v_remaining := greatest(0, v_limit + v_adjustments - v_spent);
  end if;

  return jsonb_build_object(
    'participant_id', p_participant_id,
    'week_start', v_week,
    'kind', v_kind,
    'mode', v_mode,
    'weekly_limit', v_limit,
    'adjustments', v_adjustments,
    'held', coalesce(v_held, 0),
    'consumed', coalesce(v_consumed, 0),
    'spent', v_spent,
    'remaining', v_remaining,
    'entitlement_id', v_entitlement_id,
    'applies_to', v_applies_to,
    'access_override', v_override
  );
end;
$$;

comment on function public.class_credit_balance(uuid, timestamptz, uuid) is
  'Current class-credit snapshot. Unlimited never uses credits. Limited remaining subtracts held and consumed bookings this gym week.';

create or replace function public.class_credit_hold_state(
  p_participant_id uuid,
  p_session_id uuid,
  p_at timestamptz default null,
  p_override boolean default false
)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_at timestamptz := coalesce(p_at, clock_timestamp());
  v_balance jsonb;
  v_mode text;
  v_remaining integer;
  v_override boolean;
begin
  v_balance := public.class_credit_balance(p_participant_id, v_at, p_session_id);
  v_mode := v_balance->>'mode';
  v_override := coalesce((v_balance->>'access_override')::boolean, false);
  v_remaining := nullif(v_balance->>'remaining', '')::integer;

  if v_mode = 'unlimited' or v_override then
    return 'none';
  end if;

  if v_mode = 'limited' then
    if coalesce(v_remaining, 0) > 0 then
      return 'held';
    end if;
    if coalesce(p_override, false) then
      return 'none';
    end if;
    return null;
  end if;

  return 'none';
end;
$$;

comment on function public.class_credit_hold_state(uuid, uuid, timestamptz, boolean) is
  'held, none, or null (no_credit). Access overrides and unlimited plans never hold. Staff override books without a hold.';

revoke all on function public.class_credit_hold_state(uuid, uuid, timestamptz, boolean) from public;
revoke all on function public.class_credit_hold_state(uuid, uuid, timestamptz, boolean) from anon;
revoke all on function public.class_credit_hold_state(uuid, uuid, timestamptz, boolean) from authenticated;
grant execute on function public.class_credit_hold_state(uuid, uuid, timestamptz, boolean) to service_role;

drop function if exists public.book_session(uuid, uuid, text, timestamptz, uuid);

create function public.book_session(
  p_session_id uuid,
  p_participant_id uuid,
  p_actor text default null,
  p_now timestamptz default null,
  p_staff_user_id uuid default null,
  p_override boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_session public.sessions;
  v_capacity integer;
  v_occupied integer;
  v_status text;
  v_credit text := 'none';
  v_booking public.bookings;
  v_staff_id uuid := public.staff_actor_id(p_staff_user_id);
begin
  if p_session_id is null then
    raise exception 'session_not_found' using errcode = 'P0001';
  end if;
  if p_participant_id is null then
    raise exception 'participant_not_found' using errcode = 'P0001';
  end if;

  select *
    into v_session
  from public.sessions
  where id = p_session_id
  for update;

  if not found then
    raise exception 'session_not_found' using errcode = 'P0001';
  end if;

  if v_session.cancelled_at is not null then
    raise exception 'booking_closed' using errcode = 'P0001';
  end if;

  perform 1
  from public.participants
  where id = p_participant_id
  for update;

  if not found then
    raise exception 'participant_not_found' using errcode = 'P0001';
  end if;

  if exists (
    select 1
    from public.bookings
    where session_id = p_session_id
      and participant_id = p_participant_id
      and status in ('booked', 'waitlisted', 'attended', 'no_show')
  ) then
    raise exception 'already_booked' using errcode = 'P0001';
  end if;

  v_capacity := public.session_booking_capacity(v_session);
  if v_capacity is null then
    raise exception 'capacity_not_configured' using errcode = 'P0001';
  end if;

  select count(*)::integer
    into v_occupied
  from public.bookings
  where session_id = p_session_id
    and public.booking_occupies_spot(status);

  if v_occupied < v_capacity then
    v_status := 'booked';
    v_credit := public.class_credit_hold_state(
      p_participant_id,
      p_session_id,
      v_now,
      coalesce(p_override, false)
    );
    if v_credit is null then
      raise exception 'no_credit' using errcode = 'P0001';
    end if;
  else
    v_status := 'waitlisted';
    v_credit := 'none';
  end if;

  insert into public.bookings (
    session_id,
    participant_id,
    status,
    created_at,
    updated_at,
    created_by,
    booked_by,
    credit_state
  ) values (
    p_session_id,
    p_participant_id,
    v_status,
    v_now,
    v_now,
    nullif(btrim(p_actor), ''),
    v_staff_id,
    v_credit
  )
  returning * into v_booking;

  return to_jsonb(v_booking);
exception
  when unique_violation then
    raise exception 'already_booked' using errcode = 'P0001';
end;
$$;

comment on function public.book_session(uuid, uuid, text, timestamptz, uuid, boolean) is
  'Insert a booked or waitlisted row under a session lock. Limited plans hold one class credit when booked. Waitlist does not hold. p_override books without a hold. Duplicate active bookings raise already_booked.';

revoke all on function public.book_session(uuid, uuid, text, timestamptz, uuid, boolean) from public;
revoke all on function public.book_session(uuid, uuid, text, timestamptz, uuid, boolean) from anon;
revoke all on function public.book_session(uuid, uuid, text, timestamptz, uuid, boolean) from authenticated;
grant execute on function public.book_session(uuid, uuid, text, timestamptz, uuid, boolean) to service_role;

create or replace function public.cancel_booking(
  p_booking_id uuid,
  p_actor text default null,
  p_now timestamptz default null,
  p_staff_user_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_session_id uuid;
  v_session public.sessions;
  v_booking public.bookings;
  v_status text;
  v_credit text;
  v_was_occupying boolean;
  v_capacity integer;
  v_occupied integer;
  v_promoted public.bookings;
  v_last_promoted public.bookings;
  v_hold text;
  v_skipped uuid[] := '{}';
  v_actor text := nullif(btrim(p_actor), '');
  v_staff_id uuid := public.staff_actor_id(p_staff_user_id);
begin
  if p_booking_id is null then
    raise exception 'booking_not_found' using errcode = 'P0001';
  end if;

  select session_id
    into v_session_id
  from public.bookings
  where id = p_booking_id;

  if v_session_id is null then
    raise exception 'booking_not_found' using errcode = 'P0001';
  end if;

  select *
    into v_session
  from public.sessions
  where id = v_session_id
  for update;

  if not found then
    raise exception 'session_not_found' using errcode = 'P0001';
  end if;

  select *
    into v_booking
  from public.bookings
  where id = p_booking_id
  for update;

  if not found then
    raise exception 'booking_not_found' using errcode = 'P0001';
  end if;

  if v_booking.status in ('cancelled', 'late_cancelled') then
    return jsonb_build_object(
      'booking', to_jsonb(v_booking),
      'promoted', null
    );
  end if;

  if v_booking.status in ('attended', 'no_show') then
    raise exception 'not_booked' using errcode = 'P0001';
  end if;

  if v_now >= v_session.starts_at - interval '3 hours' then
    v_status := 'late_cancelled';
  else
    v_status := 'cancelled';
  end if;

  v_credit := v_booking.credit_state;
  if v_status = 'cancelled' and v_credit = 'held' then
    v_credit := 'released';
  end if;

  v_was_occupying := public.booking_occupies_spot(v_booking.status);

  update public.bookings
    set status = v_status,
        cancelled_at = v_now,
        cancelled_by = v_staff_id,
        cancelled_by_label = v_actor,
        credit_state = v_credit
  where id = p_booking_id
  returning * into v_booking;

  v_last_promoted := null;
  if v_was_occupying then
    v_capacity := public.session_booking_capacity(v_session);
    if v_capacity is not null then
      loop
        select count(*)::integer
          into v_occupied
        from public.bookings
        where session_id = v_session.id
          and public.booking_occupies_spot(status);

        exit when v_occupied >= v_capacity;

        select *
          into v_promoted
        from public.bookings
        where session_id = v_session.id
          and status = 'waitlisted'
          and not (id = any (v_skipped))
        order by created_at asc, id asc
        limit 1
        for update;

        exit when not found;

        perform 1
        from public.participants
        where id = v_promoted.participant_id
        for update;

        v_hold := public.class_credit_hold_state(
          v_promoted.participant_id,
          v_session.id,
          v_now,
          false
        );
        if v_hold is null then
          v_skipped := array_append(v_skipped, v_promoted.id);
          continue;
        end if;

        update public.bookings
          set status = 'booked',
              promoted_at = v_now,
              credit_state = v_hold
        where id = v_promoted.id
        returning * into v_promoted;

        v_last_promoted := v_promoted;
      end loop;
    end if;
  end if;

  return jsonb_build_object(
    'booking', to_jsonb(v_booking),
    'promoted', to_jsonb(v_last_promoted)
  );
end;
$$;

comment on function public.cancel_booking(uuid, text, timestamptz, uuid) is
  'Cancel a booked or waitlisted row. Early cancel (>3h) releases a held credit. Late cancel keeps the hold (SCH-7 consumes). Auto-promotes the oldest waitlisted row that can hold a credit.';

create or replace function public.check_in_booking(
  p_booking_id uuid,
  p_actor text default null,
  p_now timestamptz default null,
  p_staff_user_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_session_id uuid;
  v_booking public.bookings;
  v_actor text := nullif(btrim(p_actor), '');
  v_staff_id uuid := public.staff_actor_id(p_staff_user_id);
  v_credit text;
begin
  if p_booking_id is null then
    raise exception 'booking_not_found' using errcode = 'P0001';
  end if;

  select session_id
    into v_session_id
  from public.bookings
  where id = p_booking_id;

  if v_session_id is null then
    raise exception 'booking_not_found' using errcode = 'P0001';
  end if;

  perform 1
  from public.sessions
  where id = v_session_id
  for update;

  if not found then
    raise exception 'session_not_found' using errcode = 'P0001';
  end if;

  select *
    into v_booking
  from public.bookings
  where id = p_booking_id
  for update;

  if not found then
    raise exception 'booking_not_found' using errcode = 'P0001';
  end if;

  if v_booking.status = 'attended' then
    return to_jsonb(v_booking);
  end if;

  if v_booking.status is distinct from 'booked' then
    raise exception 'not_booked' using errcode = 'P0001';
  end if;

  v_credit := v_booking.credit_state;
  if v_credit = 'held' then
    v_credit := 'consumed';
  end if;

  update public.bookings
    set status = 'attended',
        checked_in_at = v_now,
        checked_in_by = v_staff_id,
        checked_in_by_label = v_actor,
        credit_state = v_credit
  where id = p_booking_id
  returning * into v_booking;

  return to_jsonb(v_booking);
end;
$$;

comment on function public.check_in_booking(uuid, text, timestamptz, uuid) is
  'Mark a booked row attended and consume a held class credit. Repeat check-in is a no-op.';
