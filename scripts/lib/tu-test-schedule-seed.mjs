/**
 * Local/test-only scheduling v2 fixtures for booking and check-in.
 * Never call this against production — callers must assertNonProductionTargets first.
 *
 * Fake names only. Classes and templates are tagged with [TU-TEST] / tu-test-run:
 * so tu-test-cleanup can remove them.
 */

import { addDaysToIsoDate, nyWeekStart } from '../../services/api/src/lib/gymTime.js';
import { tuTestDisplayName, tuTestEmail, tuTestRunNote } from './tu-test-data.mjs';

export const WAITLIST_CLASS_CAPACITY = 2;
export const MIN_BOOKING_PEOPLE = 3;

/** Weekly catalog used by tu-test --schedule. Capacity 2 forces a waitlist. */
export function schedulingClassCatalog(runId) {
  const note = tuTestRunNote(runId);
  return [
    {
      key: 'gi',
      name: tuTestDisplayName(runId, 'Gi Fundamentals'),
      instructor: tuTestDisplayName(runId, 'Coach Avery'),
      day_of_week: 1,
      start_time: '18:00:00',
      duration_minutes: 60,
      capacity: WAITLIST_CLASS_CAPACITY,
      description: `${note} Fake weekday class for booking tests.`,
    },
    {
      key: 'open',
      name: tuTestDisplayName(runId, 'Sunday Open Mat'),
      instructor: tuTestDisplayName(runId, 'Coach Riley'),
      day_of_week: 7,
      start_time: '10:00:00',
      duration_minutes: 90,
      capacity: 12,
      description: `${note} Fake Sunday open mat.`,
    },
  ];
}

function throwIf(error, label) {
  if (error) {
    const err = new Error(`${label}: ${error.message || error}`);
    err.cause = error;
    throw err;
  }
}

/**
 * Insert extra fake people (participant + account + membership) until `needed`.
 * Emails stay on @tu-test.invalid so cleanup can find them.
 */
export async function ensureFakePeople(supabase, { runId, existing, needed = MIN_BOOKING_PEOPLE }) {
  const people = [...existing];
  let extra = 0;
  while (people.length < needed) {
    const suffix = `${runId}-db-${extra}`;
    const email = tuTestEmail(suffix);
    const fullName = tuTestDisplayName(runId, `Casey Quayle ${extra + 1}`);
    const { data: participant, error: pErr } = await supabase
      .from('participants')
      .insert({
        full_name: fullName,
        date_of_birth: '1994-03-12',
        email,
        cell_phone: `5550100${String(100 + extra).slice(-3)}`,
      })
      .select('id')
      .single();
    throwIf(pErr, 'participant insert');

    const { data: account, error: aErr } = await supabase
      .from('accounts')
      .insert({
        primary_contact_name: fullName,
        primary_contact_email: email,
        notes: tuTestRunNote(runId),
      })
      .select('id')
      .single();
    throwIf(aErr, 'account insert');

    const { error: mErr } = await supabase.from('account_members').insert({
      account_id: account.id,
      participant_id: participant.id,
      role: 'payer',
    });
    throwIf(mErr, 'account_members insert');

    people.push({
      email,
      participantId: participant.id,
      accountId: account.id,
    });
    extra += 1;
  }
  return people;
}

/**
 * Weekly classes, generate_sessions_from_classes for the next 4 Eastern weeks,
 * then bookings: booked, waitlisted, and checked-in (attended).
 */
export async function seedSchedulingV2(supabase, { runId, participantIds, actor = 'tu-test-seed' }) {
  if (!Array.isArray(participantIds) || participantIds.length < MIN_BOOKING_PEOPLE) {
    throw new Error(`seedSchedulingV2 needs at least ${MIN_BOOKING_PEOPLE} participant ids`);
  }

  const catalog = schedulingClassCatalog(runId);
  const classesByKey = {};
  // Current Eastern Monday, not "today". Starting from a Tuesday/Sunday skips
  // this week's Gi (Monday) session, so GET credits without session_id (this
  // gym week) would show remaining=1 / consumed=0 after a next-week check-in.
  const startDate = nyWeekStart();
  const endDate = addDaysToIsoDate(startDate, 27);

  for (const cls of catalog) {
    const { data: classRow, error: classErr } = await supabase
      .from('classes')
      .insert({
        name: cls.name,
        instructor: cls.instructor,
        day_of_week: cls.day_of_week,
        recurrence: 'weekly',
        start_time: cls.start_time,
        duration_minutes: cls.duration_minutes,
        capacity: cls.capacity,
        is_active: true,
        description: cls.description,
      })
      .select('id')
      .single();
    throwIf(classErr, `classes insert (${cls.key})`);

    const { data: generated, error: gErr } = await supabase.rpc('generate_sessions_from_classes', {
      p_start_date: startDate,
      p_end_date: endDate,
      p_class_id: classRow.id,
    });
    throwIf(gErr, `generate_sessions_from_classes (${cls.key})`);

    const { data: sessionRows, error: sErr } = await supabase
      .from('sessions')
      .select('id, starts_at')
      .eq('class_id', classRow.id)
      .order('starts_at', { ascending: true });
    throwIf(sErr, `sessions list (${cls.key})`);

    classesByKey[cls.key] = {
      classId: classRow.id,
      templateId: null,
      createdCount: generated?.created_count ?? (sessionRows ?? []).length,
      sessions: sessionRows ?? [],
    };
  }

  const giSessions = classesByKey.gi.sessions;
  if (!giSessions.length) {
    throw new Error('generate_sessions_from_classes created no Gi Fundamentals sessions in the next 4 weeks');
  }

  const sessionId = giSessions[0].id;
  const [bookedId, secondBookedId, waitlistedId] = participantIds;

  const bookings = [];
  for (const participantId of [bookedId, secondBookedId, waitlistedId]) {
    const { data, error } = await supabase.rpc('book_session', {
      p_session_id: sessionId,
      p_participant_id: participantId,
      p_actor: actor,
    });
    throwIf(error, 'book_session');
    bookings.push(data);
  }

  const booked = bookings.find((row) => row.status === 'booked');
  const waitlisted = bookings.find((row) => row.status === 'waitlisted');
  if (!booked || !waitlisted) {
    throw new Error(
      `expected booked + waitlisted on capacity-${WAITLIST_CLASS_CAPACITY} session, got ${bookings.map((b) => b.status).join(',')}`,
    );
  }

  const { data: checkedIn, error: cErr } = await supabase.rpc('check_in_booking', {
    p_booking_id: booked.id,
    p_actor: actor,
  });
  throwIf(cErr, 'check_in_booking');

  return {
    classes: classesByKey,
    sessionId,
    bookings: {
      booked: { ...booked, status: 'attended', checked_in_at: checkedIn?.checked_in_at ?? booked.checked_in_at },
      waitlisted,
      checkedIn,
    },
  };
}
