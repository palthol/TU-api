import { parseIsoDate } from '../../lib/adminRequestValidation.js';
import { sendDatabaseError } from '../../lib/exposeSupabaseError.js';
import { addDaysToIsoDate, listIsoDatesInclusive, nyCalendarDate } from '../../lib/gymTime.js';

export const REPORT_WINDOW_DAYS = 14;
export const REPORT_MAX_DAYS = 92;

function parseReportRange(query) {
  const hasFrom = query?.from != null && query.from !== '';
  const hasTo = query?.to != null && query.to !== '';
  if (hasFrom !== hasTo) {
    return { ok: false, error: hasFrom ? 'invalid_to' : 'invalid_from' };
  }

  let from;
  let to;
  if (hasFrom) {
    from = parseIsoDate(query.from);
    to = parseIsoDate(query.to);
    if (!from) return { ok: false, error: 'invalid_from' };
    if (!to) return { ok: false, error: 'invalid_to' };
    if (to < from) return { ok: false, error: 'end_must_be_on_or_after_start' };
  } else {
    to = nyCalendarDate();
    from = addDaysToIsoDate(to, -(REPORT_WINDOW_DAYS - 1));
  }

  if (listIsoDatesInclusive(from, to).length > REPORT_MAX_DAYS) {
    return { ok: false, error: 'range_too_long' };
  }
  return { ok: true, from, to };
}

function sessionBounds(from, to) {
  return {
    startAt: `${from}T00:00:00.000Z`,
    endAt: `${to}T23:59:59.999Z`,
  };
}

async function loadSessionsInRange(supabase, from, to) {
  const { startAt, endAt } = sessionBounds(from, to);
  const { data, error } = await supabase
    .from('sessions')
    .select('id, starts_at, ends_at, session_label, class_id, cancelled_at')
    .gte('starts_at', startAt)
    .lte('starts_at', endAt)
    .order('starts_at', { ascending: true });
  if (error) return { error };
  return { rows: data ?? [] };
}

async function loadBookingsForSessions(supabase, sessionIds) {
  const ids = [...new Set((sessionIds || []).filter(Boolean))];
  if (!ids.length) return { rows: [] };
  const { data, error } = await supabase
    .from('bookings')
    .select('id, session_id, participant_id, status, credit_state')
    .in('session_id', ids);
  if (error) return { error };
  return { rows: data ?? [] };
}

function sessionReportRow(session, bookingRows) {
  const rows = Array.isArray(bookingRows) ? bookingRows : [];
  return {
    session_id: session.id,
    starts_at: session.starts_at,
    ends_at: session.ends_at ?? null,
    session_label: session.session_label ?? null,
    class_id: session.class_id ?? null,
    cancelled_at: session.cancelled_at ?? null,
    booked: rows.filter((row) => row.status === 'booked').length,
    checked_in: rows.filter((row) => row.status === 'attended').length,
    no_shows: rows.filter((row) => row.status === 'no_show').length,
    late_cancels: rows.filter((row) => row.status === 'late_cancelled').length,
  };
}

function participantReportRows(bookingRows, peopleById) {
  const byParticipant = new Map();
  for (const row of bookingRows) {
    const id = row.participant_id;
    if (!id) continue;
    const current = byParticipant.get(id) || {
      participant_id: id,
      classes_attended: 0,
      credits_used: 0,
    };
    if (row.status === 'attended') current.classes_attended += 1;
    if (row.credit_state === 'consumed') current.credits_used += 1;
    byParticipant.set(id, current);
  }

  return [...byParticipant.values()]
    .map((row) => {
      const person = peopleById.get(row.participant_id);
      return {
        ...row,
        full_name: person?.full_name ?? null,
        email: person?.email ?? null,
      };
    })
    .sort((a, b) => {
      const name = String(a.full_name || '').localeCompare(String(b.full_name || ''));
      if (name !== 0) return name;
      return String(a.participant_id).localeCompare(String(b.participant_id));
    });
}

/**
 * Staff read-only attendance reports. Parent router already runs admin auth + RBAC.
 * @param {import('express').Router} router
 * @param {{ supabase?: import('@supabase/supabase-js').SupabaseClient | null }} ctx
 */
export function registerAdminSchedulingV2ReportRoutes(router, { supabase } = {}) {
  router.get('/reports/attendance', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const range = parseReportRange(req.query);
      if (!range.ok) return res.status(400).json({ ok: false, error: range.error });

      const sessions = await loadSessionsInRange(supabase, range.from, range.to);
      if (sessions.error) {
        return sendDatabaseError(res, sessions.error, { context: 'reports.attendance.sessions' });
      }
      const bookings = await loadBookingsForSessions(
        supabase,
        sessions.rows.map((row) => row.id),
      );
      if (bookings.error) {
        return sendDatabaseError(res, bookings.error, { context: 'reports.attendance.bookings' });
      }

      const bySession = new Map();
      for (const row of bookings.rows) {
        const list = bySession.get(row.session_id) || [];
        list.push(row);
        bySession.set(row.session_id, list);
      }

      return res.json({
        ok: true,
        from: range.from,
        to: range.to,
        rowCount: sessions.rows.length,
        rows: sessions.rows.map((session) => sessionReportRow(session, bySession.get(session.id) || [])),
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.get('/reports/participants', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const range = parseReportRange(req.query);
      if (!range.ok) return res.status(400).json({ ok: false, error: range.error });

      const sessions = await loadSessionsInRange(supabase, range.from, range.to);
      if (sessions.error) {
        return sendDatabaseError(res, sessions.error, { context: 'reports.participants.sessions' });
      }
      const bookings = await loadBookingsForSessions(
        supabase,
        sessions.rows.map((row) => row.id),
      );
      if (bookings.error) {
        return sendDatabaseError(res, bookings.error, { context: 'reports.participants.bookings' });
      }

      const participantIds = [
        ...new Set(bookings.rows.map((row) => row.participant_id).filter(Boolean)),
      ];
      const peopleById = new Map();
      if (participantIds.length) {
        const { data, error } = await supabase
          .from('participants')
          .select('id, full_name, email')
          .in('id', participantIds);
        if (error) return sendDatabaseError(res, error, { context: 'reports.participants.people' });
        for (const person of data ?? []) peopleById.set(person.id, person);
      }

      const rows = participantReportRows(bookings.rows, peopleById);
      return res.json({
        ok: true,
        from: range.from,
        to: range.to,
        rowCount: rows.length,
        rows,
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });
}
