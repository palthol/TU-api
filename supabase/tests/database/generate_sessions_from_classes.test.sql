begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

insert into public.classes (
  id, name, instructor, day_of_week, start_time, duration_minutes, capacity, is_active
)
values
  ('b2000000-0000-4000-8000-000000000010', 'Summer Class', 'Alex', 1, '19:00', 60, 12, true),
  ('b2000000-0000-4000-8000-000000000011', 'Winter Class', 'Alex', 1, '19:00', 60, 12, true),
  ('b2000000-0000-4000-8000-000000000012', 'Fold Class', 'Alex', 7, '01:30', 60, 8, true),
  ('b2000000-0000-4000-8000-000000000013', 'Gap Class', 'Alex', 7, '02:30', 45, 8, true),
  ('b2000000-0000-4000-8000-000000000014', 'After Gap', 'Alex', 7, '03:30', 30, 8, true),
  ('b2000000-0000-4000-8000-000000000015', 'Inactive', 'Alex', 1, '19:00', 60, 12, false);

select is(
  (public.generate_sessions_from_classes('2026-06-01', '2026-06-01', 'b2000000-0000-4000-8000-000000000010')->>'created_count')::integer,
  1,
  'summer class creates one session'
);

select is(
  (
    select starts_at
    from public.sessions
    where class_id = 'b2000000-0000-4000-8000-000000000010'
  ),
  timestamptz '2026-06-01 23:00:00+00',
  'summer 19:00 Eastern is stored as 23:00 UTC'
);

select is(
  (
    select capacity
    from public.sessions
    where class_id = 'b2000000-0000-4000-8000-000000000010'
  ),
  12,
  'generated session copies class capacity'
);

select is(
  (public.generate_sessions_from_classes('2026-06-01', '2026-06-01', 'b2000000-0000-4000-8000-000000000010')->>'created_count')::integer,
  0,
  'retry creates nothing'
);

select is(
  (public.generate_sessions_from_classes('2026-06-01', '2026-06-01', 'b2000000-0000-4000-8000-000000000010')->>'skipped_count')::integer,
  1,
  'retry reports the existing occurrence as skipped'
);

select is(
  (public.generate_sessions_from_classes('2026-01-05', '2026-01-05', 'b2000000-0000-4000-8000-000000000011')->>'created_count')::integer,
  1,
  'winter class creates one session'
);

select is(
  (
    select starts_at
    from public.sessions
    where class_id = 'b2000000-0000-4000-8000-000000000011'
  ),
  timestamptz '2026-01-06 00:00:00+00',
  'winter 19:00 Eastern is stored as 00:00 UTC the next day'
);

select is(
  (public.generate_sessions_from_classes('2026-11-01', '2026-11-01', 'b2000000-0000-4000-8000-000000000012')->>'created_count')::integer,
  1,
  'fall-back 01:30 creates one session'
);

select is(
  (
    select starts_at
    from public.sessions
    where class_id = 'b2000000-0000-4000-8000-000000000012'
  ),
  timestamptz '2026-11-01 05:30:00+00',
  'fall-back 01:30 uses the earlier Eastern instant'
);

select is(
  (public.generate_sessions_from_classes('2027-03-14', '2027-03-14', 'b2000000-0000-4000-8000-000000000013')->>'created_count')::integer,
  0,
  'spring-forward 02:30 creates no session'
);

select is(
  (public.generate_sessions_from_classes('2027-03-14', '2027-03-14', 'b2000000-0000-4000-8000-000000000013')->>'skipped_count')::integer,
  0,
  'spring-forward gap is omitted, not skipped'
);

select is(
  (public.generate_sessions_from_classes('2027-03-14', '2027-03-14', 'b2000000-0000-4000-8000-000000000014')->>'created_count')::integer,
  1,
  '03:30 after the spring-forward creates one session'
);

select throws_ok(
  $$select public.generate_sessions_from_classes('2026-06-01', '2026-06-01', 'b2000000-0000-4000-8000-000000000015')$$,
  'P0001',
  'class_inactive',
  'inactive class raises class_inactive'
);

select throws_ok(
  $$select public.generate_sessions_from_classes('2026-06-01', '2026-06-01', 'b2000000-0000-4000-8000-0000000000ff')$$,
  'P0001',
  'class_not_found',
  'unknown class raises class_not_found'
);

update public.sessions
set cancelled_at = clock_timestamp()
where class_id = 'b2000000-0000-4000-8000-000000000010';

select is(
  (public.generate_sessions_from_classes('2026-06-01', '2026-06-01', 'b2000000-0000-4000-8000-000000000010')->>'created_count')::integer,
  0,
  'cancelled class occurrence still occupies the unique slot'
);

select ok(
  not has_function_privilege('anon', 'public.generate_sessions_from_classes(date, date, uuid)', 'execute'),
  'anonymous cannot generate class sessions'
);
select ok(
  not has_function_privilege('authenticated', 'public.generate_sessions_from_classes(date, date, uuid)', 'execute'),
  'authenticated cannot generate class sessions'
);
select ok(
  has_function_privilege('service_role', 'public.generate_sessions_from_classes(date, date, uuid)', 'execute'),
  'service_role can generate class sessions'
);

select * from finish();
rollback;
