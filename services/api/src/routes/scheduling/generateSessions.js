import { parseIsoDate, parseUuid } from '../../lib/adminRequestValidation.js';
import { sendDatabaseError } from '../../lib/exposeSupabaseError.js';
import { addDaysToIsoDate, nyCalendarDate } from '../../lib/gymTime.js';

export const GENERATE_FROM_CLASSES_WINDOW_DAYS = 28;
const MAX_GENERATE_SPAN_DAYS = GENERATE_FROM_CLASSES_WINDOW_DAYS - 1;

function isoDateSpanDays(startDate, endDate) {
  const start = Date.parse(`${startDate}T00:00:00.000Z`);
  const end = Date.parse(`${endDate}T00:00:00.000Z`);
  return Math.round((end - start) / 86400000);
}

/**
 * Staff-only materialize of weekly classes into sessions.
 * Parent router is mounted under `/api/admin` and already runs admin auth + RBAC.
 * @param {import('express').Router} router
 * @param {{ supabase?: import('@supabase/supabase-js').SupabaseClient | null }} ctx
 */
export function registerAdminSchedulingV2GenerateSessionRoutes(router, { supabase } = {}) {
  router.post('/generate-sessions', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });

      const body = req.body || {};
      const hasStart = body.start != null && body.start !== '';
      const hasEnd = body.end != null && body.end !== '';
      if (hasStart !== hasEnd) {
        return res.status(400).json({ ok: false, error: hasStart ? 'invalid_end' : 'invalid_start' });
      }

      let startDate;
      let endDate;
      if (hasStart) {
        startDate = parseIsoDate(body.start);
        endDate = parseIsoDate(body.end);
        if (!startDate) return res.status(400).json({ ok: false, error: 'invalid_start' });
        if (!endDate) return res.status(400).json({ ok: false, error: 'invalid_end' });
      } else {
        startDate = nyCalendarDate();
        endDate = addDaysToIsoDate(startDate, GENERATE_FROM_CLASSES_WINDOW_DAYS - 1);
      }

      if (endDate < startDate) {
        return res.status(400).json({ ok: false, error: 'end_must_be_on_or_after_start' });
      }
      if (isoDateSpanDays(startDate, endDate) > MAX_GENERATE_SPAN_DAYS) {
        return res.status(400).json({ ok: false, error: 'range_too_long' });
      }

      let classId = null;
      if (body.class_id != null && body.class_id !== '') {
        classId = parseUuid(body.class_id);
        if (!classId) return res.status(400).json({ ok: false, error: 'invalid_class_id' });
      }

      const { data, error } = await supabase.rpc('generate_sessions_from_classes', {
        p_start_date: startDate,
        p_end_date: endDate,
        p_class_id: classId,
      });

      if (error) {
        return sendDatabaseError(res, error, { context: 'generate_sessions_from_classes' });
      }

      const created = Array.isArray(data?.created) ? data.created : [];
      return res.json({
        ok: true,
        start: startDate,
        end: endDate,
        created_count: Number.isInteger(data?.created_count) ? data.created_count : created.length,
        skipped_count: Number.isInteger(data?.skipped_count) ? data.skipped_count : 0,
        created,
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });
}
