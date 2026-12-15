import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireAdmin } from '../../lib/requireAdmin.js';
import { createRequireAdminOrCron } from '../../lib/requireAdminOrCron.js';
import { notifySubscriptionAutocharge } from '../../lib/subscriptionAutocharge.js';
import { registerAdminBillingCronRoutes } from './billing.js';

vi.mock('../../lib/subscriptionAutocharge.js', async () => {
  const actual = await vi.importActual('../../lib/subscriptionAutocharge.js');
  return {
    ...actual,
    notifySubscriptionAutocharge: vi.fn(async () => ({ posted: false, skipped: true })),
  };
});

const ADMIN_KEY = 'test-admin-key-autocharge';
const CRON_SECRET = 'test-cron-secret-autocharge';
const CHARGE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ACCOUNT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SUBSCRIPTION_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const GENERATOR_MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../supabase/migrations/20261201234420_subscription_recurring_billing.sql',
);
const WORKER_SOURCE = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../workers/billing-cron/src/index.js',
);
const WRANGLER = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../workers/billing-cron/wrangler.jsonc',
);

function createApp(supabase) {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use(createRequireAdminOrCron(requireAdmin));
  registerAdminBillingCronRoutes(router, { supabase });
  app.use('/api/admin', router);
  return app;
}

function createSupabase({ rpcResult, rpcImpl } = {}) {
  return {
    from: vi.fn(() => {
      throw new Error('autocharge-subscriptions tests must not query tables');
    }),
    rpc: rpcImpl ?? vi.fn(async (name) => {
      if (name !== 'generate_subscription_charges') {
        throw new Error(`unexpected rpc ${name}`);
      }
      return rpcResult ?? { data: [], error: null };
    }),
  };
}

describe('POST /api/admin/billing/autocharge-subscriptions', () => {
  let previousAdminKey;
  let previousCronSecret;
  let previousFlag;

  beforeEach(() => {
    previousAdminKey = process.env.ADMIN_API_KEY;
    previousCronSecret = process.env.CRON_SECRET;
    previousFlag = process.env.SUBSCRIPTION_AUTOCHARGE_ENABLED;
    process.env.ADMIN_API_KEY = ADMIN_KEY;
    process.env.CRON_SECRET = CRON_SECRET;
    delete process.env.SUBSCRIPTION_AUTOCHARGE_ENABLED;
    notifySubscriptionAutocharge.mockReset();
    notifySubscriptionAutocharge.mockResolvedValue({ posted: false, skipped: true });
  });

  afterEach(() => {
    if (previousAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = previousAdminKey;
    if (previousCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousCronSecret;
    if (previousFlag === undefined) delete process.env.SUBSCRIPTION_AUTOCHARGE_ENABLED;
    else process.env.SUBSCRIPTION_AUTOCHARGE_ENABLED = previousFlag;
  });

  it('rejects missing and wrong secrets without calling the generator', async () => {
    process.env.SUBSCRIPTION_AUTOCHARGE_ENABLED = 'true';
    const supabase = createSupabase();
    const app = createApp(supabase);

    const missing = await request(app).post('/api/admin/billing/autocharge-subscriptions');
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ ok: false, error: 'unauthorized' });

    const wrongCron = await request(app)
      .post('/api/admin/billing/autocharge-subscriptions')
      .set('x-cron-secret', 'not-the-secret');
    expect(wrongCron.status).toBe(401);
    expect(wrongCron.body).toEqual({ ok: false, error: 'unauthorized' });

    const wrongAdmin = await request(app)
      .post('/api/admin/billing/autocharge-subscriptions')
      .set('x-admin-key', 'nope');
    expect(wrongAdmin.status).toBe(401);

    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('returns a disabled no-op when the flag is unset and creates nothing', async () => {
    const supabase = createSupabase({
      rpcResult: { data: [{ charge_id: CHARGE_ID, amount_cents: 10000 }], error: null },
    });
    const res = await request(createApp(supabase))
      .post('/api/admin/billing/autocharge-subscriptions')
      .set('x-cron-secret', CRON_SECRET)
      .send({ dry_run: false });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      disabled: true,
      ran_at: expect.any(String),
      dry_run: false,
      created: 0,
      would_create: 0,
      charge_ids: [],
      charges: [],
      total_cents: 0,
    });
    expect(supabase.rpc).not.toHaveBeenCalled();
    expect(notifySubscriptionAutocharge).not.toHaveBeenCalled();
  });

  it('dry-runs without writing when the flag is on', async () => {
    process.env.SUBSCRIPTION_AUTOCHARGE_ENABLED = 'true';
    const rows = [
      {
        charge_id: null,
        account_id: ACCOUNT_ID,
        subscription_id: SUBSCRIPTION_ID,
        amount_cents: 10000,
        period_start: '2036-02-01',
        dry_run: true,
      },
    ];
    const supabase = createSupabase({ rpcResult: { data: rows, error: null } });
    const res = await request(createApp(supabase))
      .post('/api/admin/billing/autocharge-subscriptions')
      .set('x-cron-secret', CRON_SECRET)
      .send({ dry_run: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      disabled: false,
      ran_at: expect.any(String),
      dry_run: true,
      created: 0,
      would_create: 1,
      charge_ids: [],
      charges: rows,
      total_cents: 10000,
    });
    expect(supabase.rpc).toHaveBeenCalledWith('generate_subscription_charges', { p_dry_run: true });
    expect(notifySubscriptionAutocharge).not.toHaveBeenCalled();
  });

  it('treats a second apply as created 0 when the RPC is idempotent', async () => {
    process.env.SUBSCRIPTION_AUTOCHARGE_ENABLED = 'true';
    const supabase = createSupabase({
      rpcImpl: vi
        .fn()
        .mockResolvedValueOnce({
          data: [{ charge_id: CHARGE_ID, amount_cents: 10000, dry_run: false }],
          error: null,
        })
        .mockResolvedValueOnce({ data: [], error: null }),
    });
    const app = createApp(supabase);

    const first = await request(app)
      .post('/api/admin/billing/autocharge-subscriptions')
      .set('x-cron-secret', CRON_SECRET)
      .send({ dry_run: false });
    expect(first.status).toBe(200);
    expect(first.body.created).toBe(1);
    expect(first.body.total_cents).toBe(10000);
    expect(first.body.disabled).toBe(false);
    expect(notifySubscriptionAutocharge).toHaveBeenCalledTimes(1);

    const second = await request(app)
      .post('/api/admin/billing/autocharge-subscriptions')
      .set('x-cron-secret', CRON_SECRET)
      .send({ dry_run: false });
    expect(second.status).toBe(200);
    expect(second.body).toEqual({
      ok: true,
      disabled: false,
      ran_at: expect.any(String),
      dry_run: false,
      created: 0,
      would_create: 0,
      charge_ids: [],
      charges: [],
      total_cents: 0,
    });
    expect(supabase.rpc).toHaveBeenCalledTimes(2);
    expect(supabase.rpc).toHaveBeenNthCalledWith(1, 'generate_subscription_charges', {
      p_dry_run: false,
    });
    expect(supabase.rpc).toHaveBeenNthCalledWith(2, 'generate_subscription_charges', {
      p_dry_run: false,
    });
  });

  it('documents unique (subscription_id, period_start) and the Worker schedule', () => {
    const sql = readFileSync(GENERATOR_MIGRATION, 'utf8');
    expect(sql).toMatch(/create unique index if not exists uq_charges_subscription_period/);
    expect(sql).toMatch(/on public\.charges \(subscription_id, period_start\)/);
    expect(sql).toMatch(/create or replace function public\.generate_subscription_charges/);
    expect(sql).toMatch(/p_dry_run boolean default false/);

    const worker = readFileSync(WORKER_SOURCE, 'utf8');
    expect(worker).toContain('/api/admin/billing/autocharge-subscriptions');
    expect(worker).toContain('x-cron-secret');
    expect(worker).not.toContain('/api/admin/billing/generate-monthly-charges');

    const wrangler = readFileSync(WRANGLER, 'utf8');
    expect(wrangler).toMatch(/"0 12 \* \* \*"/);
  });
});
