import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequireAdmin, requireAdmin } from '../../lib/requireAdmin.js';
import { AUTH_METHOD } from '../../lib/staffAuth.js';
import { registerAdminBillingRoutes } from './billing.js';
import { insertManualCharge, isMissingColumnError, parsePersonId } from './billing-ledger.js';

const PERSONAL_KEY = 'ledger-personal-key';
const SHARED_KEY = 'ledger-shared-admin-key';
const PERSON_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_PERSON_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHARGE_OLD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHARGE_NEW_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CHARGE_THIRD_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const INVOICE_ISSUED_ID = '99999999-9999-4999-8999-999999999999';
const INVOICE_SENT_ID = '88888888-8888-4888-8888-888888888888';
const INVOICE_PAID_ID = '77777777-7777-4777-8777-777777777777';
const INVOICE_VOID_ID = '66666666-6666-4666-8666-666666666666';
const INVOICE_PAID_UNSTAMPED_ID = '55555555-5555-4555-8555-555555555555';

const PERSON = {
  id: PERSON_ID,
  full_name: 'Alex Billtest',
  email: 'alex.billtest@example.test',
  cell_phone: '555-0100',
  merged_into_participant_id: null,
};

const ACCOUNT = {
  id: ACCOUNT_ID,
  status: 'active',
  primary_contact_name: 'Alex Billtest household',
  primary_contact_email: 'alex.billtest@example.test',
  primary_contact_phone: '555-0100',
};

function membershipRow() {
  return {
    participant_id: PERSON_ID,
    account_id: ACCOUNT_ID,
    role: 'member',
    created_at: '2026-01-01T00:00:00.000Z',
    accounts: ACCOUNT,
  };
}

function formalInvoice({
  id,
  invoiceNumber,
  status = 'issued',
  sentAt = null,
  issuedAt = '2026-02-15',
  dueAt = '2026-03-01',
  totalCents = 5000,
  createdAt = '2026-02-15T00:00:00.000Z',
}) {
  return {
    id,
    invoice_number: invoiceNumber,
    account_id: ACCOUNT_ID,
    participant_id: PERSON_ID,
    issued_at: issuedAt,
    due_at: dueAt,
    status,
    total_cents: totalCents,
    currency: 'USD',
    notes: null,
    sent_at: sentAt,
    created_at: createdAt,
  };
}

function openCharge({ id, amountCents, dueAt, createdAt, participantId = PERSON_ID }) {
  return {
    id,
    account_id: ACCOUNT_ID,
    participant_id: participantId,
    subscription_id: null,
    amount_cents: amountCents,
    currency: 'USD',
    coverage_start: dueAt,
    coverage_end: dueAt,
    due_at: dueAt,
    status: 'open',
    notes: `Fixture charge ${id.slice(0, 8)}`,
    charge_kind: 'manual',
    created_at: createdAt,
    voided_at: null,
    void_reason: null,
  };
}

function matches(row, filters) {
  return filters.every(({ op, col, val }) => {
    if (op === 'eq') return row[col] === val;
    if (op === 'is') return row[col] === val;
    if (op === 'neq') return row[col] !== val;
    if (op === 'in') return Array.isArray(val) && val.includes(row[col]);
    return true;
  });
}

function matchesOr(row, orFilter) {
  if (!orFilter) return true;
  if (row.participant_id && orFilter.includes(row.participant_id)) return true;
  if (row.subscription_id && orFilter.includes(row.subscription_id)) return true;
  const fields = ['full_name', 'email', 'cell_phone'];
  return fields.some((field) => {
    const value = String(row[field] || '').toLowerCase();
    if (!value) return false;
    return orFilter.toLowerCase().includes(value.slice(0, Math.min(4, value.length)));
  });
}

function sortRows(rows, order) {
  if (!order.length) return rows;
  return [...rows].sort((a, b) => {
    for (const spec of order) {
      const left = a[spec.col];
      const right = b[spec.col];
      if (left === right) continue;
      const cmp = String(left ?? '').localeCompare(String(right ?? ''));
      return spec.ascending ? cmp : -cmp;
    }
    return 0;
  });
}

function createLedgerSupabase({ seed = {}, rejectChargeSource = false } = {}) {
  const tables = {};
  for (const [name, rows] of Object.entries(seed)) {
    tables[name] = rows.map((row) => ({ ...row }));
  }
  tables.charges ||= [];
  tables.payments ||= [];
  tables.payment_allocations ||= [];
  tables.receipts ||= [];
  tables.invoices ||= [];
  tables.invoice_charges ||= [];
  tables.view_charge_net ||= [];
  tables.view_person_billing_balance ||= [];
  tables.participants ||= [];
  tables.account_members ||= [];
  tables.accounts ||= [];
  tables.subscriptions ||= [];

  let rejectSource = rejectChargeSource;
  const rpcCalls = [];
  let invoiceSeq = tables.invoices.reduce((max, row) => {
    const n = Number(String(row.invoice_number || '').replace(/^INV-/, '')) || 0;
    return Math.max(max, n);
  }, 0);

  function outstandingFor(chargeId) {
    const charge = tables.charges.find((row) => row.id === chargeId);
    if (!charge || charge.status === 'void') return 0;
    const net =
      tables.view_charge_net.find((row) => row.charge_id === chargeId)?.net_due_cents ?? charge.amount_cents ?? 0;
    const allocated = tables.payment_allocations
      .filter((row) => row.charge_id === chargeId)
      .reduce((sum, row) => sum + row.amount_cents, 0);
    return Math.max(0, net - allocated);
  }

  function personCharges(personId, accountId) {
    const subIds = tables.subscriptions.filter((row) => row.participant_id === personId).map((row) => row.id);
    return tables.charges
      .filter((row) => {
        if (accountId && row.account_id !== accountId) return false;
        if (row.status !== 'open') return false;
        return row.participant_id === personId || subIds.includes(row.subscription_id);
      })
      .sort((a, b) => {
        const due = String(a.due_at || '').localeCompare(String(b.due_at || ''));
        if (due !== 0) return due;
        const created = String(a.created_at || '').localeCompare(String(b.created_at || ''));
        if (created !== 0) return created;
        return String(a.id).localeCompare(String(b.id));
      });
  }

  function runRecordLedgerPayment(args = {}) {
    const personId = args.p_participant_id;
    const amountCents = args.p_amount_cents;
    const method = args.p_method;
    const issuedBy = typeof args.p_issued_by === 'string' ? args.p_issued_by.trim() : '';
    if (!personId) return { data: null, error: { message: 'person_id_required' } };
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      return { data: null, error: { message: 'invalid_amount_cents' } };
    }
    if (!['cash', 'card', 'other'].includes(method)) {
      return { data: null, error: { message: 'invalid_payment_method' } };
    }
    if (!issuedBy) return { data: null, error: { message: 'issued_by_required' } };
    if (!tables.participants.some((row) => row.id === personId)) {
      return { data: null, error: { message: 'participant_not_found' } };
    }

    let accountId = args.p_account_id || null;
    if (accountId) {
      const member = tables.account_members.some(
        (row) => row.account_id === accountId && row.participant_id === personId,
      );
      if (!member) return { data: null, error: { message: 'not_account_member' } };
    } else {
      const first = personCharges(personId, null)[0];
      accountId = first?.account_id || tables.account_members.find((row) => row.participant_id === personId)?.account_id;
    }
    if (!accountId) return { data: null, error: { message: 'account_not_found' } };

    const open = personCharges(personId, accountId);
    const withHeadroom = open
      .map((charge) => ({ charge, headroom: outstandingFor(charge.id) }))
      .filter((row) => row.headroom > 0);
    const balance = withHeadroom.reduce((sum, row) => sum + row.headroom, 0);
    if (balance <= 0) {
      return {
        data: null,
        error: { message: 'nothing_owed', details: JSON.stringify({ balance_owed_cents: 0 }) },
      };
    }
    if (amountCents > balance) {
      return {
        data: null,
        error: { message: 'overpayment_not_allowed', details: JSON.stringify({ balance_owed_cents: balance }) },
      };
    }

    let remaining = amountCents;
    const allocations = [];
    for (const row of withHeadroom) {
      if (remaining <= 0) break;
      const apply = Math.min(remaining, row.headroom);
      allocations.push({ charge_id: row.charge.id, amount_cents: apply });
      remaining -= apply;
    }

    const payment = {
      id: randomUUID(),
      account_id: accountId,
      amount_cents: amountCents,
      currency: 'USD',
      paid_at: args.p_paid_at || new Date().toISOString(),
      method,
      source: 'manual',
      status: 'succeeded',
      notes: args.p_notes || null,
      idempotency_key: args.p_idempotency_key || null,
    };
    tables.payments.push(payment);
    for (const alloc of allocations) {
      tables.payment_allocations.push({
        id: randomUUID(),
        payment_id: payment.id,
        charge_id: alloc.charge_id,
        amount_cents: alloc.amount_cents,
      });
      if (outstandingFor(alloc.charge_id) <= 0) {
        const charge = tables.charges.find((row) => row.id === alloc.charge_id);
        if (charge) charge.status = 'paid';
      }
    }
    const receipt = {
      id: randomUUID(),
      receipt_number: tables.receipts.length + 1,
      receipt_kind: 'money_in',
      payment_id: payment.id,
      account_id: accountId,
      amount_cents: amountCents,
      issued_at: payment.paid_at,
      issued_by: issuedBy,
      voided_at: null,
      source: 'staff_triggered',
    };
    tables.receipts.push(receipt);
    return {
      data: {
        payment_id: payment.id,
        receipt_id: receipt.id,
        account_id: accountId,
        participant_id: personId,
        amount_cents: amountCents,
        allocations,
        balance_owed_cents: balance - amountCents,
      },
      error: null,
    };
  }

  function runCreateInvoice(args = {}) {
    const personId = args.p_participant_id;
    if (!personId) return { data: null, error: { message: 'person_id_required' } };
    if (!tables.participants.some((row) => row.id === personId)) {
      return { data: null, error: { message: 'participant_not_found' } };
    }
    let accountId = args.p_account_id || null;
    if (!accountId) {
      accountId = personCharges(personId, null)[0]?.account_id
        || tables.account_members.find((row) => row.participant_id === personId)?.account_id;
    }
    if (!accountId) return { data: null, error: { message: 'account_not_found' } };
    const wanted = Array.isArray(args.p_charge_ids) ? args.p_charge_ids : null;
    const invoiced = new Set(
      tables.invoice_charges
        .filter((line) => {
          const invoice = tables.invoices.find((row) => row.id === line.invoice_id);
          return invoice && invoice.status !== 'void';
        })
        .map((line) => line.charge_id),
    );
    const lines = personCharges(personId, accountId)
      .filter((charge) => !wanted || wanted.includes(charge.id))
      .map((charge) => ({ charge, amount: outstandingFor(charge.id) }))
      .filter((row) => row.amount > 0 && !invoiced.has(row.charge.id));
    const total = lines.reduce((sum, row) => sum + row.amount, 0);
    if (!lines.length || total <= 0) return { data: null, error: { message: 'nothing_to_invoice' } };
    invoiceSeq += 1;
    const invoice = {
      id: randomUUID(),
      invoice_number: `INV-${String(invoiceSeq).padStart(4, '0')}`,
      account_id: accountId,
      participant_id: personId,
      issued_at: args.p_issued_at || '2026-12-01',
      due_at: args.p_due_at || lines[lines.length - 1].charge.due_at,
      status: 'issued',
      total_cents: total,
      currency: 'USD',
      created_by: args.p_created_by || null,
      created_at: '2026-12-01T12:00:00.000Z',
    };
    tables.invoices.push(invoice);
    for (const line of lines) {
      tables.invoice_charges.push({
        id: randomUUID(),
        invoice_id: invoice.id,
        charge_id: line.charge.id,
        amount_cents: line.amount,
        created_at: invoice.created_at,
      });
    }
    return {
      data: {
        invoice_id: invoice.id,
        invoice_number: invoice.invoice_number,
        account_id: accountId,
        participant_id: personId,
        issued_at: invoice.issued_at,
        due_at: invoice.due_at,
        status: 'issued',
        total_cents: total,
        currency: 'USD',
        charge_ids: lines.map((line) => line.charge.id),
      },
      error: null,
    };
  }

  function execute(state, mode) {
    return Promise.resolve().then(() => {
      if (!tables[state.table]) tables[state.table] = [];
      if (state.action === 'insert') {
        const payload = state.payload && typeof state.payload === 'object' ? state.payload : {};
        if (state.table === 'charges' && rejectSource && Object.prototype.hasOwnProperty.call(payload, 'source')) {
          rejectSource = false;
          return {
            data: null,
            error: {
              code: 'PGRST204',
              message: "Could not find the 'source' column of 'charges' in the schema cache",
            },
          };
        }
        const row = { id: payload.id || randomUUID(), created_at: payload.created_at || new Date().toISOString(), ...payload };
        tables[state.table].push(row);
        if (mode === 'many') return { data: [row], error: null };
        return { data: row, error: null };
      }
      if (state.action === 'update') {
        const rows = tables[state.table].filter((row) => matches(row, state.filters));
        for (const row of rows) Object.assign(row, state.payload);
        if (mode === 'single') {
          return rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: 'not found' } };
        }
        if (mode === 'maybeSingle') return { data: rows[0] ?? null, error: null };
        return { data: rows, error: null };
      }

      let rows = tables[state.table].filter((row) => matches(row, state.filters));
      if (state.orFilter) rows = rows.filter((row) => matchesOr(row, state.orFilter));
      rows = sortRows(rows, state.order);
      if (state.range) rows = rows.slice(state.range[0], state.range[1] + 1);
      else if (state.limit) rows = rows.slice(0, state.limit);
      if (mode === 'maybeSingle') return { data: rows[0] ?? null, error: null };
      if (mode === 'single') {
        return rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: 'not found' } };
      }
      return { data: rows, error: null };
    });
  }

  function from(table) {
    const state = { table, action: 'select', filters: [], order: [], payload: null, orFilter: null };
    const q = {
      select() {
        return q;
      },
      insert(payload) {
        state.action = 'insert';
        state.payload = payload;
        return q;
      },
      update(payload) {
        state.action = 'update';
        state.payload = payload;
        return q;
      },
      eq(col, val) {
        state.filters.push({ op: 'eq', col, val });
        return q;
      },
      in(col, val) {
        state.filters.push({ op: 'in', col, val });
        return q;
      },
      is(col, val) {
        state.filters.push({ op: 'is', col, val });
        return q;
      },
      neq(col, val) {
        state.filters.push({ op: 'neq', col, val });
        return q;
      },
      or(expr) {
        state.orFilter = expr;
        return q;
      },
      order(col, opts = {}) {
        state.order.push({ col, ascending: opts.ascending !== false });
        return q;
      },
      limit(n) {
        state.limit = n;
        return q;
      },
      range(fromIdx, toIdx) {
        state.range = [fromIdx, toIdx];
        return q;
      },
      single() {
        return execute(state, 'single');
      },
      maybeSingle() {
        return execute(state, 'maybeSingle');
      },
      then(resolve, reject) {
        return execute(state, 'many').then(resolve, reject);
      },
    };
    return q;
  }

  return {
    tables,
    rpcCalls,
    from,
    rpc: async (name, args) => {
      rpcCalls.push({ name, args });
      if (name === 'record_ledger_payment') return runRecordLedgerPayment(args);
      if (name === 'create_invoice_from_open_charges') return runCreateInvoice(args);
      return { data: null, error: { code: 'PGRST202', message: `Could not find the function ${name}` } };
    },
  };
}

function staffFor(role) {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab',
    email: `${role}@example.test`,
    displayName: role,
    role,
    authMethod: AUTH_METHOD.STAFF_KEY,
    actorLabel: `staff:${role}`,
  };
}

function setup({ role = 'finance', seed, rejectChargeSource } = {}) {
  const db = createLedgerSupabase({ seed, rejectChargeSource });
  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use(
    createRequireAdmin({
      lookupStaff: async (key) => (key === PERSONAL_KEY ? staffFor(role) : null),
    }),
  );
  registerAdminBillingRoutes(router, { supabase: db });
  app.use('/api/admin', router);
  return { app, db };
}

function sharedKeyApp(db) {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use(requireAdmin);
  registerAdminBillingRoutes(router, { supabase: db });
  app.use('/api/admin', router);
  return app;
}

function seedWithTwoOpenCharges() {
  const oldCharge = openCharge({
    id: CHARGE_OLD_ID,
    amountCents: 3000,
    dueAt: '2026-01-01',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const newCharge = openCharge({
    id: CHARGE_NEW_ID,
    amountCents: 5000,
    dueAt: '2026-02-01',
    createdAt: '2026-02-01T00:00:00.000Z',
  });
  return {
    participants: [PERSON],
    accounts: [ACCOUNT],
    account_members: [membershipRow()],
    charges: [oldCharge, newCharge],
    view_charge_net: [
      { charge_id: CHARGE_OLD_ID, net_due_cents: 3000 },
      { charge_id: CHARGE_NEW_ID, net_due_cents: 5000 },
    ],
    view_person_billing_balance: [
      {
        participant_id: PERSON_ID,
        full_name: PERSON.full_name,
        email: PERSON.email,
        cell_phone: PERSON.cell_phone,
        balance_owed_cents: 8000,
      },
    ],
  };
}

describe('billing ledger helpers', () => {
  it('parses person_id and participant_id as aliases', () => {
    expect(parsePersonId({ person_id: PERSON_ID }).value).toBe(PERSON_ID);
    expect(parsePersonId({ participant_id: PERSON_ID }).value).toBe(PERSON_ID);
    expect(parsePersonId({}).error).toBe('person_id_required');
    expect(parsePersonId({ person_id: 'nope' }).error).toBe('invalid_person_id');
  });

  it('retries a manual charge insert when charges.source is missing', async () => {
    const db = createLedgerSupabase({ rejectChargeSource: true });
    const { data, error } = await insertManualCharge(db, {
      account_id: ACCOUNT_ID,
      participant_id: PERSON_ID,
      amount_cents: 1000,
      currency: 'USD',
      coverage_start: '2026-03-01',
      coverage_end: '2026-03-01',
      due_at: '2026-03-01',
      status: 'open',
      notes: 'Walk-in owed',
      charge_kind: 'manual',
    });
    expect(error).toBeNull();
    expect(data.source).toBeUndefined();
    expect(db.tables.charges).toHaveLength(1);
    expect(db.tables.charges[0].amount_cents).toBe(1000);
  });

  it('detects PostgREST missing-column errors for source', () => {
    expect(
      isMissingColumnError(
        { code: 'PGRST204', message: "Could not find the 'source' column of 'charges' in the schema cache" },
        'source',
      ),
    ).toBe(true);
    expect(isMissingColumnError({ code: 'PGRST204', message: 'other' }, 'source')).toBe(false);
  });
});

describe('admin billing ledger routes', () => {
  const originalAdminKey = process.env.ADMIN_API_KEY;

  beforeEach(() => {
    process.env.ADMIN_API_KEY = SHARED_KEY;
  });

  afterEach(() => {
    if (originalAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = originalAdminKey;
  });

  it('creates a manual charge for a person (Owed) and sets source when present', async () => {
    const { app, db } = setup({
      seed: {
        participants: [PERSON],
        accounts: [ACCOUNT],
        account_members: [membershipRow()],
      },
    });
    const res = await request(app)
      .post('/api/admin/billing/charges')
      .set('x-admin-key', PERSONAL_KEY)
      .send({
        person_id: PERSON_ID,
        amount_cents: 4500,
        description: 'Drop-in class owed',
        due_at: '2026-04-01',
      });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.charge.amount_cents).toBe(4500);
    expect(res.body.charge.charge_kind).toBe('manual');
    expect(res.body.charge.status).toBe('open');
    expect(res.body.charge.description).toBe('Drop-in class owed');
    expect(db.tables.charges[0].source).toBe('manual');
    expect(db.tables.charges[0].participant_id).toBe(PERSON_ID);
  });

  it('creates a manual charge without source when that column is absent', async () => {
    const { app, db } = setup({
      rejectChargeSource: true,
      seed: {
        participants: [PERSON],
        accounts: [ACCOUNT],
        account_members: [membershipRow()],
      },
    });
    const res = await request(app)
      .post('/api/admin/billing/charges')
      .set('x-admin-key', PERSONAL_KEY)
      .send({
        participant_id: PERSON_ID,
        amount_cents: 2000,
        description: 'Owed without source column',
        due_at: '2026-04-02',
      });
    expect(res.status).toBe(200);
    expect(db.tables.charges[0].source).toBeUndefined();
    expect(db.tables.charges[0].charge_kind).toBe('manual');
  });

  it('voids an open charge with a reason instead of deleting it', async () => {
    const { app, db } = setup({ seed: seedWithTwoOpenCharges() });
    const res = await request(app)
      .post(`/api/admin/billing/charges/${CHARGE_OLD_ID}/void`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({ reason: 'Entered on the wrong person' });
    expect(res.status).toBe(200);
    expect(res.body.charge.status).toBe('void');
    expect(res.body.charge.void_reason).toBe('Entered on the wrong person');
    expect(db.tables.charges).toHaveLength(2);
    expect(db.tables.charges.find((row) => row.id === CHARGE_OLD_ID).status).toBe('void');
    expect(db.tables.charges.find((row) => row.id === CHARGE_NEW_ID).status).toBe('open');
  });

  it('rejects voiding a paid charge or a charge with payments', async () => {
    const seed = seedWithTwoOpenCharges();
    seed.charges[0].status = 'paid';
    seed.payment_allocations = [
      { id: randomUUID(), payment_id: randomUUID(), charge_id: CHARGE_NEW_ID, amount_cents: 100 },
    ];
    const { app } = setup({ seed });
    const paid = await request(app)
      .post(`/api/admin/billing/charges/${CHARGE_OLD_ID}/void`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({ reason: 'nope' });
    expect(paid.status).toBe(409);
    expect(paid.body.error).toBe('charge_already_paid');
    const allocated = await request(app)
      .post(`/api/admin/billing/charges/${CHARGE_NEW_ID}/void`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({ reason: 'nope' });
    expect(allocated.status).toBe(409);
    expect(allocated.body.error).toBe('charge_has_payments');
  });

  it('lists people with balances for the searchable picker', async () => {
    const { app } = setup({
      seed: {
        ...seedWithTwoOpenCharges(),
        view_person_billing_balance: [
          {
            participant_id: PERSON_ID,
            full_name: 'Alex Billtest',
            email: 'alex.billtest@example.test',
            cell_phone: '555-0100',
            balance_owed_cents: 8000,
          },
          {
            participant_id: OTHER_PERSON_ID,
            full_name: 'Sam Faketest',
            email: 'sam.faketest@example.test',
            cell_phone: null,
            balance_owed_cents: 0,
          },
        ],
      },
    });
    const res = await request(app).get('/api/admin/billing/people').set('x-admin-key', PERSONAL_KEY);
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(2);
    expect(res.body.rows[0]).toMatchObject({
      person_id: PERSON_ID,
      full_name: 'Alex Billtest',
      balance_owed_cents: 8000,
      account_id: ACCOUNT_ID,
    });
  });

  it('returns a per-person ledger newest first with open charges and balance', async () => {
    const seed = seedWithTwoOpenCharges();
    seed.payments = [
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        account_id: ACCOUNT_ID,
        amount_cents: 1000,
        method: 'cash',
        status: 'succeeded',
        paid_at: '2026-03-02T00:00:00.000Z',
        created_at: '2026-03-02T00:00:00.000Z',
      },
    ];
    seed.payment_allocations = [
      {
        id: randomUUID(),
        payment_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        charge_id: CHARGE_OLD_ID,
        amount_cents: 1000,
      },
    ];
    seed.receipts = [
      {
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        receipt_number: 7,
        receipt_kind: 'money_in',
        payment_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        account_id: ACCOUNT_ID,
        amount_cents: 1000,
        issued_at: '2026-03-01T00:00:00.000Z',
        issued_by: 'staff:finance',
      },
    ];
    seed.invoices = [
      formalInvoice({
        id: INVOICE_ISSUED_ID,
        invoiceNumber: 'INV-0003',
        dueAt: '2026-02-01',
      }),
    ];
    seed.invoice_charges = [
      {
        id: randomUUID(),
        invoice_id: INVOICE_ISSUED_ID,
        charge_id: CHARGE_NEW_ID,
        amount_cents: 5000,
      },
    ];
    const { app } = setup({ seed });
    const res = await request(app)
      .get(`/api/admin/billing/people/${PERSON_ID}/ledger`)
      .set('x-admin-key', PERSONAL_KEY);
    expect(res.status).toBe(200);
    expect(res.body.person.full_name).toBe('Alex Billtest');
    expect(res.body.balance_owed_cents).toBe(7000);
    expect(res.body.open_charges.map((row) => row.id)).toEqual([CHARGE_OLD_ID, CHARGE_NEW_ID]);
    expect(res.body.payments).toHaveLength(1);
    expect(res.body.receipts[0].receipt_number).toBe(7);
    expect(res.body.invoices[0].invoice_number).toBe('INV-0003');
    const types = res.body.entries.map((row) => row.type);
    expect(types[0]).toBe('payment');
    expect(new Set(types)).toEqual(new Set(['charge', 'invoice', 'payment', 'receipt']));
  });

  it('applies a payment to the oldest open charge first and always creates a receipt', async () => {
    const { app, db } = setup({ seed: seedWithTwoOpenCharges() });
    const res = await request(app)
      .post('/api/admin/billing/ledger/payments')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ person_id: PERSON_ID, amount_cents: 3000, method: 'cash' });
    expect(res.status).toBe(200);
    expect(res.body.receipt_id).toEqual(expect.any(String));
    expect(res.body.allocations).toEqual([{ charge_id: CHARGE_OLD_ID, amount_cents: 3000 }]);
    expect(res.body.balance_owed_cents).toBe(5000);
    expect(db.tables.charges.find((row) => row.id === CHARGE_OLD_ID).status).toBe('paid');
    expect(db.tables.charges.find((row) => row.id === CHARGE_NEW_ID).status).toBe('open');
    expect(db.tables.receipts).toHaveLength(1);
    expect(db.rpcCalls[0].name).toBe('record_ledger_payment');
  });

  it('splits a payment across several oldest-first charges', async () => {
    const seed = seedWithTwoOpenCharges();
    seed.charges.push(
      openCharge({
        id: CHARGE_THIRD_ID,
        amountCents: 2000,
        dueAt: '2026-03-01',
        createdAt: '2026-03-01T00:00:00.000Z',
      }),
    );
    seed.view_charge_net.push({ charge_id: CHARGE_THIRD_ID, net_due_cents: 2000 });
    const { app } = setup({ seed });
    const res = await request(app)
      .post('/api/admin/billing/ledger/payments')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ participant_id: PERSON_ID, amount_cents: 6000, method: 'card' });
    expect(res.status).toBe(200);
    expect(res.body.allocations).toEqual([
      { charge_id: CHARGE_OLD_ID, amount_cents: 3000 },
      { charge_id: CHARGE_NEW_ID, amount_cents: 3000 },
    ]);
    expect(res.body.balance_owed_cents).toBe(4000);
    expect(res.body.receipt_id).toBeTruthy();
  });

  it('blocks overpayment with the current balance', async () => {
    const { app } = setup({ seed: seedWithTwoOpenCharges() });
    const res = await request(app)
      .post('/api/admin/billing/ledger/payments')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ person_id: PERSON_ID, amount_cents: 8001, method: 'cash' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'overpayment_not_allowed', balance_owed_cents: 8000 });
  });

  it('blocks payment when nothing is owed', async () => {
    const seed = seedWithTwoOpenCharges();
    seed.charges = seed.charges.map((row) => ({ ...row, status: 'paid' }));
    const { app } = setup({ seed });
    const res = await request(app)
      .post('/api/admin/billing/ledger/payments')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ person_id: PERSON_ID, amount_cents: 100, method: 'other' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('nothing_owed');
    expect(res.body.balance_owed_cents).toBe(0);
  });

  it('issues gap-safe sequential invoice numbers and returns a print payload', async () => {
    const { app, db } = setup({ seed: seedWithTwoOpenCharges() });
    const first = await request(app)
      .post('/api/admin/billing/invoices')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ person_id: PERSON_ID });
    expect(first.status).toBe(200);
    expect(first.body.invoice_number).toBe('INV-0001');
    expect(first.body.total_cents).toBe(8000);
    expect(first.body.charge_ids).toEqual([CHARGE_OLD_ID, CHARGE_NEW_ID]);

    db.tables.charges.push(
      openCharge({
        id: CHARGE_THIRD_ID,
        amountCents: 1500,
        dueAt: '2026-05-01',
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
    );
    db.tables.view_charge_net.push({ charge_id: CHARGE_THIRD_ID, net_due_cents: 1500 });

    const second = await request(app)
      .post('/api/admin/billing/invoices')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ person_id: PERSON_ID });
    expect(second.status).toBe(200);
    expect(second.body.invoice_number).toBe('INV-0002');
    expect(second.body.charge_ids).toEqual([CHARGE_THIRD_ID]);

    const print = await request(app)
      .get(`/api/admin/billing/invoices/${first.body.invoice_id}`)
      .set('x-admin-key', PERSONAL_KEY);
    expect(print.status).toBe(200);
    expect(print.body.invoice.invoice_number).toBe('INV-0001');
    expect(print.body.person.full_name).toBe('Alex Billtest');
    expect(print.body.account.account_id).toBe(ACCOUNT_ID);
    expect(print.body.lines).toHaveLength(2);
    expect(print.body.lines[0].description).toEqual(expect.any(String));
  });

  it('allows front_desk to record a ledger payment and rejects unknown methods', async () => {
    const { app } = setup({ role: 'front_desk', seed: seedWithTwoOpenCharges() });
    const ok = await request(app)
      .post('/api/admin/billing/ledger/payments')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ person_id: PERSON_ID, amount_cents: 1000, method: 'cash' });
    expect(ok.status).toBe(200);
    const bad = await request(app)
      .post('/api/admin/billing/ledger/payments')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ person_id: PERSON_ID, amount_cents: 1000, method: 'venmo' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_payment_method');
  });

  it('accepts the shared owner key for manual charges', async () => {
    const db = createLedgerSupabase({
      seed: {
        participants: [PERSON],
        accounts: [ACCOUNT],
        account_members: [membershipRow()],
      },
    });
    const app = sharedKeyApp(db);
    const res = await request(app)
      .post('/api/admin/billing/charges')
      .set('x-admin-key', SHARED_KEY)
      .send({
        person_id: PERSON_ID,
        amount_cents: 900,
        description: 'Owner keyed owed',
        due_at: '2026-06-01',
      });
    expect(res.status).toBe(200);
    expect(res.body.charge.amount_cents).toBe(900);
  });

  function seedWithInvoices() {
    const seed = seedWithTwoOpenCharges();
    seed.invoices = [
      formalInvoice({
        id: INVOICE_ISSUED_ID,
        invoiceNumber: 'INV-0100',
        issuedAt: '2026-04-01',
        createdAt: '2026-04-01T00:00:00.000Z',
      }),
      formalInvoice({
        id: INVOICE_SENT_ID,
        invoiceNumber: 'INV-0101',
        status: 'sent',
        sentAt: '2026-03-20T12:00:00.000Z',
        issuedAt: '2026-03-15',
        createdAt: '2026-03-15T00:00:00.000Z',
      }),
      formalInvoice({
        id: INVOICE_PAID_ID,
        invoiceNumber: 'INV-0102',
        status: 'paid',
        sentAt: '2026-02-10T09:00:00.000Z',
        issuedAt: '2026-02-01',
        createdAt: '2026-02-01T00:00:00.000Z',
      }),
      formalInvoice({
        id: INVOICE_VOID_ID,
        invoiceNumber: 'INV-0103',
        status: 'void',
        issuedAt: '2026-01-15',
        createdAt: '2026-01-15T00:00:00.000Z',
      }),
      formalInvoice({
        id: INVOICE_PAID_UNSTAMPED_ID,
        invoiceNumber: 'INV-0104',
        status: 'paid',
        sentAt: null,
        issuedAt: '2026-05-01',
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
    ];
    seed.invoice_charges = [
      {
        id: randomUUID(),
        invoice_id: INVOICE_ISSUED_ID,
        charge_id: CHARGE_OLD_ID,
        amount_cents: 3000,
      },
    ];
    return seed;
  }

  it('marks an issued invoice as sent and sets sent_at', async () => {
    const { app, db } = setup({ seed: seedWithInvoices() });
    const res = await request(app)
      .post(`/api/admin/billing/invoices/${INVOICE_ISSUED_ID}/mark-sent`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({ sent_at: '2026-04-02T16:30:00.000Z' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.invoice.status).toBe('sent');
    expect(res.body.invoice.sent_at).toBe('2026-04-02T16:30:00.000Z');
    expect(res.body.invoice.charge_ids).toEqual([CHARGE_OLD_ID]);
    const stored = db.tables.invoices.find((row) => row.id === INVOICE_ISSUED_ID);
    expect(stored.status).toBe('sent');
    expect(stored.sent_at).toBe('2026-04-02T16:30:00.000Z');
  });

  it('is idempotent when the invoice is already sent', async () => {
    const { app, db } = setup({ seed: seedWithInvoices() });
    const res = await request(app)
      .post(`/api/admin/billing/invoices/${INVOICE_SENT_ID}/mark-sent`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({ sent_at: '2026-12-01T00:00:00.000Z' });
    expect(res.status).toBe(200);
    expect(res.body.invoice.status).toBe('sent');
    expect(res.body.invoice.sent_at).toBe('2026-03-20T12:00:00.000Z');
    const stored = db.tables.invoices.find((row) => row.id === INVOICE_SENT_ID);
    expect(stored.sent_at).toBe('2026-03-20T12:00:00.000Z');
  });

  it('rejects void invoices, missing invoices, and invalid sent_at', async () => {
    const { app } = setup({ seed: seedWithInvoices() });
    const voided = await request(app)
      .post(`/api/admin/billing/invoices/${INVOICE_VOID_ID}/mark-sent`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({});
    expect(voided.status).toBe(409);
    expect(voided.body).toEqual({ ok: false, error: 'invoice_already_void' });

    const missing = await request(app)
      .post('/api/admin/billing/invoices/aaaaaaaa-aaaa-4aaa-8aaa-ffffffffffff/mark-sent')
      .set('x-admin-key', PERSONAL_KEY)
      .send({});
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ ok: false, error: 'invoice_not_found' });

    const badId = await request(app)
      .post('/api/admin/billing/invoices/not-a-uuid/mark-sent')
      .set('x-admin-key', PERSONAL_KEY)
      .send({});
    expect(badId.status).toBe(400);
    expect(badId.body).toEqual({ ok: false, error: 'invalid_invoice_id' });

    const badSentAt = await request(app)
      .post(`/api/admin/billing/invoices/${INVOICE_ISSUED_ID}/mark-sent`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({ sent_at: 'not-a-date' });
    expect(badSentAt.status).toBe(400);
    expect(badSentAt.body).toEqual({ ok: false, error: 'invalid_sent_at' });

    const numericSentAt = await request(app)
      .post(`/api/admin/billing/invoices/${INVOICE_ISSUED_ID}/mark-sent`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({ sent_at: 20260402 });
    expect(numericSentAt.status).toBe(400);
    expect(numericSentAt.body).toEqual({ ok: false, error: 'invalid_sent_at' });
  });

  it('does not downgrade a paid invoice to sent', async () => {
    const { app, db } = setup({ seed: seedWithInvoices() });
    const stamped = await request(app)
      .post(`/api/admin/billing/invoices/${INVOICE_PAID_ID}/mark-sent`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({ sent_at: '2026-12-01T00:00:00.000Z' });
    expect(stamped.status).toBe(200);
    expect(stamped.body.invoice.status).toBe('paid');
    expect(stamped.body.invoice.sent_at).toBe('2026-02-10T09:00:00.000Z');

    const unstamped = await request(app)
      .post(`/api/admin/billing/invoices/${INVOICE_PAID_UNSTAMPED_ID}/mark-sent`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({ sent_at: '2026-05-02T08:00:00.000Z' });
    expect(unstamped.status).toBe(200);
    expect(unstamped.body.invoice.status).toBe('paid');
    expect(unstamped.body.invoice.sent_at).toBe('2026-05-02T08:00:00.000Z');
    expect(db.tables.invoices.find((row) => row.id === INVOICE_PAID_UNSTAMPED_ID).status).toBe('paid');
  });

  it('lists invoices filtered by status=sent and returns sent_at', async () => {
    const { app } = setup({ seed: seedWithInvoices() });
    const sent = await request(app)
      .get('/api/admin/billing/invoices')
      .query({ status: 'sent' })
      .set('x-admin-key', PERSONAL_KEY);
    expect(sent.status).toBe(200);
    expect(sent.body.rows).toHaveLength(1);
    expect(sent.body.rows[0].id).toBe(INVOICE_SENT_ID);
    expect(sent.body.rows[0].status).toBe('sent');
    expect(sent.body.rows[0].sent_at).toBe('2026-03-20T12:00:00.000Z');

    const badStatus = await request(app)
      .get('/api/admin/billing/invoices')
      .query({ status: 'draft' })
      .set('x-admin-key', PERSONAL_KEY);
    expect(badStatus.status).toBe(400);
    expect(badStatus.body).toEqual({ ok: false, error: 'invalid_invoice_status' });

    const ledger = await request(app)
      .get(`/api/admin/billing/people/${PERSON_ID}/ledger`)
      .set('x-admin-key', PERSONAL_KEY);
    expect(ledger.status).toBe(200);
    const sentRow = ledger.body.invoices.find((row) => row.id === INVOICE_SENT_ID);
    expect(sentRow.status).toBe('sent');
    expect(sentRow.sent_at).toBe('2026-03-20T12:00:00.000Z');
  });

  it('allows front_desk to mark an invoice sent', async () => {
    const { app } = setup({ role: 'front_desk', seed: seedWithInvoices() });
    const res = await request(app)
      .post(`/api/admin/billing/invoices/${INVOICE_ISSUED_ID}/mark-sent`)
      .set('x-admin-key', PERSONAL_KEY)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.invoice.status).toBe('sent');
    expect(res.body.invoice.sent_at).toEqual(expect.any(String));
  });
});
