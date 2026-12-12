/**
 * Cash App-style admin billing ledger.
 * Mounted under /api/admin/billing (parent router already runs requireAdmin).
 * Mutations: owner, finance, front_desk (staffAuth path prefixes).
 *
 * charges.source='manual' is set when that column exists. A parallel migration
 * adds it; inserts retry without the column so this file does not depend on
 * merge order.
 */

import {
  escapeIlikeLiteral,
  INVOICE_STATUSES,
  parseIsoDate,
  parseIsoDateTime,
  parsePagination,
  parseSearchQuery,
  parseUuid,
  quotePostgrestFilterValue,
} from '../../lib/adminRequestValidation.js';
import { mapDatabaseError, sendDatabaseError } from '../../lib/exposeSupabaseError.js';
import { nyCalendarDate } from '../../lib/gymTime.js';

export const LEDGER_PAYMENT_METHODS = new Set(['cash', 'card', 'other']);
const DESCRIPTION_MAX = 500;
const VOID_REASON_MAX = 500;

function parseOptionalSentAt(value) {
  if (value == null || value === '') return { value: null };
  if (typeof value !== 'string') return { error: 'invalid_sent_at' };
  const asDate = parseIsoDate(value);
  const asDateTime = parseIsoDateTime(value);
  if (!asDate && !asDateTime) return { error: 'invalid_sent_at' };
  return { value: asDateTime || `${asDate}T00:00:00.000Z` };
}

async function invoiceLinesForIds(supabase, invoiceIds) {
  const ids = (invoiceIds || []).filter(Boolean);
  if (!ids.length) return { lines: [] };
  const { data, error } = await supabase
    .from('invoice_charges')
    .select('invoice_id, charge_id')
    .in('invoice_id', ids);
  if (error) {
    if (isMissingRelation(error, 'invoice_charges')) return { lines: [] };
    return { error };
  }
  return { lines: data || [] };
}

function handler(supabase, run) {
  return async (req, res) => {
    if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
    try {
      return await run(req, res);
    } catch (error) {
      console.error(error);
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  };
}

function actorLabel(req, fallback = 'admin_api') {
  const fromStaff = typeof req.staff?.actorLabel === 'string' ? req.staff.actorLabel.trim() : '';
  if (fromStaff) return fromStaff;
  return fallback;
}

function buildPeopleSearchOrFilter(q) {
  const like = `%${escapeIlikeLiteral(q)}%`;
  const quoted = quotePostgrestFilterValue(like);
  return ['full_name', 'email', 'cell_phone']
    .map((column) => `${column}.ilike.${quoted}`)
    .join(',');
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

function isMissingColumnError(error, column) {
  if (!error) return false;
  const needle = String(column || '').toLowerCase();
  if (!needle) return false;
  const code = String(error.code || '');
  const blob = `${error.message || ''} ${error.details || ''} ${error.hint || ''}`.toLowerCase();
  if (!blob.includes(needle)) return false;
  if (code === '42703' || code === 'PGRST204') return true;
  return blob.includes('schema cache') || blob.includes('does not exist') || blob.includes('could not find');
}

function isMissingRpc(error, name) {
  if (!error) return false;
  const code = String(error.code || '');
  if (code === '42883' || code === 'PGRST202') return true;
  const message = String(error.message || '').toLowerCase();
  return message.includes('could not find the function') && message.includes(String(name).toLowerCase());
}

function isMissingRelation(error, name) {
  if (!error) return false;
  const code = String(error.code || '');
  if (code === '42P01' || code === 'PGRST205') return true;
  const message = String(error.message || '').toLowerCase();
  return (
    message.includes(String(name).toLowerCase()) &&
    (message.includes('does not exist') || message.includes('schema cache') || message.includes('could not find'))
  );
}

function parsePersonId(bodyOrQuery, { required = true } = {}) {
  const source = bodyOrQuery && typeof bodyOrQuery === 'object' ? bodyOrQuery : {};
  const hasPerson = source.person_id != null && source.person_id !== '';
  const hasParticipant = source.participant_id != null && source.participant_id !== '';
  if (!hasPerson && !hasParticipant) {
    return required ? { error: 'person_id_required' } : { value: null };
  }
  if (hasPerson && hasParticipant) {
    const personId = parseUuid(source.person_id);
    const participantId = parseUuid(source.participant_id);
    if (!personId || !participantId || personId !== participantId) {
      return { error: 'invalid_person_id' };
    }
    return { value: personId };
  }
  const raw = hasPerson ? source.person_id : source.participant_id;
  const value = parseUuid(raw);
  if (!value) return { error: 'invalid_person_id' };
  return { value };
}

function parseOptionalAccountId(value) {
  if (value == null || value === '') return { value: null };
  const accountId = parseUuid(value);
  if (!accountId) return { error: 'invalid_account_id' };
  return { value: accountId };
}

function parsePositiveCents(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return { error: 'invalid_amount_cents' };
  }
  return { value };
}

function parseRequiredText(value, errorKey, { max = 500 } = {}) {
  if (typeof value !== 'string' || !value.trim()) return { error: errorKey };
  const trimmed = value.trim();
  if (trimmed.length > max) return { error: errorKey };
  return { value: trimmed };
}

function preferredMembership(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const sorted = [...list].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  return (
    sorted.find((row) => row.accounts?.status === 'active' && (row.role === 'payer' || row.role === 'guardian')) ||
    sorted.find((row) => row.accounts?.status === 'active') ||
    sorted[0] ||
    null
  );
}

function publicAccount(row) {
  if (!row || typeof row !== 'object') return null;
  const account = row.accounts && typeof row.accounts === 'object' && !Array.isArray(row.accounts) ? row.accounts : row;
  if (typeof account.id !== 'string') return null;
  return {
    account_id: account.id,
    role: typeof row.role === 'string' ? row.role : null,
    status: account.status ?? null,
    primary_contact_name: account.primary_contact_name ?? null,
    primary_contact_email: account.primary_contact_email ?? null,
    primary_contact_phone: account.primary_contact_phone ?? null,
  };
}

function rpcErrorResponse(error, context) {
  const extra = parseRpcDetail(error);
  const mapped = mapDatabaseError(error, { context, extra: {} });
  if (typeof extra.balance_owed_cents === 'number') {
    mapped.body.balance_owed_cents = extra.balance_owed_cents;
  }
  return mapped;
}

async function insertManualCharge(supabase, row) {
  const withSource = { ...row, source: 'manual' };
  const first = await supabase.from('charges').insert(withSource).select('*').single();
  if (!first.error) return first;
  if (isMissingColumnError(first.error, 'source')) {
    return supabase.from('charges').insert(row).select('*').single();
  }
  return first;
}

async function resolvePersonAccount(supabase, participantId, accountId) {
  const { data: person, error: personErr } = await supabase
    .from('participants')
    .select('id, full_name, email, cell_phone, merged_into_participant_id')
    .eq('id', participantId)
    .maybeSingle();
  if (personErr) return { error: personErr };
  if (!person) return { missing: 'participant_not_found' };

  const { data: memberships, error: memberErr } = await supabase
    .from('account_members')
    .select('participant_id, account_id, role, created_at, accounts(id, status, primary_contact_name, primary_contact_email, primary_contact_phone)')
    .eq('participant_id', participantId)
    .order('created_at', { ascending: true });
  if (memberErr) return { error: memberErr };

  const rows = memberships || [];
  if (accountId) {
    const match = rows.find((row) => row.account_id === accountId);
    if (!match) return { missing: 'not_account_member' };
    return { person, membership: match, account: publicAccount(match) };
  }
  const preferred = preferredMembership(rows);
  return { person, membership: preferred, account: publicAccount(preferred), memberships: rows };
}

function ledgerEntryAt(type, row) {
  if (type === 'charge') return row.created_at || row.due_at || null;
  if (type === 'invoice') return row.created_at || row.issued_at || null;
  if (type === 'payment') return row.paid_at || row.created_at || null;
  if (type === 'receipt') return row.issued_at || row.created_at || null;
  return null;
}

function sortNewestFirst(entries) {
  return [...entries].sort((a, b) => {
    const left = String(a.at || '');
    const right = String(b.at || '');
    if (left === right) return String(b.id || '').localeCompare(String(a.id || ''));
    return right.localeCompare(left);
  });
}

function outstandingFromNet(charge, netRows, allocations) {
  const net = netRows.find((row) => row.charge_id === charge.id)?.net_due_cents ?? charge.amount_cents ?? 0;
  const allocated = allocations
    .filter((row) => row.charge_id === charge.id)
    .reduce((sum, row) => sum + (row.amount_cents || 0), 0);
  return Math.max(0, net - allocated);
}

/**
 * @param {import('express').Router} router
 * @param {{ supabase: import('@supabase/supabase-js').SupabaseClient | null }} ctx
 */
export function registerBillingLedgerRoutes(router, { supabase }) {
  router.post(
    '/billing/charges',
    handler(supabase, async (req, res) => {
      const person = parsePersonId(req.body);
      if (person.error) return res.status(400).json({ ok: false, error: person.error });
      const account = parseOptionalAccountId(req.body?.account_id);
      if (account.error) return res.status(400).json({ ok: false, error: account.error });
      const amount = parsePositiveCents(req.body?.amount_cents);
      if (amount.error) return res.status(400).json({ ok: false, error: amount.error });
      const descriptionRaw = req.body?.description ?? req.body?.notes;
      const description = parseRequiredText(descriptionRaw, 'description_required', { max: DESCRIPTION_MAX });
      if (description.error) return res.status(400).json({ ok: false, error: description.error });
      const dueAt = parseIsoDate(req.body?.due_at);
      if (!dueAt) return res.status(400).json({ ok: false, error: 'invalid_due_at' });

      const resolved = await resolvePersonAccount(supabase, person.value, account.value);
      if (resolved.error) return sendDatabaseError(res, resolved.error, { context: 'billing.ledger.charge.person' });
      if (resolved.missing === 'participant_not_found') {
        return res.status(404).json({ ok: false, error: 'participant_not_found' });
      }
      if (resolved.missing) return res.status(400).json({ ok: false, error: resolved.missing });
      if (!resolved.account?.account_id) {
        return res.status(400).json({ ok: false, error: 'account_not_found' });
      }

      const row = {
        account_id: resolved.account.account_id,
        participant_id: person.value,
        amount_cents: amount.value,
        currency: 'USD',
        coverage_start: dueAt,
        coverage_end: dueAt,
        due_at: dueAt,
        status: 'open',
        notes: description.value,
        charge_kind: 'manual',
      };

      const inserted = await insertManualCharge(supabase, row);
      if (inserted.error || !inserted.data) {
        return sendDatabaseError(res, inserted.error, { context: 'billing.ledger.charge.insert' });
      }

      return res.json({
        ok: true,
        charge: publicCharge(inserted.data, { outstanding_cents: inserted.data.amount_cents }),
      });
    }),
  );

  router.post(
    '/billing/charges/:chargeId/void',
    handler(supabase, async (req, res) => {
      const chargeId = parseUuid(req.params.chargeId);
      if (!chargeId) return res.status(400).json({ ok: false, error: 'invalid_charge_id' });
      const reason = parseRequiredText(req.body?.reason ?? req.body?.void_reason, 'reason_required', {
        max: VOID_REASON_MAX,
      });
      if (reason.error) return res.status(400).json({ ok: false, error: reason.error });

      const { data: charge, error: findErr } = await supabase
        .from('charges')
        .select('id, status')
        .eq('id', chargeId)
        .maybeSingle();
      if (findErr) return sendDatabaseError(res, findErr, { context: 'billing.ledger.charge.void.load' });
      if (!charge) return res.status(404).json({ ok: false, error: 'charge_not_found' });
      if (charge.status === 'void') {
        return res.status(409).json({ ok: false, error: 'charge_already_void' });
      }
      if (charge.status === 'paid') {
        return res.status(409).json({ ok: false, error: 'charge_already_paid' });
      }

      const { data: allocs, error: allocErr } = await supabase
        .from('payment_allocations')
        .select('id')
        .eq('charge_id', chargeId)
        .limit(1);
      if (allocErr) return sendDatabaseError(res, allocErr, { context: 'billing.ledger.charge.void.allocations' });
      if ((allocs || []).length > 0) {
        return res.status(409).json({ ok: false, error: 'charge_has_payments' });
      }

      const { data: updated, error: updateErr } = await supabase
        .from('charges')
        .update({
          status: 'void',
          voided_at: new Date().toISOString(),
          void_reason: reason.value,
          updated_at: new Date().toISOString(),
        })
        .eq('id', chargeId)
        .select('*')
        .single();
      if (updateErr || !updated) {
        return sendDatabaseError(res, updateErr, { context: 'billing.ledger.charge.void' });
      }

      return res.json({
        ok: true,
        charge: publicCharge(updated, { outstanding_cents: 0 }),
      });
    }),
  );

  router.get(
    '/billing/people',
    handler(supabase, async (req, res) => {
      const page = parsePagination(req.query);
      if (!page.ok) return res.status(400).json({ ok: false, error: page.error });
      let q = null;
      if (req.query.q != null && req.query.q !== '') {
        const parsed = parseSearchQuery(req.query.q);
        if (!parsed.ok) return res.status(400).json({ ok: false, error: parsed.error });
        q = parsed.q;
      }

      let query = supabase
        .from('view_person_billing_balance')
        .select('participant_id, full_name, email, cell_phone, balance_owed_cents')
        .order('full_name', { ascending: true })
        .range(page.offset, page.offset + page.limit - 1);
      if (q) query = query.or(buildPeopleSearchOrFilter(q));

      const { data, error } = await query;
      if (error) {
        if (isMissingRelation(error, 'view_person_billing_balance')) {
          return res.status(503).json({ ok: false, error: 'ledger_schema_unavailable' });
        }
        return sendDatabaseError(res, error, { context: 'billing.ledger.people' });
      }

      const rows = data || [];
      const ids = rows.map((row) => row.participant_id).filter(Boolean);
      let memberships = [];
      if (ids.length) {
        const { data: memberRows, error: memberErr } = await supabase
          .from('account_members')
          .select('participant_id, account_id, role, created_at, accounts(id, status, primary_contact_name)')
          .in('participant_id', ids)
          .order('created_at', { ascending: true });
        if (memberErr) return sendDatabaseError(res, memberErr, { context: 'billing.ledger.people.memberships' });
        memberships = memberRows || [];
      }

      const byPerson = new Map();
      for (const row of memberships) {
        const list = byPerson.get(row.participant_id) || [];
        list.push(row);
        byPerson.set(row.participant_id, list);
      }

      return res.json({
        ok: true,
        rows: rows.map((row) => {
          const preferred = preferredMembership(byPerson.get(row.participant_id) || []);
          return {
            person_id: row.participant_id,
            participant_id: row.participant_id,
            full_name: row.full_name,
            email: row.email ?? null,
            cell_phone: row.cell_phone ?? null,
            balance_owed_cents: Number.isInteger(row.balance_owed_cents) ? row.balance_owed_cents : 0,
            account_id: preferred?.account_id ?? null,
          };
        }),
      });
    }),
  );

  router.get(
    '/billing/people/:personId/ledger',
    handler(supabase, async (req, res) => {
      const personId = parseUuid(req.params.personId);
      if (!personId) return res.status(400).json({ ok: false, error: 'invalid_person_id' });

      const resolved = await resolvePersonAccount(supabase, personId, parseUuid(req.query.account_id) || null);
      if (resolved.error) return sendDatabaseError(res, resolved.error, { context: 'billing.ledger.person' });
      if (resolved.missing === 'participant_not_found') {
        return res.status(404).json({ ok: false, error: 'participant_not_found' });
      }
      if (resolved.missing) return res.status(400).json({ ok: false, error: resolved.missing });

      const { data: subscriptions, error: subErr } = await supabase
        .from('subscriptions')
        .select('id')
        .eq('participant_id', personId);
      if (subErr) return sendDatabaseError(res, subErr, { context: 'billing.ledger.subscriptions' });
      const subscriptionIds = (subscriptions || []).map((row) => row.id);

      let chargeQuery = supabase.from('charges').select('*').order('created_at', { ascending: false });
      const orParts = [`participant_id.eq.${personId}`];
      if (subscriptionIds.length) {
        orParts.push(`subscription_id.in.(${subscriptionIds.join(',')})`);
      }
      chargeQuery = chargeQuery.or(orParts.join(','));
      const { data: chargeRows, error: chargeErr } = await chargeQuery;
      if (chargeErr) return sendDatabaseError(res, chargeErr, { context: 'billing.ledger.charges' });

      const charges = (chargeRows || []).filter((row) => {
        if (row.participant_id === personId) return true;
        return subscriptionIds.includes(row.subscription_id);
      });
      const chargeIds = charges.map((row) => row.id);

      let netRows = [];
      let allocations = [];
      if (chargeIds.length) {
        const { data: nets, error: netErr } = await supabase
          .from('view_charge_net')
          .select('charge_id, net_due_cents')
          .in('charge_id', chargeIds);
        if (netErr) return sendDatabaseError(res, netErr, { context: 'billing.ledger.net' });
        netRows = nets || [];

        const { data: allocRows, error: allocErr } = await supabase
          .from('payment_allocations')
          .select('id, payment_id, charge_id, amount_cents, created_at')
          .in('charge_id', chargeIds);
        if (allocErr) return sendDatabaseError(res, allocErr, { context: 'billing.ledger.allocations' });
        allocations = allocRows || [];
      }

      const paymentIds = [...new Set(allocations.map((row) => row.payment_id).filter(Boolean))];
      let payments = [];
      let receipts = [];
      if (paymentIds.length) {
        const { data: payRows, error: payErr } = await supabase
          .from('payments')
          .select('*')
          .in('id', paymentIds)
          .order('paid_at', { ascending: false });
        if (payErr) return sendDatabaseError(res, payErr, { context: 'billing.ledger.payments' });
        payments = payRows || [];

        const { data: recRows, error: recErr } = await supabase
          .from('receipts')
          .select('*')
          .in('payment_id', paymentIds)
          .order('issued_at', { ascending: false });
        if (recErr) return sendDatabaseError(res, recErr, { context: 'billing.ledger.receipts' });
        receipts = recRows || [];
      }

      let invoices = [];
      let invoiceCharges = [];
      const { data: invoiceRows, error: invoiceErr } = await supabase
        .from('invoices')
        .select('*')
        .eq('participant_id', personId)
        .order('issued_at', { ascending: false })
        .order('created_at', { ascending: false });
      if (invoiceErr) {
        if (!isMissingRelation(invoiceErr, 'invoices')) {
          return sendDatabaseError(res, invoiceErr, { context: 'billing.ledger.invoices' });
        }
      } else {
        invoices = invoiceRows || [];
        const invoiceIds = invoices.map((row) => row.id);
        if (invoiceIds.length) {
          const { data: icRows, error: icErr } = await supabase
            .from('invoice_charges')
            .select('*')
            .in('invoice_id', invoiceIds);
          if (icErr && !isMissingRelation(icErr, 'invoice_charges')) {
            return sendDatabaseError(res, icErr, { context: 'billing.ledger.invoice_charges' });
          }
          invoiceCharges = icRows || [];
        }
      }

      const publicCharges = charges.map((row) =>
        publicCharge(row, { outstanding_cents: outstandingFromNet(row, netRows, allocations) }),
      );
      const openCharges = publicCharges
        .filter((row) => row.status === 'open' && row.outstanding_cents > 0)
        .sort((a, b) => {
          const due = String(a.due_at || '').localeCompare(String(b.due_at || ''));
          if (due !== 0) return due;
          return String(a.created_at || '').localeCompare(String(b.created_at || ''));
        });
      const balanceOwedCents = openCharges.reduce((sum, row) => sum + row.outstanding_cents, 0);

      const publicInvoices = invoices.map((row) =>
        publicInvoice(row, invoiceCharges.filter((ic) => ic.invoice_id === row.id)),
      );
      const publicPayments = payments.map((row) =>
        publicPayment(
          row,
          allocations.filter((alloc) => alloc.payment_id === row.id),
        ),
      );
      const publicReceipts = receipts.map(publicReceipt);

      const entries = sortNewestFirst([
        ...publicCharges.map((row) => ({ type: 'charge', at: ledgerEntryAt('charge', row), id: row.id, charge: row })),
        ...publicInvoices.map((row) => ({
          type: 'invoice',
          at: ledgerEntryAt('invoice', row),
          id: row.id,
          invoice: row,
        })),
        ...publicPayments.map((row) => ({
          type: 'payment',
          at: ledgerEntryAt('payment', row),
          id: row.id,
          payment: row,
        })),
        ...publicReceipts.map((row) => ({
          type: 'receipt',
          at: ledgerEntryAt('receipt', row),
          id: row.id,
          receipt: row,
        })),
      ]);

      return res.json({
        ok: true,
        person: {
          person_id: resolved.person.id,
          participant_id: resolved.person.id,
          full_name: resolved.person.full_name,
          email: resolved.person.email ?? null,
          cell_phone: resolved.person.cell_phone ?? null,
        },
        account: resolved.account,
        balance_owed_cents: balanceOwedCents,
        open_charges: openCharges,
        invoices: sortNewestFirst(publicInvoices.map((row) => ({ ...row, at: ledgerEntryAt('invoice', row) }))).map(
          ({ at: _at, ...row }) => row,
        ),
        payments: publicPayments,
        receipts: publicReceipts,
        entries,
      });
    }),
  );

  router.post(
    '/billing/ledger/payments',
    handler(supabase, async (req, res) => {
      const person = parsePersonId(req.body);
      if (person.error) return res.status(400).json({ ok: false, error: person.error });
      const account = parseOptionalAccountId(req.body?.account_id);
      if (account.error) return res.status(400).json({ ok: false, error: account.error });
      const amount = parsePositiveCents(req.body?.amount_cents);
      if (amount.error) return res.status(400).json({ ok: false, error: amount.error });
      const method = typeof req.body?.method === 'string' ? req.body.method.trim() : '';
      if (!LEDGER_PAYMENT_METHODS.has(method)) {
        return res.status(400).json({ ok: false, error: 'invalid_payment_method' });
      }
      if (req.body?.notes != null && typeof req.body.notes !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_notes' });
      }
      if (req.body?.idempotency_key != null && typeof req.body.idempotency_key !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_idempotency_key' });
      }
      const idempotencyKey =
        typeof req.body?.idempotency_key === 'string' && req.body.idempotency_key.trim()
          ? req.body.idempotency_key.trim()
          : null;
      if (idempotencyKey && idempotencyKey.length > 200) {
        return res.status(400).json({ ok: false, error: 'invalid_idempotency_key' });
      }
      if (req.body?.paid_at != null && typeof req.body.paid_at !== 'string') {
        return res.status(400).json({ ok: false, error: 'invalid_paid_at' });
      }

      const issuedBy =
        typeof req.body?.issued_by === 'string' && req.body.issued_by.trim()
          ? req.body.issued_by.trim()
          : actorLabel(req);

      const { data, error } = await supabase.rpc('record_ledger_payment', {
        p_participant_id: person.value,
        p_amount_cents: amount.value,
        p_method: method,
        p_issued_by: issuedBy,
        p_account_id: account.value,
        p_paid_at: req.body?.paid_at || null,
        p_notes: typeof req.body?.notes === 'string' ? req.body.notes : null,
        p_idempotency_key: idempotencyKey,
      });
      if (error) {
        if (isMissingRpc(error, 'record_ledger_payment')) {
          return res.status(503).json({ ok: false, error: 'ledger_rpc_unavailable' });
        }
        const mapped = rpcErrorResponse(error, 'record_ledger_payment');
        return res.status(mapped.status).json(mapped.body);
      }

      const result = Array.isArray(data) ? data[0] : data;
      const row = result && typeof result === 'object' ? result : {};
      return res.json({
        ok: true,
        payment_id: row.payment_id ?? null,
        receipt_id: row.receipt_id ?? null,
        account_id: row.account_id ?? account.value,
        participant_id: row.participant_id ?? person.value,
        amount_cents: row.amount_cents ?? amount.value,
        allocations: Array.isArray(row.allocations) ? row.allocations : [],
        balance_owed_cents: Number.isInteger(row.balance_owed_cents) ? row.balance_owed_cents : null,
      });
    }),
  );

  router.post(
    '/billing/invoices',
    handler(supabase, async (req, res) => {
      const person = parsePersonId(req.body);
      if (person.error) return res.status(400).json({ ok: false, error: person.error });
      const account = parseOptionalAccountId(req.body?.account_id);
      if (account.error) return res.status(400).json({ ok: false, error: account.error });
      let dueAt = null;
      if (req.body?.due_at != null && req.body.due_at !== '') {
        dueAt = parseIsoDate(req.body.due_at);
        if (!dueAt) return res.status(400).json({ ok: false, error: 'invalid_due_at' });
      }
      let issuedAt = null;
      if (req.body?.issued_at != null && req.body.issued_at !== '') {
        issuedAt = parseIsoDate(req.body.issued_at);
        if (!issuedAt) return res.status(400).json({ ok: false, error: 'invalid_issued_at' });
      }
      let chargeIds = null;
      if (req.body?.charge_ids != null) {
        if (!Array.isArray(req.body.charge_ids) || req.body.charge_ids.length === 0) {
          return res.status(400).json({ ok: false, error: 'invalid_charge_ids' });
        }
        chargeIds = [];
        for (const raw of req.body.charge_ids) {
          const id = parseUuid(raw);
          if (!id) return res.status(400).json({ ok: false, error: 'invalid_charge_ids' });
          chargeIds.push(id);
        }
      }

      const createdBy =
        typeof req.body?.created_by === 'string' && req.body.created_by.trim()
          ? req.body.created_by.trim()
          : actorLabel(req);

      const { data, error } = await supabase.rpc('create_invoice_from_open_charges', {
        p_participant_id: person.value,
        p_account_id: account.value,
        p_due_at: dueAt,
        p_issued_at: issuedAt,
        p_created_by: createdBy,
        p_charge_ids: chargeIds,
      });
      if (error) {
        if (isMissingRpc(error, 'create_invoice_from_open_charges')) {
          return res.status(503).json({ ok: false, error: 'invoice_rpc_unavailable' });
        }
        const mapped = rpcErrorResponse(error, 'create_invoice_from_open_charges');
        return res.status(mapped.status).json(mapped.body);
      }

      const result = Array.isArray(data) ? data[0] : data;
      const row = result && typeof result === 'object' ? result : {};
      return res.json({
        ok: true,
        invoice_id: row.invoice_id ?? null,
        invoice_number: row.invoice_number ?? null,
        account_id: row.account_id ?? account.value,
        participant_id: row.participant_id ?? person.value,
        issued_at: row.issued_at ?? issuedAt ?? nyCalendarDate(),
        due_at: row.due_at ?? dueAt,
        status: row.status ?? 'issued',
        total_cents: row.total_cents ?? null,
        currency: row.currency ?? 'USD',
        charge_ids: Array.isArray(row.charge_ids) ? row.charge_ids : chargeIds || [],
      });
    }),
  );

  router.get(
    '/billing/invoices',
    handler(supabase, async (req, res) => {
      const page = parsePagination(req.query);
      if (!page.ok) return res.status(400).json({ ok: false, error: page.error });

      let status = null;
      if (req.query.status != null && req.query.status !== '') {
        if (typeof req.query.status !== 'string' || !INVOICE_STATUSES.has(req.query.status.trim())) {
          return res.status(400).json({ ok: false, error: 'invalid_invoice_status' });
        }
        status = req.query.status.trim();
      }

      let query = supabase
        .from('invoices')
        .select('*')
        .order('issued_at', { ascending: false })
        .order('created_at', { ascending: false })
        .range(page.offset, page.offset + page.limit - 1);
      if (status) query = query.eq('status', status);

      const { data: invoiceRows, error: invoiceErr } = await query;
      if (invoiceErr) {
        if (isMissingRelation(invoiceErr, 'invoices')) {
          return res.status(503).json({ ok: false, error: 'invoice_schema_unavailable' });
        }
        return sendDatabaseError(res, invoiceErr, { context: 'billing.ledger.invoices.list' });
      }

      const invoices = invoiceRows || [];
      const lineResult = await invoiceLinesForIds(
        supabase,
        invoices.map((row) => row.id),
      );
      if (lineResult.error) {
        return sendDatabaseError(res, lineResult.error, { context: 'billing.ledger.invoices.list.lines' });
      }

      return res.json({
        ok: true,
        rows: invoices.map((row) =>
          publicInvoice(
            row,
            lineResult.lines.filter((line) => line.invoice_id === row.id),
          ),
        ),
      });
    }),
  );

  router.get(
    '/billing/invoices/:invoiceId',
    handler(supabase, async (req, res) => {
      const invoiceId = parseUuid(req.params.invoiceId);
      if (!invoiceId) return res.status(400).json({ ok: false, error: 'invalid_invoice_id' });

      const { data: invoice, error: invoiceErr } = await supabase
        .from('invoices')
        .select('*')
        .eq('id', invoiceId)
        .maybeSingle();
      if (invoiceErr) {
        if (isMissingRelation(invoiceErr, 'invoices')) {
          return res.status(503).json({ ok: false, error: 'invoice_schema_unavailable' });
        }
        return sendDatabaseError(res, invoiceErr, { context: 'billing.ledger.invoice.load' });
      }
      if (!invoice) return res.status(404).json({ ok: false, error: 'invoice_not_found' });

      const { data: lines, error: lineErr } = await supabase
        .from('invoice_charges')
        .select('*')
        .eq('invoice_id', invoiceId)
        .order('created_at', { ascending: true });
      if (lineErr) return sendDatabaseError(res, lineErr, { context: 'billing.ledger.invoice.lines' });

      const chargeIds = (lines || []).map((row) => row.charge_id);
      let charges = [];
      let netRows = [];
      let allocations = [];
      if (chargeIds.length) {
        const { data: chargeRows, error: chargeErr } = await supabase.from('charges').select('*').in('id', chargeIds);
        if (chargeErr) return sendDatabaseError(res, chargeErr, { context: 'billing.ledger.invoice.charges' });
        charges = chargeRows || [];
        const { data: nets, error: netErr } = await supabase
          .from('view_charge_net')
          .select('charge_id, net_due_cents')
          .in('charge_id', chargeIds);
        if (netErr) return sendDatabaseError(res, netErr, { context: 'billing.ledger.invoice.net' });
        netRows = nets || [];
        const { data: allocRows, error: allocErr } = await supabase
          .from('payment_allocations')
          .select('charge_id, amount_cents')
          .in('charge_id', chargeIds);
        if (allocErr) return sendDatabaseError(res, allocErr, { context: 'billing.ledger.invoice.allocations' });
        allocations = allocRows || [];
      }

      const { data: person, error: personErr } = await supabase
        .from('participants')
        .select('id, full_name, email, cell_phone')
        .eq('id', invoice.participant_id)
        .maybeSingle();
      if (personErr) return sendDatabaseError(res, personErr, { context: 'billing.ledger.invoice.person' });

      const { data: account, error: accountErr } = await supabase
        .from('accounts')
        .select('id, status, primary_contact_name, primary_contact_email, primary_contact_phone')
        .eq('id', invoice.account_id)
        .maybeSingle();
      if (accountErr) return sendDatabaseError(res, accountErr, { context: 'billing.ledger.invoice.account' });

      const chargeById = new Map(charges.map((row) => [row.id, row]));
      const printLines = (lines || []).map((line) => {
        const charge = chargeById.get(line.charge_id);
        return {
          charge_id: line.charge_id,
          amount_cents: line.amount_cents,
          description: charge?.notes ?? null,
          charge_kind: charge?.charge_kind ?? null,
          due_at: charge?.due_at ?? null,
          status: charge?.status ?? null,
          outstanding_cents: charge ? outstandingFromNet(charge, netRows, allocations) : null,
        };
      });

      return res.json({
        ok: true,
        invoice: publicInvoice(invoice, lines || []),
        person: person
          ? {
              person_id: person.id,
              participant_id: person.id,
              full_name: person.full_name,
              email: person.email ?? null,
              cell_phone: person.cell_phone ?? null,
            }
          : null,
        account: account
          ? {
              account_id: account.id,
              status: account.status ?? null,
              primary_contact_name: account.primary_contact_name ?? null,
              primary_contact_email: account.primary_contact_email ?? null,
              primary_contact_phone: account.primary_contact_phone ?? null,
            }
          : null,
        lines: printLines,
      });
    }),
  );

  router.post(
    '/billing/invoices/:invoiceId/mark-sent',
    handler(supabase, async (req, res) => {
      const invoiceId = parseUuid(req.params.invoiceId);
      if (!invoiceId) return res.status(400).json({ ok: false, error: 'invalid_invoice_id' });

      const sentAtParsed = parseOptionalSentAt(req.body?.sent_at);
      if (sentAtParsed.error) return res.status(400).json({ ok: false, error: sentAtParsed.error });
      const sentAt = sentAtParsed.value || new Date().toISOString();

      const { data: invoice, error: invoiceErr } = await supabase
        .from('invoices')
        .select('*')
        .eq('id', invoiceId)
        .maybeSingle();
      if (invoiceErr) {
        if (isMissingRelation(invoiceErr, 'invoices')) {
          return res.status(503).json({ ok: false, error: 'invoice_schema_unavailable' });
        }
        return sendDatabaseError(res, invoiceErr, { context: 'billing.ledger.invoice.mark_sent.load' });
      }
      if (!invoice) return res.status(404).json({ ok: false, error: 'invoice_not_found' });
      if (invoice.status === 'void') {
        return res.status(409).json({ ok: false, error: 'invoice_already_void' });
      }

      const alreadySent = invoice.status === 'sent';
      const paidKeepStatus = invoice.status === 'paid';
      const skipWrite = alreadySent || (paidKeepStatus && invoice.sent_at);
      let saved = invoice;

      if (!skipWrite) {
        const patch = {
          updated_at: new Date().toISOString(),
          sent_at: invoice.sent_at || sentAt,
        };
        if (!paidKeepStatus) {
          patch.status = 'sent';
        }
        const { data: updated, error: updateErr } = await supabase
          .from('invoices')
          .update(patch)
          .eq('id', invoiceId)
          .select('*')
          .single();
        if (updateErr || !updated) {
          if (isMissingColumnError(updateErr, 'sent_at')) {
            return res.status(503).json({ ok: false, error: 'invoice_schema_unavailable' });
          }
          return sendDatabaseError(res, updateErr, { context: 'billing.ledger.invoice.mark_sent' });
        }
        saved = updated;
      }

      const lineResult = await invoiceLinesForIds(supabase, [invoiceId]);
      if (lineResult.error) {
        return sendDatabaseError(res, lineResult.error, { context: 'billing.ledger.invoice.mark_sent.lines' });
      }

      return res.json({
        ok: true,
        invoice: publicInvoice(saved, lineResult.lines),
      });
    }),
  );
}

function publicCharge(row, extra = {}) {
  if (!row || typeof row !== 'object') return null;
  return {
    id: row.id,
    account_id: row.account_id,
    participant_id: row.participant_id ?? null,
    subscription_id: row.subscription_id ?? null,
    amount_cents: row.amount_cents,
    currency: row.currency ?? 'USD',
    coverage_start: row.coverage_start ?? null,
    coverage_end: row.coverage_end ?? null,
    due_at: row.due_at ?? null,
    status: row.status,
    notes: row.notes ?? null,
    description: row.notes ?? null,
    charge_kind: row.charge_kind ?? 'manual',
    source: row.source ?? null,
    voided_at: row.voided_at ?? null,
    void_reason: row.void_reason ?? null,
    created_at: row.created_at ?? null,
    ...extra,
  };
}

function publicInvoice(row, lines = []) {
  if (!row || typeof row !== 'object') return null;
  return {
    id: row.id,
    invoice_number: row.invoice_number,
    account_id: row.account_id,
    participant_id: row.participant_id,
    issued_at: row.issued_at,
    due_at: row.due_at,
    status: row.status,
    total_cents: row.total_cents,
    currency: row.currency ?? 'USD',
    notes: row.notes ?? null,
    sent_at: row.sent_at ?? null,
    created_at: row.created_at ?? null,
    charge_ids: lines.map((line) => line.charge_id),
  };
}

function publicPayment(row, allocations = []) {
  if (!row || typeof row !== 'object') return null;
  return {
    id: row.id,
    account_id: row.account_id,
    amount_cents: row.amount_cents,
    currency: row.currency ?? 'USD',
    method: row.method,
    status: row.status,
    paid_at: row.paid_at ?? null,
    notes: row.notes ?? null,
    created_at: row.created_at ?? null,
    allocations: allocations.map((alloc) => ({
      charge_id: alloc.charge_id,
      amount_cents: alloc.amount_cents,
    })),
  };
}

function publicReceipt(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    id: row.id,
    receipt_number: row.receipt_number ?? null,
    receipt_kind: row.receipt_kind,
    payment_id: row.payment_id ?? null,
    account_id: row.account_id,
    amount_cents: row.amount_cents,
    issued_at: row.issued_at ?? null,
    issued_by: row.issued_by ?? null,
    voided_at: row.voided_at ?? null,
    created_at: row.created_at ?? null,
  };
}

export {
  insertManualCharge,
  isMissingColumnError,
  parsePersonId,
};
