-- AUTH-2: staff UUID actors on bookings (staff_users.id from staff-key auth).
-- Existing text actor labels move to *_label so booked_by / cancelled_by /
-- checked_in_by / no_show_by can be uuid FKs. JSON still exposes the text
-- labels on the original field names plus booked_by as uuid.
-- Needs owner OK before production apply. Do not db push from this PR.

create or replace function public.staff_actor_id(p_staff_user_id uuid)
returns uuid
language sql
stable
set search_path = public
as $$
  select s.id from public.staff_users s where s.id = p_staff_user_id
$$;

comment on function public.staff_actor_id(uuid) is
  'Returns staff_users.id when the uuid exists, otherwise null. Booking RPCs use this so a missing staff row never fails the roster write.';

revoke all on function public.staff_actor_id(uuid) from public;
revoke all on function public.staff_actor_id(uuid) from anon;
revoke all on function public.staff_actor_id(uuid) from authenticated;
grant execute on function public.staff_actor_id(uuid) to service_role;

do $rename$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'bookings'
      and column_name = 'cancelled_by'
      and data_type in ('text', 'character varying')
  ) then
    alter table public.bookings rename column cancelled_by to cancelled_by_label;
  end if;
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'bookings'
      and column_name = 'checked_in_by'
      and data_type in ('text', 'character varying')
  ) then
    alter table public.bookings rename column checked_in_by to checked_in_by_label;
  end if;
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'bookings'
      and column_name = 'no_show_by'
      and data_type in ('text', 'character varying')
  ) then
    alter table public.bookings rename column no_show_by to no_show_by_label;
  end if;
end
$rename$;

alter table public.bookings
  add column if not exists booked_by uuid references public.staff_users (id) on delete set null;

alter table public.bookings
  add column if not exists cancelled_by uuid references public.staff_users (id) on delete set null;

alter table public.bookings
  add column if not exists checked_in_by uuid references public.staff_users (id) on delete set null;

alter table public.bookings
  add column if not exists no_show_by uuid references public.staff_users (id) on delete set null;

comment on column public.bookings.booked_by is
  'staff_users.id of the authenticated staff key that created the booking. Null for shared-key / session callers.';
comment on column public.bookings.cancelled_by is
  'staff_users.id of the authenticated staff key that cancelled the booking.';
comment on column public.bookings.checked_in_by is
  'staff_users.id of the authenticated staff key that checked the booking in.';
comment on column public.bookings.no_show_by is
  'staff_users.id of the authenticated staff key that marked the booking no-show.';
comment on column public.bookings.cancelled_by_label is
  'Text actor label for the cancel (staff:uuid, legacy_shared_key, session email). Kept for the HTTP contract.';
comment on column public.bookings.checked_in_by_label is
  'Text actor label for check-in. Kept for the HTTP contract.';
comment on column public.bookings.no_show_by_label is
  'Text actor label for no-show. Kept for the HTTP contract.';

drop function if exists public.book_session(uuid, uuid, text, timestamptz);
drop function if exists public.book_session(uuid, uuid, text, uuid, timestamptz);
drop function if exists public.book_session(uuid, uuid, text, timestamptz, uuid);
drop function if exists public.cancel_booking(uuid, text, timestamptz);
drop function if exists public.cancel_booking(uuid, text, uuid, timestamptz);
drop function if exists public.cancel_booking(uuid, text, timestamptz, uuid);
drop function if exists public.check_in_booking(uuid, text, timestamptz);
drop function if exists public.check_in_booking(uuid, text, uuid, timestamptz);
drop function if exists public.check_in_booking(uuid, text, timestamptz, uuid);
drop function if exists public.mark_booking_no_show(uuid, text, timestamptz);
drop function if exists public.mark_booking_no_show(uuid, text, uuid, timestamptz);
drop function if exists public.mark_booking_no_show(uuid, text, timestamptz, uuid);

create function public.book_session(
  p_session_id uuid,
  p_participant_id uuid,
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
  v_session public.sessions;
  v_capacity integer;
  v_occupied integer;
  v_status text;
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
  else
    v_status := 'waitlisted';
  end if;

  insert into public.bookings (
    session_id,
    participant_id,
    status,
    created_at,
    updated_at,
    created_by,
    booked_by
  ) values (
    p_session_id,
    p_participant_id,
    v_status,
    v_now,
    v_now,
    nullif(btrim(p_actor), ''),
    v_staff_id
  )
  returning * into v_booking;

  return to_jsonb(v_booking);
exception
  when unique_violation then
    raise exception 'already_booked' using errcode = 'P0001';
end;
$$;

comment on function public.book_session(uuid, uuid, text, timestamptz, uuid) is
  'Insert a booked or waitlisted row under a session lock. Duplicate active bookings raise already_booked. Does not charge or hold credit. p_staff_user_id is staff_users.id when a staff key booked.';

revoke all on function public.book_session(uuid, uuid, text, timestamptz, uuid) from public;
revoke all on function public.book_session(uuid, uuid, text, timestamptz, uuid) from anon;
revoke all on function public.book_session(uuid, uuid, text, timestamptz, uuid) from authenticated;
grant execute on function public.book_session(uuid, uuid, text, timestamptz, uuid) to service_role;

create function public.cancel_booking(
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
  v_was_occupying boolean;
  v_capacity integer;
  v_occupied integer;
  v_promoted public.bookings;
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

  v_was_occupying := public.booking_occupies_spot(v_booking.status);

  update public.bookings
    set status = v_status,
        cancelled_at = v_now,
        cancelled_by = v_staff_id,
        cancelled_by_label = v_actor
  where id = p_booking_id
  returning * into v_booking;

  v_promoted := null;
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
        order by created_at asc, id asc
        limit 1
        for update;

        exit when not found;

        update public.bookings
          set status = 'booked',
              promoted_at = v_now
        where id = v_promoted.id
        returning * into v_promoted;
      end loop;
    end if;
  end if;

  return jsonb_build_object(
    'booking', to_jsonb(v_booking),
    'promoted', to_jsonb(v_promoted)
  );
end;
$$;

comment on function public.cancel_booking(uuid, text, timestamptz, uuid) is
  'Cancel a booked or waitlisted row. At or inside 3 elapsed hours before starts_at is late_cancelled. Both free the spot. Auto-promotes the oldest waitlisted row under the session lock. Repeat cancel is a no-op.';

revoke all on function public.cancel_booking(uuid, text, timestamptz, uuid) from public;
revoke all on function public.cancel_booking(uuid, text, timestamptz, uuid) from anon;
revoke all on function public.cancel_booking(uuid, text, timestamptz, uuid) from authenticated;
grant execute on function public.cancel_booking(uuid, text, timestamptz, uuid) to service_role;

create function public.check_in_booking(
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

  update public.bookings
    set status = 'attended',
        checked_in_at = v_now,
        checked_in_by = v_staff_id,
        checked_in_by_label = v_actor
  where id = p_booking_id
  returning * into v_booking;

  return to_jsonb(v_booking);
end;
$$;

comment on function public.check_in_booking(uuid, text, timestamptz, uuid) is
  'Mark a booked row attended. Waitlist and cancelled rows raise not_booked. Repeat check-in is a no-op. Later credit slice may consume here.';

revoke all on function public.check_in_booking(uuid, text, timestamptz, uuid) from public;
revoke all on function public.check_in_booking(uuid, text, timestamptz, uuid) from anon;
revoke all on function public.check_in_booking(uuid, text, timestamptz, uuid) from authenticated;
grant execute on function public.check_in_booking(uuid, text, timestamptz, uuid) to service_role;

create function public.mark_booking_no_show(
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

  if v_booking.status = 'no_show' then
    return to_jsonb(v_booking);
  end if;

  if v_booking.status is distinct from 'booked' then
    raise exception 'not_booked' using errcode = 'P0001';
  end if;

  if v_now < v_session.starts_at then
    raise exception 'booking_closed' using errcode = 'P0001';
  end if;

  update public.bookings
    set status = 'no_show',
        no_show_at = v_now,
        no_show_by = v_staff_id,
        no_show_by_label = v_actor
  where id = p_booking_id
  returning * into v_booking;

  return to_jsonb(v_booking);
end;
$$;

comment on function public.mark_booking_no_show(uuid, text, timestamptz, uuid) is
  'Mark a booked row no_show after the session start. Does not auto-promote the waitlist. Repeat no-show is a no-op.';

revoke all on function public.mark_booking_no_show(uuid, text, timestamptz, uuid) from public;
revoke all on function public.mark_booking_no_show(uuid, text, timestamptz, uuid) from anon;
revoke all on function public.mark_booking_no_show(uuid, text, timestamptz, uuid) from authenticated;
grant execute on function public.mark_booking_no_show(uuid, text, timestamptz, uuid) to service_role;
