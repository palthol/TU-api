import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireAdmin } from '../../lib/requireAdmin.js';
import { registerAdminBillingRoutes } from './billing.js';

const ADMIN_KEY = 'api-test-002-admin-key';
const PARTICIPANT_ID = '22222222-2222-4222-8222-222222222222';
const PLAN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SUBSCRIPTION_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function createApp(supabase) {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use(requireAdmin);
  registerAdminBillingRoutes(router, { supabase });
  app.use('/api/admin', router);
  return app;
}

function auth(req) {
  return req.set('x-admin-key', ADMIN_KEY);
}

function createSupabase({
  rpcResult,
  plan = { billing_cadence: 'monthly', price_cents: 10000 },
  planError = null,
} = {}) {
  return {
    from: vi.fn((table) => {
      if (table !== 'plan_definitions') throw new Error(`unexpected table query: ${table}`);
      const builder = {
        select: vi.fn(() => builder),
        eq: vi.fn(() => builder),
        maybeSingle: vi.fn(async () => ({ data: plan, error: planError })),
      };
      return builder;
    }),
    rpc: vi.fn(async () => rpcResult ?? { data: null, error: null }),
  };
}

const validBody = {
  participant_id: PARTICIPANT_ID,
  plan_definition_id: PLAN_ID,
};

describe('POST /api/admin/billing/subscriptions', () => {
  let previousAdminKey;

  beforeEach(() => {
    previousAdminKey = process.env.ADMIN_API_KEY;
    process.env.ADMIN_API_KEY = ADMIN_KEY;
  });

  afterEach(() => {
    if (previousAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = previousAdminKey;
  });

  it('rejects missing and wrong admin keys', async () => {
    const supabase = createSupabase();
    const app = createApp(supabase);

    const missing = await request(app).post('/api/admin/billing/subscriptions').send(validBody);
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ ok: false, error: 'unauthorized' });

    const wrong = await request(app)
      .post('/api/admin/billing/subscriptions')
      .set('x-admin-key', 'nope')
      .send(validBody);
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ ok: false, error: 'unauthorized' });
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('returns supabase_not_configured when client is missing', async () => {
    const res = await auth(request(createApp(null)).post('/api/admin/billing/subscriptions').send(validBody));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'supabase_not_configured' });
  });

  it('rejects missing required ids', async () => {
    const supabase = createSupabase();
    const app = createApp(supabase);

    const noParticipant = await auth(request(app).post('/api/admin/billing/subscriptions').send({ plan_definition_id: PLAN_ID }));
    expect(noParticipant.status).toBe(400);
    expect(noParticipant.body).toEqual({ ok: false, error: 'participant_id_required' });

    const noPlan = await auth(request(app).post('/api/admin/billing/subscriptions').send({ participant_id: PARTICIPANT_ID }));
    expect(noPlan.status).toBe(400);
    expect(noPlan.body).toEqual({ ok: false, error: 'plan_definition_id_required' });

    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('rejects invalid optional field types', async () => {
    const supabase = createSupabase();
    const app = createApp(supabase);

    const cases = [
      [{ ...validBody, starts_at: 20260601 }, 'invalid_starts_at'],
      [{ ...validBody, ends_at: 20260630 }, 'invalid_ends_at'],
      [{ ...validBody, account_id: 123 }, 'invalid_account_id'],
      [{ ...validBody, create_initial_charge: 'true' }, 'invalid_create_initial_charge'],
      [{ ...validBody, notes: { text: 'nope' } }, 'invalid_notes'],
    ];

    for (const [body, error] of cases) {
      const res = await auth(request(app).post('/api/admin/billing/subscriptions').send(body));
      expect(res.status, error).toBe(400);
      expect(res.body, error).toEqual({ ok: false, error });
    }

    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('returns a stable key when the RPC fails with raw database text', async () => {
    const supabase = createSupabase({
      rpcResult: { data: null, error: { message: 'participant not found' } },
    });
    const res = await auth(request(createApp(supabase)).post('/api/admin/billing/subscriptions').send(validBody));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'internal_error' });
    expect(supabase.rpc).toHaveBeenCalledWith(
      'create_subscription',
      expect.objectContaining({
        p_participant_id: PARTICIPANT_ID,
        p_plan_definition_id: PLAN_ID,
        p_create_initial_charge: true,
        p_created_by: 'admin_api',
      }),
    );
  });

  it('defaults paid monthly enrollment to initial-charge generation', async () => {
    const supabase = createSupabase({
      rpcResult: {
        data: {
          subscription_id: SUBSCRIPTION_ID,
          account_id: ACCOUNT_ID,
          participant_id: PARTICIPANT_ID,
          plan_definition_id: PLAN_ID,
          initial_charge_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        },
        error: null,
      },
    });

    const res = await auth(request(createApp(supabase)).post('/api/admin/billing/subscriptions').send(validBody));

    expect(res.status).toBe(200);
    expect(supabase.rpc).toHaveBeenCalledWith(
      'create_subscription',
      expect.objectContaining({ p_create_initial_charge: true }),
    );
  });

  it.each([
    [{ billing_cadence: 'monthly', price_cents: 0 }, false, 'free monthly'],
    [{ billing_cadence: 'contract', price_cents: 13500 }, false, 'non-monthly'],
  ])('does not default %s plans to an initial charge', async (plan, expected, _label) => {
    const supabase = createSupabase({
      plan,
      rpcResult: {
        data: {
          subscription_id: SUBSCRIPTION_ID,
          account_id: ACCOUNT_ID,
          participant_id: PARTICIPANT_ID,
          plan_definition_id: PLAN_ID,
          initial_charge_id: null,
          automatic_billing_starts_at: null,
        },
        error: null,
      },
    });

    const res = await auth(request(createApp(supabase)).post('/api/admin/billing/subscriptions').send(validBody));

    expect(res.status).toBe(200);
    expect(supabase.rpc).toHaveBeenCalledWith(
      'create_subscription',
      expect.objectContaining({ p_create_initial_charge: expected }),
    );
  });

  it('creates a subscription through the isolated RPC fixture', async () => {
    const supabase = createSupabase({
      rpcResult: {
        data: {
          subscription_id: SUBSCRIPTION_ID,
          account_id: ACCOUNT_ID,
          participant_id: PARTICIPANT_ID,
          plan_definition_id: PLAN_ID,
          initial_charge_id: null,
          automatic_billing_starts_at: '2026-11-01',
          next_charge_date: '2026-11-01',
        },
        error: null,
      },
    });

    const res = await auth(
      request(createApp(supabase))
        .post('/api/admin/billing/subscriptions')
        .send({
          ...validBody,
          starts_at: '2026-10-01',
          ends_at: '2026-12-01',
          account_id: ACCOUNT_ID,
          create_initial_charge: false,
          notes: 'trial',
          created_by: 'front-desk',
        }),
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      subscription_id: SUBSCRIPTION_ID,
      account_id: ACCOUNT_ID,
      participant_id: PARTICIPANT_ID,
      plan_definition_id: PLAN_ID,
      initial_charge_id: null,
      automatic_billing_starts_at: '2026-11-01',
      next_charge_date: '2026-11-01',
    });
    expect(supabase.rpc).toHaveBeenCalledWith('create_subscription', {
      p_participant_id: PARTICIPANT_ID,
      p_plan_definition_id: PLAN_ID,
      p_starts_at: '2026-10-01',
      p_ends_at: '2026-12-01',
      p_account_id: ACCOUNT_ID,
      p_create_initial_charge: false,
      p_notes: 'trial',
      p_created_by: 'front-desk',
    });
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it('accepts plan_id / start_date aliases and returns 409 when already enrolled', async () => {
    const supabase = createSupabase({
      rpcResult: { data: null, error: { message: 'overlapping_active_subscription' } },
    });
    const res = await auth(
      request(createApp(supabase))
        .post('/api/admin/billing/subscriptions')
        .send({
          participant_id: PARTICIPANT_ID,
          plan_id: PLAN_ID,
          start_date: '2026-11-01',
          create_initial_charge: false,
        }),
    );
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'overlapping_active_subscription' });
    expect(supabase.rpc).toHaveBeenCalledWith(
      'create_subscription',
      expect.objectContaining({
        p_participant_id: PARTICIPANT_ID,
        p_plan_definition_id: PLAN_ID,
        p_starts_at: '2026-11-01',
        p_create_initial_charge: false,
      }),
    );
  });
});

describe('POST /api/admin/billing/per-class/upgrade-to-monthly', () => {
  const OLD_SUBSCRIPTION_ID = '11111111-1111-4111-8111-111111111111';
  const INITIAL_CHARGE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  let previousAdminKey;

  beforeEach(() => {
    previousAdminKey = process.env.ADMIN_API_KEY;
    process.env.ADMIN_API_KEY = ADMIN_KEY;
  });

  afterEach(() => {
    if (previousAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = previousAdminKey;
  });

  it('returns the persisted automatic billing anchor from the conversion RPC', async () => {
    const supabase = {
      from: vi.fn(() => {
        throw new Error('upgrade-to-monthly must not query tables');
      }),
      rpc: vi.fn(async () => ({
        data: [
          {
            old_subscription_id: OLD_SUBSCRIPTION_ID,
            new_subscription_id: SUBSCRIPTION_ID,
            initial_charge_id: INITIAL_CHARGE_ID,
            automatic_billing_starts_at: '2026-10-01',
          },
        ],
        error: null,
      })),
    };

    const res = await auth(
      request(createApp(supabase))
        .post('/api/admin/billing/per-class/upgrade-to-monthly')
        .send({
          participant_id: PARTICIPANT_ID,
          new_plan_definition_id: PLAN_ID,
          effective_date: '2026-09-21',
          create_initial_charge: true,
          notes: 'convert',
          conversion_policy: 'no_credit',
        }),
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      old_subscription_id: OLD_SUBSCRIPTION_ID,
      new_subscription_id: SUBSCRIPTION_ID,
      initial_charge_id: INITIAL_CHARGE_ID,
      automatic_billing_starts_at: '2026-10-01',
    });
    expect(supabase.rpc).toHaveBeenCalledWith('upgrade_per_class_to_monthly', {
      p_participant_id: PARTICIPANT_ID,
      p_new_plan_definition_id: PLAN_ID,
      p_effective_date: '2026-09-21',
      p_create_initial_charge: true,
      p_notes: 'convert',
      p_conversion_policy: 'no_credit',
    });
    expect(supabase.from).not.toHaveBeenCalled();
  });
});
