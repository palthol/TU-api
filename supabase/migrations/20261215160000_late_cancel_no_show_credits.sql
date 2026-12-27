-- SCH-7: late cancel and no-show consume a held class credit.
-- Early cancel still releases (SCH-6). Waitlist still does not hold.
-- Implemented as a BEFORE UPDATE trigger so existing RPCs stay in place.
-- Needs owner OK before production apply. Do not db push from this PR.

create or replace function public.bookings_apply_credit_outcome()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.credit_state is distinct from 'held' then
    return new;
  end if;
  if new.status is not distinct from old.status then
    return new;
  end if;

  if new.status = 'cancelled' then
    new.credit_state := 'released';
  elsif new.status in ('attended', 'late_cancelled', 'no_show') then
    new.credit_state := 'consumed';
  end if;

  return new;
end;
$$;

comment on function public.bookings_apply_credit_outcome() is
  'BEFORE UPDATE: a held class credit is released on early cancel and consumed on check-in, late cancel, or no-show.';

drop trigger if exists bookings_apply_credit_outcome on public.bookings;
create trigger bookings_apply_credit_outcome
  before update on public.bookings
  for each row
  execute function public.bookings_apply_credit_outcome();

comment on column public.bookings.credit_state is
  'none = no class credit involved. held = booked limited credit. consumed = check-in, late cancel, or no-show. released = early cancel returned the hold.';
