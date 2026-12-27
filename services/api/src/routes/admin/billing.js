/**
 * Admin billing routes (service-role Supabase RPCs).
 * Most routes assume requireAdmin middleware (x-admin-key).
 * generate-monthly-charges and autocharge-subscriptions are registered on the
 * admin-or-cron router so they match Discord notification auth
 * (x-admin-key or x-cron-secret).
 */

import { parseIsoDate, parsePagination, parseUuid } from '../../lib/adminRequestValidation.js';
import { mapDatabaseError, sendDatabaseError } from '../../lib/exposeSupabaseError.js';
import { registerBillingEnrollmentBoardRoutes } from './billing-enrollment-board.js';
import { isMissingColumnError, registerBillingLedgerRoutes } from './billing-ledger.js';
import { registerBillingObligationRoutes } from './billing-obligations.js';
import { registerBillingPlanRoutes } from './billing-plans.js';

import {
  isSubscriptionAutochargeEnabled,
  notifySubscriptionAutocharge,
  sumChargeCents,
} from '../../lib/subscriptionAutocharge.js';
import { BillingService } from '../../services/billing/BillingService.js';
import {
  enrollSubscription,
  parseEnrollmentBillingDay,
  parseEnrollmentInitialPayment,
  parseEnrollmentNextChargeDate,
} from '../../services/billing/enrollSubscription.js';

const PAYMENT_METHODS = new Set(['cash', 'card', 'cashapp', 'venmo', 'paypal', 'zelle', 'other']);
const RECORD_PAYMENT_CHARGE_ERRORS = new Set([
  'charge_not_found',
  'charge_account_mismatch',
  'charge_is_void',
  'allocation_exceeds_net_due',
]);

function isMissingRecordPaymentFunction(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (code === '42883' || code === 'PGRST202') return true;
  const message = String(error.message || '').toLowerCase();
  return message.includes('could not find the function') && message.includes('record_payment');
}

function parseRpcDetail(error) {
  const raw = error?.details ?? error?.detail ?? '';
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function recordPaymentErrorResponse(error) {
  const extra = parseRpcDetail(error);
  const mapped = mapDatabaseError(error, { context: 'record_payment', extra: {} });
  if (RECORD_PAYMENT_CHARGE_ERRORS.has(mapped.body.error) && extra.charge_id) {
    mapped.body.charge_id = extra.charge_id;
  }
  if (mapped.body.error === 'allocation_exceeds_net_due' && extra.allocatable_cents != null) {
    mapped.body.allocatable_cents = extra.allocatable_cents;
  }
  return mapped;
}

function recordPaymentResult(data) {
  const row = Array.isArray(data) ? data[0] : data;
  const result = row && typeof row === 'object' ? row : {};
  return {
    ok: true,
    payment_id: result.payment_id ?? null,
    receipt_id: result.receipt_id ?? null,
  };
}

/**
 * Body or query `dry_run`. Omitted → false (apply). Invalid → { ok:false }.
 * @param {unknown} bodyValue
 * @param {unknown} queryValue
 * @returns {{ ok: true, value: boolean } | { ok: false, error: 'invalid_dry_run' }}
 */
function parseDryRunFlag(bodyValue, queryValue) {
  const raw = bodyValue !== undefined && bodyValue !== null && bodyValue !== '' ? bodyValue : queryValue;
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: false };
  if (raw === true || raw === 'true' || raw === '1' || raw === 1) return { ok: true, value: true };
  if (raw === false || raw === 'false' || raw === '0' || raw === 0) return { ok: true, value: false };
  return { ok: false, error: 'invalid_dry_run' };
}

/**
 * Remaining allocatable cents on a charge (net due minus existing allocations).
 */
async function getChargeAllocatableCents(supabase, chargeId) {
  const { data: netRow } = await supabase.from('view_charge_net').select('net_due_cents').eq('charge_id', chargeId).maybeSingle();
  const { data: ch } = await supabase.from('charges').select('amount_cents').eq('id', chargeId).maybeSingle();
  const netDue = netRow?.net_due_cents ?? ch?.amount_cents ?? 0;
  const { data: allocs } = await supabase.from('payment_allocations').select('amount_cents').eq('charge_id', chargeId);
  const allocated = (allocs || []).reduce((s, r) => s + r.amount_cents, 0);
  return Math.max(0, netDue - allocated);
}

/**
 * @param {import('express').Router} router
 * @param {{ supabase: import('@supabase/supabase-js').SupabaseClient }} ctx
 */
export function registerAdminBillingRoutes(router, { supabase }) {
  registerBillingPlanRoutes(router, { supabase });
  registerBillingEnrollmentBoardRoutes(router, { supabase });
  registerBillingObligationRoutes(router, { supabase });
  registerBillingLedgerRoutes(router, { supabase });

  router.post('/billing/external-counterparty-accounts', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const { display_name, phone, email, notes, created_by } = req.body || {};
      if (!display_name || typeof display_name !== 'string' || !display_name.trim()) {
        return res.status(400).json({ ok: false, error: 'display_name_required' });
      }

      const cleanName = display_name.trim();
      const cleanPhone = typeof phone === 'string' && phone.trim() ? phone.trim() : null;
      const cleanEmail = typeof email === 'string' && email.trim() ? email.trim() : null;
      const cleanNotes = typeof notes === 'string' && notes.trim() ? notes.trim() : null;
      const createdBy = typeof created_by === 'string' && created_by.trim() ? created_by.trim() : 'admin_api';

      const { data, error } = await supabase
        .from('accounts')
        .insert({
          status: 'active',
          primary_contact_name: cleanName,
          primary_contact_phone: cleanPhone,
          primary_contact_email: cleanEmail,
          notes: [cleanNotes, `external_counterparty=true`, `created_by=${createdBy}`].filter(Boolean).join(' | '),
        })
        .select('id, status, primary_contact_name, primary_contact_phone, primary_contact_email, notes')
        .single();
      if (error || !data) {
        return sendDatabaseError(res, error, { context: 'accounts.external_counterparty.insert' });
      }

      return res.json({
        ok: true,
        account_id: data.id,
        account: data,
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.get('/billing/charge-discounts', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const chargeId = typeof req.query.charge_id === 'string' ? req.query.charge_id.trim() : '';
      const page = parsePagination(req.query);
      if (!page.ok) return res.status(400).json({ ok: false, error: page.error });
      const { limit } = page;
      if (!chargeId) {
        return res.status(400).json({ ok: false, error: 'charge_id_required' });
      }
      const { data, error } = await supabase
        .from('charge_discounts')
        .select('*')
        .eq('charge_id', chargeId)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) return sendDatabaseError(res, error, { context: 'charge_discounts.list' });
      return res.json({ ok: true, rows: data ?? [] });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/charge-discounts', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const { charge_id, discount_type, flat_amount_cents, percent_basis_points, label, reason, created_by } = req.body || {};
      if (!charge_id || typeof charge_id !== 'string') {
        return res.status(400).json({ ok: false, error: 'charge_id_required' });
      }
      if (!discount_type || (discount_type !== 'flat' && discount_type !== 'percent')) {
        return res.status(400).json({ ok: false, error: 'invalid_discount_type' });
      }
      if (!label || typeof label !== 'string' || !label.trim()) {
        return res.status(400).json({ ok: false, error: 'label_required' });
      }
      if (discount_type === 'flat' && (!Number.isFinite(flat_amount_cents) || flat_amount_cents <= 0)) {
        return res.status(400).json({ ok: false, error: 'invalid_flat_amount_cents' });
      }
      if (
        discount_type === 'percent' &&
        (!Number.isFinite(percent_basis_points) || percent_basis_points <= 0 || percent_basis_points > 10000)
      ) {
        return res.status(400).json({ ok: false, error: 'invalid_percent_basis_points' });
      }

      const insertRow = {
        charge_id: charge_id.trim(),
        discount_type,
        flat_amount_cents: discount_type === 'flat' ? flat_amount_cents : null,
        percent_basis_points: discount_type === 'percent' ? percent_basis_points : null,
        applied_amount_cents: 1,
        label: label.trim(),
        reason: reason && typeof reason === 'string' ? reason.trim() : null,
        created_by: created_by && typeof created_by === 'string' ? created_by.trim() : null,
      };

      const { data, error } = await supabase.from('charge_discounts').insert(insertRow).select('*').single();
      if (error) {
        return sendDatabaseError(res, error, { context: 'charge_discounts.insert' });
      }

      const { data: netRow } = await supabase
        .from('view_charge_net')
        .select('net_due_cents')
        .eq('charge_id', charge_id.trim())
        .maybeSingle();

      return res.json({
        ok: true,
        discount_id: data.id,
        applied_amount_cents: data.applied_amount_cents,
        net_due_cents: netRow?.net_due_cents ?? null,
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/charge-adjustments', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const { charge_id, amount_cents, reason, created_by } = req.body || {};
      if (!charge_id || typeof amount_cents !== 'number' || amount_cents <= 0) {
        return res.status(400).json({ ok: false, error: 'invalid_charge_id_or_amount' });
      }
      if (!reason || typeof reason !== 'string' || !reason.trim()) {
        return res.status(400).json({ ok: false, error: 'reason_required' });
      }
      const { data, error } = await supabase
        .from('charge_adjustments')
        .insert({
          charge_id,
          adjustment_type: 'write_off',
          amount_cents,
          reason: reason.trim(),
          created_by: created_by || null,
        })
        .select('id')
        .single();
      if (error) {
        return sendDatabaseError(res, error, { context: 'charge_adjustments.insert' });
      }
      return res.json({ ok: true, id: data.id });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/payment-refunds', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const { payment_id, amount_cents, reason, idempotency_key } = req.body || {};
      if (!payment_id || typeof amount_cents !== 'number' || amount_cents <= 0) {
        return res.status(400).json({ ok: false, error: 'invalid_payment_or_amount' });
      }
      if (!reason || typeof reason !== 'string' || !reason.trim()) {
        return res.status(400).json({ ok: false, error: 'reason_required' });
      }
      const { data, error } = await supabase.rpc('record_payment_refund', {
        p_payment_id: payment_id,
        p_amount_cents: amount_cents,
        p_reason: reason.trim(),
        p_created_by: req.body?.created_by || 'admin_api',
        p_idempotency_key: idempotency_key || null,
      });
      if (error) {
        return sendDatabaseError(res, error, { context: 'record_payment_refund' });
      }
      return res.json({ ok: true, refund_id: data });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/subscriptions', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const {
        participant_id,
        plan_definition_id,
        plan_id,
        starts_at,
        start_date,
        ends_at,
        account_id,
        create_initial_charge,
        notes,
        created_by,
        next_charge_date,
        billing_day,
      } = req.body || {};

      if (!participant_id || typeof participant_id !== 'string') {
        return res.status(400).json({ ok: false, error: 'participant_id_required' });
      }
      const planDefinitionId =
        typeof plan_definition_id === 'string' && plan_definition_id.trim()
          ? plan_definition_id.trim()
          : typeof plan_id === 'string' && plan_id.trim()
            ? plan_id.trim()
            : '';
      if (!planDefinitionId) {
        return res.status(400).json({ ok: false, error: 'plan_definition_id_required' });
      }
      const startsAt = starts_at ?? start_date ?? null;
      if (startsAt != null && typeof startsAt !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_starts_at' });
      }
      if (ends_at != null && typeof ends_at !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_ends_at' });
      }
      if (account_id != null && typeof account_id !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_account_id' });
      }
      if (create_initial_charge != null && typeof create_initial_charge !== 'boolean') {
        return res.status(400).json({ ok: false, error: 'invalid_create_initial_charge' });
      }
      if (notes != null && typeof notes !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_notes' });
      }

      const initialPayment = parseEnrollmentInitialPayment(req.body);
      if (initialPayment.error) {
        return res.status(400).json({ ok: false, error: initialPayment.error });
      }
      if (initialPayment.ok && create_initial_charge === false) {
        return res.status(400).json({ ok: false, error: 'initial_payment_requires_charge' });
      }

      const nextChargeDate = parseEnrollmentNextChargeDate(next_charge_date);
      if (nextChargeDate.error) {
        return res.status(400).json({ ok: false, error: nextChargeDate.error });
      }

      const billingDay = parseEnrollmentBillingDay(billing_day);
      if (billingDay.error) {
        return res.status(400).json({ ok: false, error: billingDay.error });
      }

      const enrolled = await enrollSubscription(supabase, {
        participant_id: participant_id.trim(),
        plan_definition_id: planDefinitionId,
        starts_at: startsAt || null,
        ends_at: ends_at || null,
        account_id: account_id || null,
        create_initial_charge,
        notes: notes || null,
        created_by: typeof created_by === 'string' && created_by.trim() ? created_by.trim() : 'admin_api',
        next_charge_date: nextChargeDate.ok ? nextChargeDate.value : null,
        billing_day: billingDay.ok ? billingDay.value : null,
        initial_payment: initialPayment.ok ? initialPayment.value : null,
      });
      if (enrolled.error) {
        const context =
          enrolled.stage === 'plan_lookup' ? 'create_subscription.plan_lookup' : 'create_subscription';
        return sendDatabaseError(res, enrolled.error, { context });
      }

      const result = enrolled.data && typeof enrolled.data === 'object' ? enrolled.data : {};
      const payload = {
        ok: true,
        subscription_id: result.subscription_id ?? null,
        account_id: result.account_id ?? null,
        participant_id: result.participant_id ?? participant_id,
        plan_definition_id: result.plan_definition_id ?? planDefinitionId,
        initial_charge_id: result.initial_charge_id ?? null,
        automatic_billing_starts_at: result.automatic_billing_starts_at ?? null,
        next_charge_date: result.next_charge_date ?? null,
        billing_day: result.billing_day ?? (billingDay.ok ? billingDay.value : null),
      };
      if (initialPayment.ok) {
        payload.payment_id = result.payment_id ?? null;
        payload.receipt_id = result.receipt_id ?? null;
      }
      return res.json(payload);
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.patch('/billing/subscriptions/:id', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const subscriptionId = parseUuid(req.params.id);
      if (!subscriptionId) {
        return res.status(400).json({ ok: false, error: 'invalid_subscription_id' });
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const patch = {};

      if (Object.prototype.hasOwnProperty.call(body, 'billing_day')) {
        if (body.billing_day === null) {
          patch.billing_day = null;
        } else {
          const billingDay = parseEnrollmentBillingDay(body.billing_day);
          if (billingDay.error || billingDay.omitted) {
            return res.status(400).json({ ok: false, error: 'invalid_billing_day' });
          }
          patch.billing_day = billingDay.value;
        }
      }

      if (Object.prototype.hasOwnProperty.call(body, 'next_charge_date')) {
        if (body.next_charge_date === null) {
          patch.next_charge_date = null;
          patch.automatic_billing_starts_at = null;
        } else {
          const nextChargeDate = parseEnrollmentNextChargeDate(body.next_charge_date);
          if (nextChargeDate.error || nextChargeDate.omitted) {
            return res.status(400).json({ ok: false, error: 'invalid_next_charge_date' });
          }
          patch.next_charge_date = nextChargeDate.value;
          patch.automatic_billing_starts_at = nextChargeDate.value;
        }
      }

      if (!Object.keys(patch).length) {
        return res.status(400).json({ ok: false, error: 'no_updates' });
      }

      patch.updated_at = new Date().toISOString();

      const { data, error } = await supabase
        .from('subscriptions')
        .update(patch)
        .eq('id', subscriptionId)
        .select(
          'id, account_id, participant_id, plan_definition_id, status, billing_day, next_charge_date, automatic_billing_starts_at',
        )
        .maybeSingle();
      if (error) {
        if (isMissingColumnError(error, 'billing_day')) {
          return res.status(503).json({ ok: false, error: 'subscription_schema_unavailable' });
        }
        return sendDatabaseError(res, error, { context: 'billing.subscriptions.patch' });
      }
      if (!data) {
        return res.status(404).json({ ok: false, error: 'subscription_not_found' });
      }

      return res.json({
        ok: true,
        subscription_id: data.id,
        account_id: data.account_id ?? null,
        participant_id: data.participant_id ?? null,
        plan_definition_id: data.plan_definition_id ?? null,
        status: data.status ?? null,
        billing_day: data.billing_day ?? null,
        next_charge_date: data.next_charge_date ?? null,
        automatic_billing_starts_at: data.automatic_billing_starts_at ?? null,
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/subscription-plan-change', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const {
        subscription_id,
        person_id,
        participant_id,
        plan_id,
        plan_definition_id,
        new_plan_definition_id,
        effective_date,
        notes,
        created_by,
      } = req.body || {};

      const hasSubscription = subscription_id != null && subscription_id !== '';
      const hasPerson = (person_id != null && person_id !== '') || (participant_id != null && participant_id !== '');
      if (!hasSubscription && !hasPerson) {
        return res.status(400).json({ ok: false, error: 'subscription_or_person_id_required' });
      }
      if (hasSubscription && hasPerson) {
        return res.status(400).json({ ok: false, error: 'subscription_xor_person_id' });
      }

      let subscriptionId = null;
      if (hasSubscription) {
        subscriptionId = parseUuid(subscription_id);
        if (!subscriptionId) {
          return res.status(400).json({ ok: false, error: 'invalid_subscription_id' });
        }
      }

      let participantId = null;
      if (hasPerson) {
        if (person_id != null && person_id !== '' && participant_id != null && participant_id !== '') {
          const personId = parseUuid(person_id);
          const participantAlias = parseUuid(participant_id);
          if (!personId || !participantAlias || personId !== participantAlias) {
            return res.status(400).json({ ok: false, error: 'invalid_person_id' });
          }
          participantId = personId;
        } else {
          const personRaw = person_id != null && person_id !== '' ? person_id : participant_id;
          participantId = parseUuid(personRaw);
          if (!participantId) {
            return res.status(400).json({ ok: false, error: 'invalid_person_id' });
          }
        }
      }

      const planRaw =
        (typeof plan_id === 'string' && plan_id.trim() && plan_id) ||
        (typeof plan_definition_id === 'string' && plan_definition_id.trim() && plan_definition_id) ||
        (typeof new_plan_definition_id === 'string' && new_plan_definition_id.trim() && new_plan_definition_id) ||
        '';
      if (!planRaw) {
        return res.status(400).json({ ok: false, error: 'plan_id_required' });
      }
      const planDefinitionId = parseUuid(planRaw);
      if (!planDefinitionId) {
        return res.status(400).json({ ok: false, error: 'invalid_plan_id' });
      }

      let effectiveDate = null;
      if (effective_date != null && effective_date !== '') {
        effectiveDate = parseIsoDate(effective_date);
        if (!effectiveDate) {
          return res.status(400).json({ ok: false, error: 'invalid_effective_date' });
        }
      }
      if (notes != null && typeof notes !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_notes' });
      }
      if (created_by != null && typeof created_by !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_created_by' });
      }

      const createdBy =
        typeof created_by === 'string' && created_by.trim()
          ? created_by.trim()
          : typeof req.staff?.actorLabel === 'string' && req.staff.actorLabel.trim()
            ? req.staff.actorLabel.trim()
            : 'admin_api';

      const billingService = new BillingService(supabase);
      let result;
      try {
        result = await billingService.changeSubscriptionPlanNoCharge({
          subscriptionId,
          participantId,
          planDefinitionId,
          effectiveDate,
          notes: typeof notes === 'string' ? notes : null,
          createdBy,
        });
      } catch (error) {
        return sendDatabaseError(res, error, { context: 'change_subscription_plan_no_charge' });
      }

      return res.json({
        ok: true,
        old_subscription_id: result.old_subscription_id ?? null,
        new_subscription_id: result.new_subscription_id ?? result.old_subscription_id ?? null,
        account_id: result.account_id ?? null,
        participant_id: result.participant_id ?? participantId,
        plan_definition_id: result.plan_definition_id ?? planDefinitionId,
        current_plan_definition_id: result.current_plan_definition_id ?? null,
        pending_plan_definition_id: result.pending_plan_definition_id ?? null,
        effective_date: result.effective_date ?? effectiveDate,
        takes_effect_on: result.takes_effect_on ?? result.next_charge_date ?? null,
        next_charge_date: result.next_charge_date ?? null,
        initial_charge_id: null,
        automatic_billing_starts_at: result.automatic_billing_starts_at ?? null,
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/generate-subscription-charges', async (req, res) => {
    const ranAt = new Date().toISOString();
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const parsed = parseDryRunFlag(req.body?.dry_run, req.query?.dry_run);
      if (!parsed.ok) return res.status(400).json({ ok: false, error: parsed.error });
      const dryRun = parsed.value;

      const billingService = new BillingService(supabase);
      let charges;
      try {
        charges = await billingService.generateSubscriptionCharges({ dryRun });
      } catch (error) {
        return sendDatabaseError(res, error, { context: 'billing.generate_subscription_charges' });
      }

      const chargeIds = charges.map((row) => row?.charge_id).filter(Boolean);
      console.info('billing.generate_subscription_charges.succeeded', {
        ran_at: ranAt,
        dry_run: dryRun,
        created: dryRun ? 0 : charges.length,
        would_create: dryRun ? charges.length : undefined,
      });
      return res.json({
        ok: true,
        ran_at: ranAt,
        dry_run: dryRun,
        created: dryRun ? 0 : charges.length,
        would_create: dryRun ? charges.length : 0,
        charge_ids: chargeIds,
        charges,
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/subscription-upgrade', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const { subscription_id, new_plan_definition_id, effective_date } = req.body || {};
      if (!subscription_id || !new_plan_definition_id) {
        return res.status(400).json({ ok: false, error: 'subscription_and_plan_required' });
      }
      const { data, error } = await supabase.rpc('upgrade_subscription_prorated', {
        p_subscription_id: subscription_id,
        p_new_plan_definition_id: new_plan_definition_id,
        p_effective_date: effective_date || null,
      });
      if (error) {
        return sendDatabaseError(res, error, { context: 'upgrade_subscription_prorated' });
      }
      return res.json({ ok: true, proration_charge_id: data });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/per-class/charge-from-attendance', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const { attendance_record_id, due_at, notes, created_by } = req.body || {};
      if (!attendance_record_id) {
        return res.status(400).json({ ok: false, error: 'attendance_record_id_required' });
      }
      if (due_at != null && typeof due_at !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_due_at' });
      }
      if (notes != null && typeof notes !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_notes' });
      }

      const { data, error } = await supabase.rpc('create_pay_per_class_charge', {
        p_attendance_id: attendance_record_id,
        p_due_at: due_at || null,
        p_notes: notes || null,
        p_created_by: created_by || 'admin_api',
      });
      if (error) {
        return sendDatabaseError(res, error, { context: 'create_pay_per_class_charge' });
      }

      return res.json({ ok: true, charge_id: data });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/per-class/upgrade-to-monthly', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const {
        participant_id,
        new_plan_definition_id,
        effective_date,
        create_initial_charge,
        notes,
        conversion_policy,
      } = req.body || {};
      if (!participant_id || !new_plan_definition_id) {
        return res.status(400).json({ ok: false, error: 'participant_and_plan_required' });
      }
      if (effective_date != null && typeof effective_date !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_effective_date' });
      }
      if (create_initial_charge != null && typeof create_initial_charge !== 'boolean') {
        return res.status(400).json({ ok: false, error: 'invalid_create_initial_charge' });
      }
      if (notes != null && typeof notes !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_notes' });
      }
      if (conversion_policy != null && typeof conversion_policy !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_conversion_policy' });
      }

      const { data, error } = await supabase.rpc('upgrade_per_class_to_monthly', {
        p_participant_id: participant_id,
        p_new_plan_definition_id: new_plan_definition_id,
        p_effective_date: effective_date || null,
        p_create_initial_charge: create_initial_charge ?? true,
        p_notes: notes || null,
        p_conversion_policy: conversion_policy || 'no_credit',
      });
      if (error) {
        return sendDatabaseError(res, error, { context: 'upgrade_per_class_to_monthly' });
      }

      const row = Array.isArray(data) ? data[0] : data;
      return res.json({
        ok: true,
        old_subscription_id: row?.old_subscription_id || null,
        new_subscription_id: row?.new_subscription_id || null,
        initial_charge_id: row?.initial_charge_id || null,
        automatic_billing_starts_at: row?.automatic_billing_starts_at || null,
      });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  /**
   * Record a succeeded payment + allocations + optional money_in receipt.
   * Prefers RPC `record_payment` (atomic + optional idempotency_key). Falls back to
   * sequential inserts only when that function is not in the linked schema yet.
   * Body: account_id, amount_cents, method, issued_by, allocations: [{ charge_id, amount_cents }],
   * paid_at?, reference?, notes?, issue_receipt? (default true), idempotency_key?
   */
  router.post('/billing/record-payment', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const {
        account_id,
        amount_cents,
        method,
        issued_by,
        allocations,
        paid_at,
        reference,
        notes,
        issue_receipt,
        idempotency_key,
      } = req.body || {};
      if (!account_id || typeof amount_cents !== 'number' || !Number.isInteger(amount_cents) || amount_cents <= 0) {
        return res.status(400).json({ ok: false, error: 'account_and_positive_amount_required' });
      }
      if (!method || typeof method !== 'string' || !PAYMENT_METHODS.has(method)) {
        return res.status(400).json({ ok: false, error: 'invalid_payment_method' });
      }
      if (!issued_by || typeof issued_by !== 'string' || !issued_by.trim()) {
        return res.status(400).json({ ok: false, error: 'issued_by_required' });
      }
      if (!Array.isArray(allocations) || allocations.length === 0) {
        return res.status(400).json({ ok: false, error: 'allocations_required' });
      }
      let sum = 0;
      const normalizedAllocations = [];
      for (const row of allocations) {
        if (!row?.charge_id || typeof row.amount_cents !== 'number' || !Number.isInteger(row.amount_cents) || row.amount_cents <= 0) {
          return res.status(400).json({ ok: false, error: 'invalid_allocation_row' });
        }
        sum += row.amount_cents;
        normalizedAllocations.push({ charge_id: row.charge_id, amount_cents: row.amount_cents });
      }
      if (sum !== amount_cents) {
        return res.status(400).json({ ok: false, error: 'allocation_sum_must_equal_payment_amount' });
      }
      if (idempotency_key != null && typeof idempotency_key !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_idempotency_key' });
      }
      const idempotencyKey =
        typeof idempotency_key === 'string' && idempotency_key.trim() ? idempotency_key.trim() : null;
      if (idempotencyKey && idempotencyKey.length > 200) {
        return res.status(400).json({ ok: false, error: 'invalid_idempotency_key' });
      }
      if (paid_at != null && typeof paid_at !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_paid_at' });
      }

      const { data: rpcData, error: rpcErr } = await supabase.rpc('record_payment', {
        p_account_id: account_id,
        p_amount_cents: amount_cents,
        p_method: method,
        p_issued_by: issued_by.trim(),
        p_allocations: normalizedAllocations,
        p_paid_at: paid_at || null,
        p_reference: typeof reference === 'string' ? reference : null,
        p_notes: typeof notes === 'string' ? notes : null,
        p_issue_receipt: issue_receipt !== false,
        p_idempotency_key: idempotencyKey,
      });
      if (!rpcErr) {
        return res.json(recordPaymentResult(rpcData));
      }
      if (!isMissingRecordPaymentFunction(rpcErr)) {
        const mapped = recordPaymentErrorResponse(rpcErr);
        return res.status(mapped.status).json(mapped.body);
      }

      // Migration 20260916174649 not applied: keep sequential writes so live record-payment
      // still works. This path is not atomic and ignores idempotency_key.
      for (const row of normalizedAllocations) {
        const { data: ch, error: chErr } = await supabase
          .from('charges')
          .select('id, account_id, status')
          .eq('id', row.charge_id)
          .maybeSingle();
        if (chErr || !ch) {
          return res.status(400).json({ ok: false, error: 'charge_not_found', charge_id: row.charge_id });
        }
        if (ch.account_id !== account_id) {
          return res.status(400).json({ ok: false, error: 'charge_account_mismatch', charge_id: row.charge_id });
        }
        if (ch.status === 'void') {
          return res.status(400).json({ ok: false, error: 'charge_is_void', charge_id: row.charge_id });
        }
        const headroom = await getChargeAllocatableCents(supabase, row.charge_id);
        if (row.amount_cents > headroom) {
          return res.status(400).json({
            ok: false,
            error: 'allocation_exceeds_net_due',
            charge_id: row.charge_id,
            allocatable_cents: headroom,
          });
        }
      }

      const { data: pay, error: payErr } = await supabase
        .from('payments')
        .insert({
          account_id,
          amount_cents,
          currency: 'USD',
          paid_at: paid_at || new Date().toISOString(),
          method,
          source: 'manual',
          status: 'succeeded',
          reference: reference || null,
          notes: notes || null,
        })
        .select('id')
        .single();
      if (payErr || !pay) {
        return sendDatabaseError(res, payErr, { context: 'payments.insert' });
      }

      const paymentId = pay.id;
      for (const row of normalizedAllocations) {
        const { error: aErr } = await supabase.from('payment_allocations').insert({
          payment_id: paymentId,
          charge_id: row.charge_id,
          amount_cents: row.amount_cents,
        });
        if (aErr) {
          return sendDatabaseError(res, aErr, { context: 'payment_allocations.insert' });
        }
      }

      const distinctChargeIds = [...new Set(normalizedAllocations.map((a) => a.charge_id))];
      for (const cid of distinctChargeIds) {
        const { data: allocRows } = await supabase.from('payment_allocations').select('amount_cents').eq('charge_id', cid);
        const totalAlloc = (allocRows || []).reduce((s, r) => s + r.amount_cents, 0);
        const { data: netRow } = await supabase.from('view_charge_net').select('net_due_cents').eq('charge_id', cid).maybeSingle();
        const { data: ch } = await supabase.from('charges').select('amount_cents').eq('id', cid).maybeSingle();
        const netDue = netRow?.net_due_cents ?? ch?.amount_cents ?? 0;
        if (totalAlloc >= netDue && netDue > 0) {
          await supabase.from('charges').update({ status: 'paid', updated_at: new Date().toISOString() }).eq('id', cid);
        }
      }

      let receiptId = null;
      if (issue_receipt !== false) {
        const { data: rec, error: rErr } = await supabase
          .from('receipts')
          .insert({
            receipt_kind: 'money_in',
            payment_id: paymentId,
            account_id,
            amount_cents,
            currency: 'USD',
            issued_by: issued_by.trim(),
            source: 'staff_triggered',
          })
          .select('id')
          .single();
        if (rErr) {
          return sendDatabaseError(res, rErr, {
            context: 'receipts.insert',
            extra: { payment_id: paymentId },
          });
        }
        receiptId = rec.id;
      }

      return res.json({ ok: true, payment_id: paymentId, receipt_id: receiptId });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/receipts/:receiptId/void', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const receiptId = String(req.params.receiptId || '').trim();
      const { void_reason } = req.body || {};
      if (!receiptId || !void_reason || typeof void_reason !== 'string' || !void_reason.trim()) {
        return res.status(400).json({ ok: false, error: 'receipt_id_and_void_reason_required' });
      }
      const { data: existing, error: findErr } = await supabase
        .from('receipts')
        .select('id, voided_at')
        .eq('id', receiptId)
        .maybeSingle();
      if (findErr || !existing) {
        return res.status(404).json({ ok: false, error: 'receipt_not_found' });
      }
      if (existing.voided_at) {
        return res.status(400).json({ ok: false, error: 'receipt_already_voided' });
      }
      const { error: uErr } = await supabase
        .from('receipts')
        .update({
          voided_at: new Date().toISOString(),
          void_reason: void_reason.trim(),
        })
        .eq('id', receiptId);
      if (uErr) {
        return sendDatabaseError(res, uErr, { context: 'receipts.void' });
      }
      return res.json({ ok: true, receipt_id: receiptId });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  /**
   * After a refund exists, issue money_out_refund receipt and void active money_in receipt for that payment.
   */
  router.post('/billing/receipts/issue-for-refund', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const { payment_refund_id, issued_by, notes } = req.body || {};
      if (!payment_refund_id || !issued_by || typeof issued_by !== 'string' || !issued_by.trim()) {
        return res.status(400).json({ ok: false, error: 'payment_refund_id_and_issued_by_required' });
      }
      const { data: ref, error: refErr } = await supabase
        .from('payment_refunds')
        .select('id, payment_id, amount_cents')
        .eq('id', payment_refund_id)
        .maybeSingle();
      if (refErr || !ref) {
        return res.status(404).json({ ok: false, error: 'payment_refund_not_found' });
      }
      const { data: existingOut } = await supabase
        .from('receipts')
        .select('id')
        .eq('payment_refund_id', payment_refund_id)
        .eq('receipt_kind', 'money_out_refund')
        .maybeSingle();
      if (existingOut) {
        return res.status(400).json({ ok: false, error: 'refund_receipt_already_exists', receipt_id: existingOut.id });
      }

      const { data: pay, error: payErr } = await supabase
        .from('payments')
        .select('id, account_id')
        .eq('id', ref.payment_id)
        .maybeSingle();
      if (payErr || !pay) {
        return res.status(400).json({ ok: false, error: 'payment_not_found' });
      }

      const { data: moneyIn } = await supabase
        .from('receipts')
        .select('id')
        .eq('payment_id', pay.id)
        .eq('receipt_kind', 'money_in')
        .is('voided_at', null)
        .maybeSingle();
      if (moneyIn) {
        await supabase
          .from('receipts')
          .update({
            voided_at: new Date().toISOString(),
            void_reason: 'Superseded by refund receipt',
          })
          .eq('id', moneyIn.id);
      }

      const { data: outRec, error: insErr } = await supabase
        .from('receipts')
        .insert({
          receipt_kind: 'money_out_refund',
          payment_id: pay.id,
          payment_refund_id: ref.id,
          account_id: pay.account_id,
          amount_cents: ref.amount_cents,
          currency: 'USD',
          issued_by: issued_by.trim(),
          notes: notes && typeof notes === 'string' ? notes.trim() : null,
          source: 'staff_triggered',
        })
        .select('id')
        .single();
      if (insErr) {
        return sendDatabaseError(res, insErr, { context: 'receipts.issue_for_refund' });
      }
      return res.json({ ok: true, receipt_id: outRec.id, voided_money_in_receipt_id: moneyIn?.id || null });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.get('/billing/marketing-leads', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const page = parsePagination(req.query, { defaultLimit: 100, maxLimit: 500 });
      if (!page.ok) return res.status(400).json({ ok: false, error: page.error });
      const { limit } = page;
      const { data, error } = await supabase
        .from('marketing_leads')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) return sendDatabaseError(res, error, { context: 'marketing_leads.list' });
      return res.json({ ok: true, rows: data ?? [] });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.get('/billing/operating-expenses', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const page = parsePagination(req.query, { defaultLimit: 100, maxLimit: 500 });
      if (!page.ok) return res.status(400).json({ ok: false, error: page.error });
      const { limit } = page;
      const { data, error } = await supabase
        .from('operating_expenses')
        .select('*')
        .order('expense_date', { ascending: false })
        .limit(limit);
      if (error) return sendDatabaseError(res, error, { context: 'operating_expenses.list' });
      return res.json({ ok: true, rows: data ?? [] });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/operating-expenses', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const { category, amount_cents, expense_date, vendor_name, notes, created_by } = req.body || {};
      const cats = new Set(['rent', 'utilities', 'other']);
      if (!category || !cats.has(category)) {
        return res.status(400).json({ ok: false, error: 'invalid_category' });
      }
      if (typeof amount_cents !== 'number' || amount_cents <= 0) {
        return res.status(400).json({ ok: false, error: 'invalid_amount_cents' });
      }
      if (!expense_date || typeof expense_date !== 'string') {
        return res.status(400).json({ ok: false, error: 'expense_date_required' });
      }
      const { data, error } = await supabase
        .from('operating_expenses')
        .insert({
          category,
          amount_cents,
          expense_date,
          vendor_name: vendor_name || null,
          notes: notes || null,
          created_by: created_by || null,
        })
        .select('id')
        .single();
      if (error) return sendDatabaseError(res, error, { context: 'operating_expenses.insert' });
      return res.json({ ok: true, id: data.id });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  /**
   * Personal operator log (no account/charge required): cash received or lightweight invoice rows.
   */
  router.post('/billing/personal-finance-entries', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const {
        entry_kind,
        member_display_name,
        amount_cents,
        method,
        issued_by,
        notes,
        due_at,
        invoice_status,
        account_id,
        charge_id,
      } = req.body || {};

      if (entry_kind !== 'cash_received' && entry_kind !== 'invoice') {
        return res.status(400).json({ ok: false, error: 'invalid_entry_kind' });
      }
      if (!member_display_name || typeof member_display_name !== 'string' || !member_display_name.trim()) {
        return res.status(400).json({ ok: false, error: 'member_display_name_required' });
      }
      if (typeof amount_cents !== 'number' || amount_cents <= 0) {
        return res.status(400).json({ ok: false, error: 'invalid_amount_cents' });
      }
      if (!issued_by || typeof issued_by !== 'string' || !issued_by.trim()) {
        return res.status(400).json({ ok: false, error: 'issued_by_required' });
      }

      let row = {
        entry_kind,
        member_display_name: member_display_name.trim(),
        amount_cents,
        issued_by: issued_by.trim(),
        notes: notes && typeof notes === 'string' ? notes.trim() : null,
        account_id: account_id || null,
        charge_id: charge_id || null,
      };

      if (entry_kind === 'cash_received') {
        if (!method || typeof method !== 'string' || !PAYMENT_METHODS.has(method)) {
          return res.status(400).json({ ok: false, error: 'invalid_payment_method' });
        }
        row = { ...row, method, due_at: null, invoice_status: null };
      } else {
        let due = due_at;
        if (!due || typeof due !== 'string') {
          const t = new Date();
          t.setUTCDate(t.getUTCDate() + 1);
          due = t.toISOString().slice(0, 10);
        }
        const invStatus =
          invoice_status && typeof invoice_status === 'string' ? invoice_status.trim() : 'draft';
        if (!['draft', 'sent', 'paid', 'void'].includes(invStatus)) {
          return res.status(400).json({ ok: false, error: 'invalid_invoice_status' });
        }
        row = {
          ...row,
          method: method && typeof method === 'string' && PAYMENT_METHODS.has(method) ? method : null,
          due_at: due,
          invoice_status: invStatus,
        };
      }

      const { data, error } = await supabase.from('personal_finance_entries').insert(row).select('id').single();
      if (error) return sendDatabaseError(res, error, { context: 'personal_finance_entries.insert' });
      return res.json({ ok: true, id: data.id });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.get('/billing/personal-finance-entries', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const page = parsePagination(req.query, { defaultLimit: 100, maxLimit: 500 });
      if (!page.ok) return res.status(400).json({ ok: false, error: page.error });
      const { limit } = page;
      const kind = typeof req.query.entry_kind === 'string' ? req.query.entry_kind.trim() : '';
      let q = supabase.from('personal_finance_entries').select('*').order('created_at', { ascending: false }).limit(limit);
      if (kind === 'cash_received' || kind === 'invoice') {
        q = q.eq('entry_kind', kind);
      }
      const { data, error } = await q;
      if (error) return sendDatabaseError(res, error, { context: 'personal_finance_entries.list' });
      return res.json({ ok: true, rows: data ?? [] });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/billing/personal-finance-entries/:entryId/invoice-status', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const entryId = String(req.params.entryId || '').trim();
      const { status } = req.body || {};
      if (!entryId) return res.status(400).json({ ok: false, error: 'entry_id_required' });
      if (!status || typeof status !== 'string' || !['draft', 'sent', 'paid', 'void'].includes(status.trim())) {
        return res.status(400).json({ ok: false, error: 'invalid_status' });
      }
      const { data: row, error: findErr } = await supabase
        .from('personal_finance_entries')
        .select('id, entry_kind')
        .eq('id', entryId)
        .maybeSingle();
      if (findErr || !row) return res.status(404).json({ ok: false, error: 'entry_not_found' });
      if (row.entry_kind !== 'invoice') {
        return res.status(400).json({ ok: false, error: 'only_invoice_entries_support_status' });
      }
      const { error: uErr } = await supabase
        .from('personal_finance_entries')
        .update({ invoice_status: status.trim() })
        .eq('id', entryId);
      if (uErr) return sendDatabaseError(res, uErr, { context: 'personal_finance_entries.invoice_status' });
      return res.json({ ok: true, id: entryId, invoice_status: status.trim() });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });
}

/**
 * Cron-capable billing routes. Mount behind requireAdminOrCron (same as Discord
 * notification routes). Do not register these on the requireAdmin-only router
 * or x-cron-secret will be rejected.
 *
 * Duplicate charges for the same subscription period are prevented inside
 * generate_monthly_charges() / generate_subscription_charges() and by unique
 * period indexes. These handlers do not insert charges themselves.
 *
 * @param {import('express').Router} router
 * @param {{ supabase: import('@supabase/supabase-js').SupabaseClient | null }} ctx
 */
export function registerAdminBillingCronRoutes(router, { supabase }) {
  const billingService = supabase ? new BillingService(supabase) : null;

  router.post('/billing/autocharge-subscriptions', async (req, res) => {
    const ranAt = new Date().toISOString();
    const disabledBody = {
      ok: true,
      disabled: true,
      ran_at: ranAt,
      dry_run: false,
      created: 0,
      would_create: 0,
      charge_ids: [],
      charges: [],
      total_cents: 0,
    };
    try {
      if (!isSubscriptionAutochargeEnabled()) {
        console.info('billing.autocharge_subscriptions.disabled', { ran_at: ranAt });
        return res.json(disabledBody);
      }
      if (!billingService) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const parsed = parseDryRunFlag(req.body?.dry_run, req.query?.dry_run);
      if (!parsed.ok) return res.status(400).json({ ok: false, error: parsed.error });
      const dryRun = parsed.value;
      const charges = await billingService.generateSubscriptionCharges({ dryRun });
      const chargeIds = charges.map((row) => row?.charge_id).filter(Boolean);
      const totalCents = sumChargeCents(charges);
      if (!dryRun) {
        await notifySubscriptionAutocharge({ dryRun: false, charges });
      }
      console.info('billing.autocharge_subscriptions.succeeded', {
        ran_at: ranAt,
        dry_run: dryRun,
        created: dryRun ? 0 : charges.length,
        would_create: dryRun ? charges.length : 0,
        total_cents: totalCents,
      });
      return res.json({
        ok: true,
        disabled: false,
        ran_at: ranAt,
        dry_run: dryRun,
        created: dryRun ? 0 : charges.length,
        would_create: dryRun ? charges.length : 0,
        charge_ids: chargeIds,
        charges,
        total_cents: totalCents,
      });
    } catch (e) {
      return sendDatabaseError(res, e, { context: 'billing.autocharge_subscriptions' });
    }
  });

  router.post('/billing/generate-monthly-charges', async (_req, res) => {
    const ranAt = new Date().toISOString();
    try {
      if (!billingService) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const charges = await billingService.generateDueCharges();
      const chargeIds = charges.map((row) => row?.charge_id).filter(Boolean);
      console.info('billing.generate_due_charges.succeeded', {
        ran_at: ranAt,
        created: charges.length,
        charge_ids: chargeIds,
      });
      return res.json({
        ok: true,
        ran_at: ranAt,
        created: charges.length,
        charge_ids: chargeIds,
        charges,
      });
    } catch (e) {
      return sendDatabaseError(res, e, { context: 'billing.generate_due_charges' });
    }
  });
}
