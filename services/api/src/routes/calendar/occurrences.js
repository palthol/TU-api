import { expandClassOccurrences } from '../../lib/classOccurrences.js';
import { sendDatabaseError } from '../../lib/exposeSupabaseError.js';
import { attachOccurrenceSeats } from '../../lib/occurrenceSeats.js';
import { attachPublicSessionContent, readPublicSessionContentRows } from '../../lib/sessionContent.js';
import { CLASS_COLUMNS } from '../scheduling/classes.js';

/**
 * Public calendar of upcoming class occurrences (no booking).
 * @param {import('express').Router} router
 * @param {{ supabase: import('@supabase/supabase-js').SupabaseClient | null }} ctx
 */
export function registerCalendarOccurrenceRoutes(router, { supabase } = {}) {
  router.get('/occurrences', async (_req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });

      const { data, error } = await supabase
        .from('classes')
        .select(CLASS_COLUMNS)
        .eq('is_active', true)
        .order('day_of_week', { ascending: true })
        .order('start_time', { ascending: true });
      if (error) return sendDatabaseError(res, error, { context: 'calendar.occurrences.list' });

      const { data: contentRows, error: contentError } = await supabase
        .from('session_content')
        .select('notes, video_url, visibility, sessions!inner(starts_at, session_label, cancelled_at)')
        .eq('visibility', 'public');
      if (contentError) {
        return sendDatabaseError(res, contentError, { context: 'calendar.occurrences.content' });
      }

      const classIds = [...new Set((data ?? []).map((row) => row.id).filter(Boolean))];
      let sessionRows = [];
      if (classIds.length) {
        const { data: sessions, error: sessionError } = await supabase
          .from('sessions')
          .select('id, class_id, starts_at, capacity, cancelled_at')
          .in('class_id', classIds)
          .is('cancelled_at', null);
        if (sessionError) {
          return sendDatabaseError(res, sessionError, { context: 'calendar.occurrences.sessions' });
        }
        sessionRows = sessions ?? [];
      }

      const sessionIds = sessionRows.map((row) => row.id).filter(Boolean);
      const bookingsBySession = new Map();
      if (sessionIds.length) {
        const { data: bookingRows, error: bookingError } = await supabase
          .from('bookings')
          .select('session_id, status')
          .in('session_id', sessionIds);
        if (bookingError) {
          return sendDatabaseError(res, bookingError, { context: 'calendar.occurrences.bookings' });
        }
        for (const row of bookingRows ?? []) {
          const list = bookingsBySession.get(row.session_id) || [];
          list.push(row);
          bookingsBySession.set(row.session_id, list);
        }
      }

      const expanded = expandClassOccurrences(data ?? [], { now: new Date() });
      const withContent = attachPublicSessionContent(
        expanded.occurrences,
        readPublicSessionContentRows(contentRows),
      );
      return res.json({
        ok: true,
        timezone: expanded.timezone,
        window: {
          start_date: expanded.startDate,
          end_date: expanded.endDate,
          days: expanded.days,
        },
        occurrences: attachOccurrenceSeats(withContent, sessionRows, bookingsBySession),
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });
}
