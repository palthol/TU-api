import { parsePagination, parseIsoDate, parseUuid } from '../../lib/adminRequestValidation.js';
import { sendDatabaseError } from '../../lib/exposeSupabaseError.js';
import { addDaysToIsoDate, nyCalendarDate } from '../../lib/gymTime.js';
import { OCCUPYING_STATUSES } from '../../lib/bookingStatuses.js';
import { effectiveCapacity } from './bookings.js';

export const SESSION_LIST_COLUMNS =
  'id, starts_at, ends_at, session_label, schedule_template_id, class_id, capacity, notes, cancelled_at, created_at, updated_at';

export const SESSION_LIST_WINDOW_DAYS = 14;

function notImplemented(_req, res) {
  return res.status(501).json({ ok: false, error: 'not_implemented' });
}

function seatCounts(session, classRow, bookingRows) {
  const rows = Array.isArray(bookingRows) ? bookingRows : [];
  const capacity = effectiveCapacity(session, classRow);
  const occupiedCount = rows.filter((row) => OCCUPYING_STATUSES.has(row.status)).length;
  const bookedCount = rows.filter((row) => row.status === 'booked').length;
  const waitlistCount = rows.filter((row) => row.status === 'waitlisted').length;
  const openCount = capacity == null ? null : Math.max(0, capacity - occupiedCount);
  return {
    capacity,
    booked_count: bookedCount,
    occupied_count: occupiedCount,
    open_count: openCount,
    waitlist_count: waitlistCount,
  };
}

function publicSession(session, classRow, bookingRows) {
  if (!session) return null;
  return {
    id: session.id,
    starts_at: session.starts_at,
    ends_at: session.ends_at,
    session_label: session.session_label,
    schedule_template_id: session.schedule_template_id ?? null,
    class_id: session.class_id ?? null,
    notes: session.notes ?? null,
    cancelled_at: session.cancelled_at ?? null,
    created_at: session.created_at,
    updated_at: session.updated_at,
    ...seatCounts(session, classRow, bookingRows),
  };
}

async function loadClassMap(supabase, classIds) {
  const ids = [...new Set((classIds || []).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  const { data, error } = await supabase.from('classes').select('id, capacity').in('id', ids);
  if (error) return { error };
  for (const row of data ?? []) map.set(row.id, row);
  return { map };
}

async function loadBookingsBySession(supabase, sessionIds) {
  const ids = [...new Set((sessionIds || []).filter(Boolean))];
  const bySession = new Map();
  if (!ids.length) return { bySession };
  const { data, error } = await supabase
    .from('bookings')
    .select('session_id, status')
    .in('session_id', ids);
  if (error) return { error };
  for (const row of data ?? []) {
    const list = bySession.get(row.session_id) || [];
    list.push(row);
    bySession.set(row.session_id, list);
  }
  return { bySession };
}

/**
 * Admin scheduling-v2 session list, detail, and cancel.
 * Create/patch stay on v1 `/api/admin/scheduling/sessions`. Parent router
 * already runs admin auth + RBAC.
 * @param {import('express').Router} router
 * @param {{ supabase?: import('@supabase/supabase-js').SupabaseClient | null }} ctx
 */
export function registerAdminSchedulingV2SessionRoutes(router, { supabase } = {}) {
  router.get('/sessions', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });

      const page = parsePagination(req.query);
      if (!page.ok) return res.status(400).json({ ok: false, error: page.error });
      const { limit, offset } = page;
      const includeCancelled = req.query.include_cancelled === 'true';

      const hasStart = req.query.start != null && req.query.start !== '';
      const hasEnd = req.query.end != null && req.query.end !== '';
      if (hasStart !== hasEnd) {
        return res.status(400).json({ ok: false, error: hasStart ? 'invalid_end' : 'invalid_start' });
      }

      let startDate;
      let endDate;
      if (hasStart) {
        startDate = parseIsoDate(req.query.start);
        endDate = parseIsoDate(req.query.end);
        if (!startDate) return res.status(400).json({ ok: false, error: 'invalid_start' });
        if (!endDate) return res.status(400).json({ ok: false, error: 'invalid_end' });
        if (endDate < startDate) {
          return res.status(400).json({ ok: false, error: 'end_must_be_on_or_after_start' });
        }
      } else {
        startDate = nyCalendarDate();
        endDate = addDaysToIsoDate(startDate, SESSION_LIST_WINDOW_DAYS - 1);
      }

      let q = supabase
        .from('sessions')
        .select(SESSION_LIST_COLUMNS)
        .gte('starts_at', `${startDate}T00:00:00.000Z`)
        .lte('starts_at', `${endDate}T23:59:59.999Z`)
        .order('starts_at', { ascending: true })
        .range(offset, offset + limit - 1);

      if (!includeCancelled) {
        q = q.is('cancelled_at', null);
      }

      const { data, error } = await q;
      if (error) return sendDatabaseError(res, error, { context: 'scheduling_v2.sessions.list' });

      const rows = data ?? [];
      const classes = await loadClassMap(
        supabase,
        rows.map((row) => row.class_id),
      );
      if (classes.error) {
        return sendDatabaseError(res, classes.error, { context: 'scheduling_v2.sessions.classes' });
      }
      const bookings = await loadBookingsBySession(
        supabase,
        rows.map((row) => row.id),
      );
      if (bookings.error) {
        return sendDatabaseError(res, bookings.error, { context: 'scheduling_v2.sessions.bookings' });
      }

      return res.json({
        ok: true,
        start: startDate,
        end: endDate,
        limit,
        offset,
        rowCount: rows.length,
        rows: rows.map((row) =>
          publicSession(row, classes.map.get(row.class_id) ?? null, bookings.bySession.get(row.id) || []),
        ),
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/sessions', notImplemented);
  router.patch('/sessions/:sessionId', notImplemented);

  router.get('/sessions/:sessionId', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const sessionId = parseUuid(req.params.sessionId);
      if (!sessionId) return res.status(400).json({ ok: false, error: 'invalid_session_id' });

      const { data: session, error: sessionErr } = await supabase
        .from('sessions')
        .select(SESSION_LIST_COLUMNS)
        .eq('id', sessionId)
        .maybeSingle();
      if (sessionErr) return sendDatabaseError(res, sessionErr, { context: 'scheduling_v2.sessions.get' });
      if (!session) return res.status(404).json({ ok: false, error: 'session_not_found' });

      const classes = await loadClassMap(supabase, [session.class_id]);
      if (classes.error) {
        return sendDatabaseError(res, classes.error, { context: 'scheduling_v2.sessions.class' });
      }
      const bookings = await loadBookingsBySession(supabase, [session.id]);
      if (bookings.error) {
        return sendDatabaseError(res, bookings.error, { context: 'scheduling_v2.sessions.bookings' });
      }

      return res.json({
        ok: true,
        session: publicSession(
          session,
          classes.map.get(session.class_id) ?? null,
          bookings.bySession.get(session.id) || [],
        ),
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/sessions/:sessionId/cancel', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const sessionId = parseUuid(req.params.sessionId);
      if (!sessionId) return res.status(400).json({ ok: false, error: 'invalid_session_id' });

      const { data, error } = await supabase.rpc('cancel_session', { p_session_id: sessionId });
      if (error) return sendDatabaseError(res, error, { context: 'cancel_session' });

      const sessionRow = data?.session;
      if (!sessionRow) return res.status(404).json({ ok: false, error: 'session_not_found' });

      const classes = await loadClassMap(supabase, [sessionRow.class_id]);
      if (classes.error) {
        return sendDatabaseError(res, classes.error, { context: 'scheduling_v2.sessions.cancel_class' });
      }
      const bookings = await loadBookingsBySession(supabase, [sessionRow.id]);
      if (bookings.error) {
        return sendDatabaseError(res, bookings.error, { context: 'scheduling_v2.sessions.cancel_bookings' });
      }

      return res.json({
        ok: true,
        already_cancelled: data?.already_cancelled === true,
        session: publicSession(
          sessionRow,
          classes.map.get(sessionRow.class_id) ?? null,
          bookings.bySession.get(sessionRow.id) || [],
        ),
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });
}
