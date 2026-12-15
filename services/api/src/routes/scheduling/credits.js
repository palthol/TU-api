import { parseIsoDate, parseUuid } from '../../lib/adminRequestValidation.js';
import { sendDatabaseError } from '../../lib/exposeSupabaseError.js';
import { AUTH_METHOD } from '../../lib/staffAuth.js';
import { nyWallClockToUtc } from '../../lib/gymTime.js';

const MAX_REASON_LENGTH = 500;

function staffUserId(req) {
  if (req.staff?.authMethod !== AUTH_METHOD.STAFF_KEY) return null;
  return parseUuid(req.staff.id);
}

function publicBalance(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    participant_id: row.participant_id,
    week_start: row.week_start,
    kind: row.kind ?? 'weekday',
    mode: row.mode,
    weekly_limit: row.weekly_limit ?? null,
    adjustments: Number.parseInt(row.adjustments, 10) || 0,
    held: Number.parseInt(row.held, 10) || 0,
    consumed: Number.parseInt(row.consumed, 10) || 0,
    spent: Number.parseInt(row.spent, 10) || 0,
    remaining: row.remaining == null ? null : Number.parseInt(row.remaining, 10),
    entitlement_id: row.entitlement_id ?? null,
    applies_to: row.applies_to ?? null,
    access_override: row.access_override === true,
  };
}

function publicAdjustment(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    id: row.id,
    participant_id: row.participant_id,
    quantity: row.quantity,
    reason: row.reason,
    week_start: row.week_start,
    issued_at: row.issued_at,
    issued_by: parseUuid(row.issued_by),
  };
}

function parseQuantity(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value === 0) return null;
    return value;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (!Number.isSafeInteger(parsed) || parsed === 0) return null;
    return parsed;
  }
  return null;
}

function parseReason(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_REASON_LENGTH) return null;
  return trimmed;
}

function atFromWeekStart(weekStart) {
  return nyWallClockToUtc({ date: weekStart, time: '12:00:00' }).toISOString();
}

/**
 * Class-credit balance and staff adjustments.
 * Parent router is mounted under `/api/admin` (auth + scheduling RBAC).
 * @param {import('express').Router} router
 * @param {{ supabase?: import('@supabase/supabase-js').SupabaseClient | null }} ctx
 */
export function registerAdminSchedulingV2CreditRoutes(router, { supabase } = {}) {
  router.get('/participants/:participantId/credits', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const participantId = parseUuid(req.params.participantId);
      if (!participantId) return res.status(400).json({ ok: false, error: 'invalid_participant_id' });

      let sessionId = null;
      if (req.query?.session_id != null && req.query.session_id !== '') {
        sessionId = parseUuid(req.query.session_id);
        if (!sessionId) return res.status(400).json({ ok: false, error: 'invalid_session_id' });
      }

      let at = null;
      if (req.query?.week_start != null && req.query.week_start !== '') {
        const weekStart = parseIsoDate(req.query.week_start);
        if (!weekStart) return res.status(400).json({ ok: false, error: 'invalid_week_start' });
        at = atFromWeekStart(weekStart);
      }

      const { data, error } = await supabase.rpc('class_credit_balance', {
        p_participant_id: participantId,
        p_at: at,
        p_session_id: sessionId,
      });
      if (error) return sendDatabaseError(res, error, { context: 'class_credit_balance' });

      return res.json({ ok: true, credits: publicBalance(data) });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/participants/:participantId/credits/adjust', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const participantId = parseUuid(req.params.participantId);
      if (!participantId) return res.status(400).json({ ok: false, error: 'invalid_participant_id' });

      const quantity = parseQuantity(req.body?.quantity);
      if (quantity == null) return res.status(400).json({ ok: false, error: 'invalid_quantity' });
      const reason = parseReason(req.body?.reason);
      if (!reason) return res.status(400).json({ ok: false, error: 'invalid_reason' });

      let weekStart = null;
      if (req.body?.week_start != null && req.body.week_start !== '') {
        weekStart = parseIsoDate(req.body.week_start);
        if (!weekStart) return res.status(400).json({ ok: false, error: 'invalid_week_start' });
      }

      const { data, error } = await supabase.rpc('adjust_class_credits', {
        p_participant_id: participantId,
        p_quantity: quantity,
        p_reason: reason,
        p_staff_user_id: staffUserId(req),
        p_week_start: weekStart,
      });
      if (error) return sendDatabaseError(res, error, { context: 'adjust_class_credits' });

      return res.json({
        ok: true,
        adjustment: publicAdjustment(data?.adjustment),
        credits: publicBalance(data?.balance),
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });
}
