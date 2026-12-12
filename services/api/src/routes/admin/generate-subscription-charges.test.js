import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequireAdmin, requireAdmin } from '../../lib/requireAdmin.js';
import { AUTH_METHOD } from '../../lib/staffAuth.js';
import { registerAdminBillingRoutes } from './billing.js';

const SHARED_KEY = 'test-admin-key-subscription-charges';
const PERSONAL_KEY = 'test-personal-key-subscription-charges';
const CHARGE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ACCOUNT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SUBSCRIPTION_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../supabase/migrations/20261201234420_subscription_recurring_billing.sql',
);

function staffFor(role) {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    email: `${role}@example.com`,
    displayName: role,
    role,
    authMethod: AUTH_METHOD.STAFF_KEY,
    actorLabel: `staff:${role}`,
  };
}

function createApp(supabase, { lookupStaff } = {}) {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use(lookupStaff ? createRequireAdmin({ lookupStaff }) : requireAdmin);
  registerAdminBillingRoutes(router, { supabase });
  app.use('/api/admin', router);
  return app;
}

function createSupabase({ rpcResult, rpcImpl } = {}) {
  return {
    from: vi.fn(() => {
      throw new Error('generate-subscription-charges tests must not query tables');
    }),
    rpc: rpcImpl ?? vi.fn(async (name) => {
      if (name !== 'generate_subscription_charges') {
        throw new Error(`unexpected rpc ${name}`);
      }
      return rpcResult ?? { data: [], error: null };
    }),
  };
}

describe('POST /api/admin/billing/generate-subscription-charges', () => {
  let previousAdminKey;

  beforeEach(() => {
    previousAdminKey = process.env.ADMIN_API_KEY;
    process.env.ADMIN_API_KEY = SHARED_KEY;
  });

  afterEach(() => {
    if (previousAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = previousAdminKey;
  });

  it('rejects missing and wrong admin keys', async () => {
    const supabase = createSupabase();
    const app = createApp(supabase);

    const missing = await request(app).post('/api/admin/billing/generate-subscription-charges');
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ ok: false, error: 'unauthorized' });

    const wrong = await request(app)
      .post('/api/admin/billing/generate-subscription-charges')
      .set('x-admin-key', 'nope');
    expect(wrong.status).toBe(401);
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('returns supabase_not_configured when the client is missing', async () => {
    const res = await request(createApp(null))
      .post('/api/admin/billing/generate-subscription-charges')
      .set('x-admin-key', SHARED_KEY)
      .send({ dry_run: true });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'supabase_not_configured' });
  });

  it.each(['owner', 'finance'])('allows %s to dry-run the generator', async (role) => {
    const rows = [
      {
        charge_id: null,
        account_id: ACCOUNT_ID,
        subscription_id: SUBSCRIPTION_ID,
        amount_cents: 10000,
        coverage_start: '2036-02-01',
        coverage_end: '2036-02-29',
        due_at: '2036-02-01',
        period_start: '2036-02-01',
        dry_run: true,
      },
    ];
    const supabase = createSupabase({ rpcResult: { data: rows, error: null } });
    const app = createApp(supabase, {
      lookupStaff: async (key) => (key === PERSONAL_KEY ? staffFor(role) : null),
    });
    const res = await request(app)
      .post('/api/admin/billing/generate-subscription-charges')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ dry_run: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      ran_at: expect.any(String),
      dry_run: true,
      created: 0,
      would_create: 1,
      charge_ids: [],
      charges: rows,
    });
    expect(supabase.rpc).toHaveBeenCalledWith('generate_subscription_charges', { p_dry_run: true });
  });

  it('forbids front_desk from running the generator', async () => {
    const supabase = createSupabase();
    const app = createApp(supabase, {
      lookupStaff: async (key) => (key === PERSONAL_KEY ? staffFor('front_desk') : null),
    });
    const res = await request(app)
      .post('/api/admin/billing/generate-subscription-charges')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ dry_run: true });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: 'forbidden' });
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('applies charges when dry_run is omitted', async () => {
    const rows = [
      {
        charge_id: CHARGE_ID,
        account_id: ACCOUNT_ID,
        subscription_id: SUBSCRIPTION_ID,
        amount_cents: 10000,
        dry_run: false,
      },
    ];
    const supabase = createSupabase({ rpcResult: { data: rows, error: null } });
    const res = await request(createApp(supabase))
      .post('/api/admin/billing/generate-subscription-charges')
      .set('x-admin-key', SHARED_KEY)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      ran_at: expect.any(String),
      dry_run: false,
      created: 1,
      would_create: 0,
      charge_ids: [CHARGE_ID],
      charges: rows,
    });
    expect(supabase.rpc).toHaveBeenCalledWith('generate_subscription_charges', { p_dry_run: false });
  });

  it('treats a second apply as created 0 when the RPC is idempotent', async () => {
    const supabase = createSupabase({
      rpcImpl: vi
        .fn()
        .mockResolvedValueOnce({ data: [{ charge_id: CHARGE_ID, dry_run: false }], error: null })
        .mockResolvedValueOnce({ data: [], error: null }),
    });
    const app = createApp(supabase);

    const first = await request(app)
      .post('/api/admin/billing/generate-subscription-charges')
      .set('x-admin-key', SHARED_KEY)
      .send({ dry_run: false });
    expect(first.body.created).toBe(1);

    const second = await request(app)
      .post('/api/admin/billing/generate-subscription-charges')
      .set('x-admin-key', SHARED_KEY)
      .send({ dry_run: false });
    expect(second.status).toBe(200);
    expect(second.body).toEqual({
      ok: true,
      ran_at: expect.any(String),
      dry_run: false,
      created: 0,
      would_create: 0,
      charge_ids: [],
      charges: [],
    });
  });

  it('rejects an invalid dry_run flag', async () => {
    const supabase = createSupabase();
    const res = await request(createApp(supabase))
      .post('/api/admin/billing/generate-subscription-charges')
      .set('x-admin-key', SHARED_KEY)
      .send({ dry_run: 'maybe' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, error: 'invalid_dry_run' });
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('documents the migration generator, unique period index, and dry_run', () => {
    const sql = readFileSync(MIGRATION, 'utf8');
    expect(sql).toMatch(/create unique index if not exists uq_charges_subscription_period/);
    expect(sql).toMatch(/on public\.charges \(subscription_id, period_start\)/);
    expect(sql).toMatch(/create or replace function public\.generate_subscription_charges/);
    expect(sql).toMatch(/p_dry_run boolean default false/);
    expect(sql).toMatch(/pg_cron/);
    expect(sql).toMatch(/America\/New_York/);
  });

  it('documents anniversary billing_day on the follow-up generator migration', () => {
    const sql = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        '../../../../../supabase/migrations/20261211200000_subscription_anniversary_billing.sql',
      ),
      'utf8',
    );
    expect(sql).toMatch(/add column if not exists billing_day smallint/);
    expect(sql).toMatch(/billing_day is null or \(billing_day >= 1 and billing_day <= 31\)/);
    expect(sql).toMatch(/private\.subscription_anniversary_in_month/);
    expect(sql).toMatch(/s\.billing_day/);
    expect(sql).toMatch(/on conflict \(subscription_id, period_start\) do nothing/);
  });
});
