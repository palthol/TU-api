begin;
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

select has_column('public', 'bookings', 'booked_by', 'booked_by uuid exists');
select has_column('public', 'bookings', 'cancelled_by_label', 'cancelled_by text moved to cancelled_by_label');
select has_column('public', 'bookings', 'checked_in_by_label', 'checked_in_by text moved to checked_in_by_label');
select has_column('public', 'bookings', 'no_show_by_label', 'no_show_by text moved to no_show_by_label');
select col_type_is('public', 'bookings', 'booked_by', 'uuid', 'booked_by is uuid');
select col_type_is('public', 'bookings', 'cancelled_by', 'uuid', 'cancelled_by is uuid');
select col_type_is('public', 'bookings', 'checked_in_by', 'uuid', 'checked_in_by is uuid');
select col_type_is('public', 'bookings', 'no_show_by', 'uuid', 'no_show_by is uuid');
select col_type_is('public', 'bookings', 'cancelled_by_label', 'text', 'cancelled_by_label is text');
select fk_ok(
  'public', 'bookings', 'booked_by',
  'public', 'staff_users', 'id',
  'booked_by references staff_users.id'
);
select fk_ok(
  'public', 'bookings', 'cancelled_by',
  'public', 'staff_users', 'id',
  'cancelled_by references staff_users.id'
);
select fk_ok(
  'public', 'bookings', 'checked_in_by',
  'public', 'staff_users', 'id',
  'checked_in_by references staff_users.id'
);
select fk_ok(
  'public', 'bookings', 'no_show_by',
  'public', 'staff_users', 'id',
  'no_show_by references staff_users.id'
);

select ok(
  not has_function_privilege('anon', 'public.book_session(uuid, uuid, text, timestamptz, uuid, boolean)', 'execute'),
  'anonymous cannot book sessions'
);
select ok(
  not has_function_privilege('authenticated', 'public.book_session(uuid, uuid, text, timestamptz, uuid, boolean)', 'execute'),
  'authenticated cannot book sessions'
);
select ok(
  has_function_privilege('service_role', 'public.book_session(uuid, uuid, text, timestamptz, uuid, boolean)', 'execute'),
  'service_role can book sessions'
);
select ok(
  not has_function_privilege('anon', 'public.cancel_booking(uuid, text, timestamptz, uuid)', 'execute'),
  'anonymous cannot cancel bookings'
);
select ok(
  has_function_privilege('service_role', 'public.cancel_booking(uuid, text, timestamptz, uuid)', 'execute'),
  'service_role can cancel bookings'
);
select ok(
  not has_function_privilege('anon', 'public.check_in_booking(uuid, text, timestamptz, uuid)', 'execute'),
  'anonymous cannot check in'
);
select ok(
  has_function_privilege('service_role', 'public.check_in_booking(uuid, text, timestamptz, uuid)', 'execute'),
  'service_role can check in'
);
select ok(
  not has_function_privilege('anon', 'public.mark_booking_no_show(uuid, text, timestamptz, uuid)', 'execute'),
  'anonymous cannot mark no-show'
);
select ok(
  has_function_privilege('service_role', 'public.mark_booking_no_show(uuid, text, timestamptz, uuid)', 'execute'),
  'service_role can mark no-show'
);

insert into public.staff_users (
  id, email, display_name, role, key_hash, key_prefix, active
) values (
  'a1000000-0000-4000-8000-000000000001',
  'desk@tu-test.invalid',
  'Desk Test',
  'front_desk',
  repeat('a', 64),
  'tu_sk_aaaaaa',
  true
);

insert into public.classes (
  id, name, instructor, day_of_week, start_time, duration_minutes, capacity
) values (
  'c1000000-0000-4000-8000-000000000001',
  'Staff Actor Class',
  'Alex',
  1,
  '19:00',
  60,
  8
);

insert into public.sessions (
  id, starts_at, ends_at, session_label, class_id, capacity
) values (
  'e1000000-0000-4000-8000-000000000001',
  timestamptz '2027-06-01 23:00:00+00',
  timestamptz '2027-06-02 00:00:00+00',
  'Staff Actor Class',
  'c1000000-0000-4000-8000-000000000001',
  8
);

insert into public.participants (id, full_name, email, date_of_birth)
values
  ('d1000000-0000-4000-8000-000000000001', '[TU-TEST] Pat One', 'pat-one@tu-test.invalid', '1990-01-01'),
  ('d1000000-0000-4000-8000-000000000002', '[TU-TEST] Pat Two', 'pat-two@tu-test.invalid', '1990-01-01');

select is(
  public.staff_actor_id('a1000000-0000-4000-8000-000000000001'),
  'a1000000-0000-4000-8000-000000000001'::uuid,
  'staff_actor_id returns an existing staff row'
);
select is(
  public.staff_actor_id('a1000000-0000-4000-8000-000000000099'),
  null,
  'unknown staff uuid resolves to null'
);

select is(
  public.book_session(
    p_session_id := 'e1000000-0000-4000-8000-000000000001',
    p_participant_id := 'd1000000-0000-4000-8000-000000000001',
    p_actor := 'staff:a1000000-0000-4000-8000-000000000001',
    p_staff_user_id := 'a1000000-0000-4000-8000-000000000001'
  )->>'booked_by',
  'a1000000-0000-4000-8000-000000000001',
  'book_session stores staff uuid on booked_by'
);

select is(
  (
    select created_by
    from public.bookings
    where participant_id = 'd1000000-0000-4000-8000-000000000001'
  ),
  'staff:a1000000-0000-4000-8000-000000000001',
  'book_session still stores the text actor label'
);

select is(
  public.book_session(
    p_session_id := 'e1000000-0000-4000-8000-000000000001',
    p_participant_id := 'd1000000-0000-4000-8000-000000000002',
    p_actor := 'legacy_shared_key',
    p_staff_user_id := 'a1000000-0000-4000-8000-000000000099'
  )->>'booked_by',
  null,
  'unknown staff uuid does not fail the book and stores null booked_by'
);

select is(
  (
    select public.cancel_booking(
      p_booking_id := b.id,
      p_actor := 'staff:a1000000-0000-4000-8000-000000000001',
      p_staff_user_id := 'a1000000-0000-4000-8000-000000000001',
      p_now := timestamptz '2027-05-01 12:00:00+00'
    )->'booking'->>'cancelled_by'
    from public.bookings b
    where b.participant_id = 'd1000000-0000-4000-8000-000000000002'
  ),
  'a1000000-0000-4000-8000-000000000001',
  'cancel_booking stores staff uuid on cancelled_by'
);

select is(
  (
    select cancelled_by_label
    from public.bookings
    where participant_id = 'd1000000-0000-4000-8000-000000000002'
  ),
  'staff:a1000000-0000-4000-8000-000000000001',
  'cancel_booking stores the text actor on cancelled_by_label'
);

select is(
  (
    select public.check_in_booking(
      p_booking_id := b.id,
      p_actor := 'staff:a1000000-0000-4000-8000-000000000001',
      p_staff_user_id := 'a1000000-0000-4000-8000-000000000001'
    )->>'checked_in_by'
    from public.bookings b
    where b.participant_id = 'd1000000-0000-4000-8000-000000000001'
  ),
  'a1000000-0000-4000-8000-000000000001',
  'check_in_booking stores staff uuid on checked_in_by'
);

-- Reset that row to booked so no-show can run after the session start.
update public.bookings
  set status = 'booked',
      checked_in_at = null,
      checked_in_by = null,
      checked_in_by_label = null
where participant_id = 'd1000000-0000-4000-8000-000000000001';

select is(
  (
    select public.mark_booking_no_show(
      p_booking_id := b.id,
      p_actor := 'staff:a1000000-0000-4000-8000-000000000001',
      p_staff_user_id := 'a1000000-0000-4000-8000-000000000001',
      p_now := timestamptz '2027-06-01 23:05:00+00'
    )->>'no_show_by'
    from public.bookings b
    where b.participant_id = 'd1000000-0000-4000-8000-000000000001'
  ),
  'a1000000-0000-4000-8000-000000000001',
  'mark_booking_no_show stores staff uuid on no_show_by'
);

select * from finish();
rollback;
