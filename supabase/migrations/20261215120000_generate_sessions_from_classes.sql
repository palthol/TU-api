-- SCH-1: materialize weekly classes into sessions for a gym-local date range.
-- Reuses ny_wall_clock_to_utc from 20261101100500. Unique (class_id, starts_at)
-- makes the generator idempotent, including cancelled rows that still occupy the slot.
-- Needs owner OK before production apply. Do not db push from this PR.

create unique index if not exists sessions_class_id_starts_at_unique
  on public.sessions (class_id, starts_at)
  where class_id is not null;

comment on index public.sessions_class_id_starts_at_unique is
  'Idempotent generate_sessions_from_classes: one row per class occurrence. Soft-cancelled sessions still occupy the slot.';

create or replace function public.generate_sessions_from_classes(
  p_start_date date,
  p_end_date date,
  p_class_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_class record;
  v_result jsonb;
begin
  if p_start_date is null then
    raise exception 'invalid_start';
  end if;
  if p_end_date is null then
    raise exception 'invalid_end';
  end if;
  if p_end_date < p_start_date then
    raise exception 'end_must_be_on_or_after_start';
  end if;
  if (p_end_date - p_start_date) > 366 then
    raise exception 'range_too_long';
  end if;

  if p_class_id is not null then
    select c.id, c.is_active
      into v_class
    from public.classes c
    where c.id = p_class_id;

    if v_class.id is null then
      raise exception 'class_not_found';
    end if;
    if not v_class.is_active then
      raise exception 'class_inactive';
    end if;
  end if;

  with dates as (
    select generate_series(p_start_date, p_end_date, interval '1 day')::date as d
  ),
  active_classes as (
    select c.*
    from public.classes c
    where c.is_active
      and (p_class_id is null or c.id = p_class_id)
  ),
  resolved as (
    select
      c.id as class_id,
      c.name as session_label,
      c.capacity,
      c.duration_minutes,
      public.ny_wall_clock_to_utc(d.d + c.start_time) as starts_at
    from dates d
    inner join active_classes c
      on extract(isodow from d.d)::integer = c.day_of_week
  ),
  candidates as (
    select
      r.class_id,
      r.session_label,
      r.capacity,
      r.starts_at,
      r.starts_at + make_interval(mins => r.duration_minutes) as ends_at
    from resolved r
    where r.starts_at is not null
  ),
  inserted as (
    insert into public.sessions (
      starts_at,
      ends_at,
      schedule_template_id,
      class_id,
      capacity,
      session_label,
      notes
    )
    select
      c.starts_at,
      c.ends_at,
      null,
      c.class_id,
      c.capacity,
      c.session_label,
      null
    from candidates c
    where not exists (
      select 1
      from public.sessions s
      where s.class_id = c.class_id
        and s.starts_at = c.starts_at
    )
    on conflict (class_id, starts_at)
      where class_id is not null
    do nothing
    returning
      id,
      starts_at,
      ends_at,
      session_label,
      schedule_template_id,
      class_id,
      capacity,
      notes,
      cancelled_at,
      created_at,
      updated_at
  )
  select jsonb_build_object(
    'created_count', (select count(*)::integer from inserted),
    'skipped_count',
      (select count(*)::integer from candidates)
      - (select count(*)::integer from inserted),
    'created', coalesce(
      (
        select jsonb_agg(to_jsonb(i) order by i.starts_at, i.id)
        from inserted i
      ),
      '[]'::jsonb
    )
  )
  into v_result;

  return v_result;
end;
$$;

comment on function public.generate_sessions_from_classes(date, date, uuid) is
  'Expands active weekly classes into sessions for an inclusive America/New_York calendar-date range. day_of_week is ISO (1=Mon..7=Sun). start_time is America/New_York wall-clock, stored as UTC (earlier instant on fall-back). Nonexistent spring-forward times are omitted and are not counted as skipped. Retries skip existing (class_id, starts_at) rows, including cancelled sessions.';

revoke all on function public.generate_sessions_from_classes(date, date, uuid) from public;
revoke all on function public.generate_sessions_from_classes(date, date, uuid) from anon;
revoke all on function public.generate_sessions_from_classes(date, date, uuid) from authenticated;
grant execute on function public.generate_sessions_from_classes(date, date, uuid) to service_role;
