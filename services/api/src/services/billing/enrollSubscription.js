import { parseIsoDate, parseIsoDateTime } from '../../lib/adminRequestValidation.js';
import { BillingService } from './BillingService.js';

export const ENROLLMENT_PAYMENT_METHODS = new Set([
  'cash',
  'card',
  'cashapp',
  'venmo',
  'paypal',
  'zelle',
  'other',
]);

/**
 * Shared enrollment path used by POST /api/admin/billing/subscriptions and
 * the operator subscription-backfill CLI. Calls RPC `create_subscription`.
 *
 * When `initial_payment` is present, calls `create_subscription_with_initial_payment`
 * so the first period is charged, paid, allocated, and receipted in one transaction.
 *
 * Pass `create_initial_charge: false` for enrollment-only backfill (no charges).
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {{
 *   participant_id: string,
 *   plan_definition_id: string,
 *   starts_at?: string | null,
 *   ends_at?: string | null,
 *   account_id?: string | null,
 *   create_initial_charge?: boolean | null,
 *   notes?: string | null,
 *   created_by?: string | null,
 *   next_charge_date?: string | null,
 *   billing_day?: number | null,
 *   initial_payment?: {
 *     amount_cents: number,
 *     method: string,
 *     paid_at?: string | null,
 *     reference?: string | null,
 *     notes?: string | null,
 *     issued_by?: string | null,
 *     issue_receipt?: boolean,
 *     idempotency_key?: string | null,
 *   } | null,
 * }} input
 */
export async function enrollSubscription(supabase, input) {
  const participantId = String(input.participant_id || '').trim();
  const planDefinitionId = String(input.plan_definition_id || '').trim();
  const startsAt = input.starts_at || null;
  const endsAt = input.ends_at || null;
  const accountId = input.account_id || null;
  const notes = input.notes || null;
  const createdBy =
    typeof input.created_by === 'string' && input.created_by.trim()
      ? input.created_by.trim()
      : 'admin_api';
  const nextChargeDate = input.next_charge_date || null;
  const billingDay = Number.isInteger(input.billing_day) ? input.billing_day : null;
  const initialPayment = input.initial_payment || null;

  const billingService = new BillingService(supabase);
  let shouldCreateInitialCharge;
  try {
    shouldCreateInitialCharge = initialPayment
      ? true
      : await billingService.resolveInitialChargePreference(
          planDefinitionId,
          input.create_initial_charge,
        );
  } catch (error) {
    return { error, stage: 'plan_lookup', data: null, create_initial_charge: null };
  }

  const usePrepaidRpc =
    Boolean(initialPayment) || Boolean(nextChargeDate) || billingDay != null;
  const rpcName = usePrepaidRpc ? 'create_subscription_with_initial_payment' : 'create_subscription';
  const rpcArgs = {
    p_participant_id: participantId,
    p_plan_definition_id: planDefinitionId,
    p_starts_at: startsAt,
    p_ends_at: endsAt,
    p_account_id: accountId,
    p_create_initial_charge: shouldCreateInitialCharge,
    p_notes: notes,
    p_created_by: createdBy,
  };

  if (usePrepaidRpc) {
    rpcArgs.p_next_charge_date = nextChargeDate;
    rpcArgs.p_billing_day = billingDay;
    if (initialPayment) {
      rpcArgs.p_amount_cents = initialPayment.amount_cents;
      rpcArgs.p_method = initialPayment.method;
      rpcArgs.p_paid_at = initialPayment.paid_at || null;
      rpcArgs.p_reference = initialPayment.reference || null;
      rpcArgs.p_payment_notes = initialPayment.notes || null;
      rpcArgs.p_issue_receipt = initialPayment.issue_receipt !== false;
      rpcArgs.p_issued_by = initialPayment.issued_by || createdBy;
      rpcArgs.p_idempotency_key = initialPayment.idempotency_key || null;
    }
  }

  const { data, error } = await supabase.rpc(rpcName, rpcArgs);

  if (error) return { error, stage: 'rpc', data: null, create_initial_charge: shouldCreateInitialCharge };
  return { data, error: null, stage: 'ok', create_initial_charge: shouldCreateInitialCharge };
}

/**
 * @param {unknown} value
 * @returns {{ omitted: true } | { error: string } | { ok: true, value: string | null }}
 */
function parseOptionalPaymentString(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { error: 'invalid_type' };
  const trimmed = value.trim();
  return { ok: true, value: trimmed ? trimmed : null };
}

/**
 * Optional `initial_payment` / `prepaid` object on enrollment.
 * Omitted or null leaves the existing create_subscription path unchanged.
 *
 * @param {Record<string, unknown> | null | undefined} body
 * @returns {{ omitted: true } | { error: string } | { ok: true, value: {
 *   amount_cents: number,
 *   method: string,
 *   paid_at: string | null,
 *   reference: string | null,
 *   notes: string | null,
 *   issued_by: string | null,
 *   issue_receipt: boolean,
 *   idempotency_key: string | null,
 * }}}
 */
export function parseEnrollmentInitialPayment(body) {
  const source = body && typeof body === 'object' ? body : {};
  const hasInitial = Object.prototype.hasOwnProperty.call(source, 'initial_payment');
  const hasPrepaid = Object.prototype.hasOwnProperty.call(source, 'prepaid');
  if (hasInitial && hasPrepaid) return { error: 'initial_payment_conflict' };
  if (!hasInitial && !hasPrepaid) return { omitted: true };

  const raw = hasInitial ? source.initial_payment : source.prepaid;
  if (raw === undefined || raw === null) return { omitted: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'invalid_initial_payment' };

  const amountCents = raw.amount_cents;
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) {
    return { error: 'invalid_amount_cents' };
  }

  const method = typeof raw.method === 'string' ? raw.method.trim() : '';
  if (!method || !ENROLLMENT_PAYMENT_METHODS.has(method)) {
    return { error: 'invalid_payment_method' };
  }

  let paidAt = null;
  if (raw.paid_at != null && raw.paid_at !== '') {
    if (typeof raw.paid_at !== 'string') return { error: 'invalid_paid_at' };
    const asDate = parseIsoDate(raw.paid_at);
    const asDateTime = parseIsoDateTime(raw.paid_at);
    if (!asDate && !asDateTime) return { error: 'invalid_paid_at' };
    paidAt = asDateTime || `${asDate}T00:00:00.000Z`;
  }

  const reference = parseOptionalPaymentString(raw.reference);
  if (reference.error) return { error: 'invalid_reference' };

  const notes = parseOptionalPaymentString(raw.notes);
  if (notes.error) return { error: 'invalid_notes' };

  const issuedBy = parseOptionalPaymentString(raw.issued_by);
  if (issuedBy.error) return { error: 'invalid_issued_by' };

  if (raw.issue_receipt != null && typeof raw.issue_receipt !== 'boolean') {
    return { error: 'invalid_issue_receipt' };
  }

  if (raw.idempotency_key != null && typeof raw.idempotency_key !== 'string') {
    return { error: 'invalid_idempotency_key' };
  }
  const idempotencyKey =
    typeof raw.idempotency_key === 'string' && raw.idempotency_key.trim()
      ? raw.idempotency_key.trim()
      : null;
  if (idempotencyKey && idempotencyKey.length > 200) {
    return { error: 'invalid_idempotency_key' };
  }

  return {
    ok: true,
    value: {
      amount_cents: amountCents,
      method,
      paid_at: paidAt,
      reference: reference.value,
      notes: notes.value,
      issued_by: issuedBy.value,
      issue_receipt: raw.issue_receipt !== false,
      idempotency_key: idempotencyKey,
    },
  };
}

/**
 * @param {unknown} value
 * @returns {{ omitted: true } | { error: 'invalid_next_charge_date' } | { ok: true, value: string }}
 */
export function parseEnrollmentNextChargeDate(value) {
  if (value === undefined || value === null || value === '') return { omitted: true };
  const parsed = parseIsoDate(value);
  if (!parsed) return { error: 'invalid_next_charge_date' };
  return { ok: true, value: parsed };
}

/**
 * Optional anniversary day of month. Omitted / null leaves calendar-month billing.
 *
 * @param {unknown} value
 * @returns {{ omitted: true } | { error: 'invalid_billing_day' } | { ok: true, value: number }}
 */
export function parseEnrollmentBillingDay(value) {
  if (value === undefined || value === null || value === '') return { omitted: true };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 31) {
    return { error: 'invalid_billing_day' };
  }
  return { ok: true, value };
}
