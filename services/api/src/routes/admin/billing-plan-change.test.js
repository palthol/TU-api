import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequireAdmin, requireAdmin } from '../../lib/requireAdmin.js';
import { AUTH_METHOD } from '../../lib/staffAuth.js';
import { registerAdminBillingRoutes } from './billing.js';

const SHARED_KEY = 'plan-change-shared-admin-key';
const PERSONAL_KEY = 'plan-change-personal-key';
const PERSON_ID = '11111111-1111-4111-8111-111111111111';
const SUBSCRIPTION_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';
const CURRENT_PLAN_ID = '55555555-5555-4555-8555-555555555555';
const NEW_PLAN_ID = '66666666-6666-4666-8666-666666666666';

const successResult = {
  old_subscription_id: SUBSCRIPTION_ID,
  new_subscription_id: SUBSCRIPTION_ID,
  account_id: ACCOUNT_ID,
  participant_id: PERSON_ID,
  plan_definition_id: NEW_PLAN_ID,
  current_plan_definition_id: CURRENT_PLAN_ID,
  pending_plan_definition_id: NEW_PLAN_ID,
  effective_date: '2026-12-01',
  takes_effect_on: '2027-01-01',
  next_charge_date: '2027-01-01',
  initial_charge_id: null,
  automatic_billing_starts_at: '2027-01-01',
};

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

function createSupabase(rpcResult) {
  const inserted = { charges: [] };
  return {
    inserted,
    from: vi.fn((table) => {
      if (table === 'charges') {
        return {
          insert: vi.fn((row) => {
            inserted.charges.push(row);
            throw new Error('plan change must not insert charges');
          }),
        };
      }
      throw new Error(`unexpected table query: ${table}`);
    }),
    rpc: vi.fn(async (name) => {
      if (name !== 'change_subscription_plan_no_charge') {
        throw new Error(`unexpected rpc ${name}`);
      }
      return rpcResult ?? { data: successResult, error: null };
    }),
  };
}

describe('POST /api/admin/billing/subscription-plan-change', () => {
  const originalAdminKey = process.env.ADMIN_API_KEY;

  beforeEach(() => {
    process.env.ADMIN_API_KEY = SHARED_KEY;
  });

  afterEach(() => {
    if (originalAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = originalAdminKey;
  });

  it('rejects missing and wrong admin keys', async () => {
    const supabase = createSupabase();
    const app = createApp(supabase);

    const missing = await request(app)
      .post('/api/admin/billing/subscription-plan-change')
      .send({ person_id: PERSON_ID, plan_id: NEW_PLAN_ID });
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ ok: false, error: 'unauthorized' });

    const wrong = await request(app)
      .post('/api/admin/billing/subscription-plan-change')
      .set('x-admin-key', 'nope')
      .send({ person_id: PERSON_ID, plan_id: NEW_PLAN_ID });
    expect(wrong.status).toBe(401);
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('returns supabase_not_configured when the client is missing', async () => {
    const res = await request(createApp(null))
      .post('/api/admin/billing/subscription-plan-change')
      .set('x-admin-key', SHARED_KEY)
      .send({ person_id: PERSON_ID, plan_id: NEW_PLAN_ID });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'supabase_not_configured' });
  });

  it.each(['owner', 'finance', 'front_desk'])('allows %s to change plans', async (role) => {
    const supabase = createSupabase();
    const app = createApp(supabase, {
      lookupStaff: async (key) => (key === PERSONAL_KEY ? staffFor(role) : null),
    });
    const res = await request(app)
      .post('/api/admin/billing/subscription-plan-change')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ person_id: PERSON_ID, plan_id: NEW_PLAN_ID, effective_date: '2026-12-01' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.initial_charge_id).toBeNull();
    expect(supabase.rpc).toHaveBeenCalledOnce();
  });

  it('keeps subscription-upgrade owner/finance-only while plan-change allows front_desk', async () => {
    const supabase = createSupabase();
    supabase.rpc = vi.fn(async (name) => {
      if (name === 'upgrade_subscription_prorated') {
        return { data: 'proration-id', error: null };
      }
      if (name === 'change_subscription_plan_no_charge') {
        return { data: successResult, error: null };
      }
      throw new Error(`unexpected rpc ${name}`);
    });
    const app = createApp(supabase, {
      lookupStaff: async (key) => (key === PERSONAL_KEY ? staffFor('front_desk') : null),
    });

    const upgrade = await request(app)
      .post('/api/admin/billing/subscription-upgrade')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ subscription_id: SUBSCRIPTION_ID, new_plan_definition_id: NEW_PLAN_ID });
    expect(upgrade.status).toBe(403);
    expect(upgrade.body).toEqual({ ok: false, error: 'forbidden' });

    const change = await request(app)
      .post('/api/admin/billing/subscription-plan-change')
      .set('x-admin-key', PERSONAL_KEY)
      .send({ subscription_id: SUBSCRIPTION_ID, plan_id: NEW_PLAN_ID });
    expect(change.status).toBe(200);
    expect(supabase.rpc.mock.calls.map((call) => call[0])).toEqual([
      'change_subscription_plan_no_charge',
    ]);
  });

  it('rejects missing identifiers, both identifiers, and invalid fields', async () => {
    const supabase = createSupabase();
    const app = createApp(supabase);
    const auth = (body) =>
      request(app)
        .post('/api/admin/billing/subscription-plan-change')
        .set('x-admin-key', SHARED_KEY)
        .send(body);

    const neither = await auth({ plan_id: NEW_PLAN_ID });
    expect(neither.status).toBe(400);
    expect(neither.body).toEqual({ ok: false, error: 'subscription_or_person_id_required' });

    const both = await auth({
      subscription_id: SUBSCRIPTION_ID,
      person_id: PERSON_ID,
      plan_id: NEW_PLAN_ID,
    });
    expect(both.status).toBe(400);
    expect(both.body).toEqual({ ok: false, error: 'subscription_xor_person_id' });

    const noPlan = await auth({ person_id: PERSON_ID });
    expect(noPlan.status).toBe(400);
    expect(noPlan.body).toEqual({ ok: false, error: 'plan_id_required' });

    const badDate = await auth({
      person_id: PERSON_ID,
      plan_id: NEW_PLAN_ID,
      effective_date: '12/01/2026',
    });
    expect(badDate.status).toBe(400);
    expect(badDate.body).toEqual({ ok: false, error: 'invalid_effective_date' });

    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('changes plan by person_id without creating a charge or calling prorated upgrade', async () => {
    const supabase = createSupabase();
    const app = createApp(supabase);
    const res = await request(app)
      .post('/api/admin/billing/subscription-plan-change')
      .set('x-admin-key', SHARED_KEY)
      .send({
        person_id: PERSON_ID,
        plan_id: NEW_PLAN_ID,
        effective_date: '2026-12-01',
        notes: 'move to core',
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      old_subscription_id: SUBSCRIPTION_ID,
      new_subscription_id: SUBSCRIPTION_ID,
      account_id: ACCOUNT_ID,
      participant_id: PERSON_ID,
      plan_definition_id: NEW_PLAN_ID,
      current_plan_definition_id: CURRENT_PLAN_ID,
      pending_plan_definition_id: NEW_PLAN_ID,
      effective_date: '2026-12-01',
      takes_effect_on: '2027-01-01',
      next_charge_date: '2027-01-01',
      initial_charge_id: null,
      automatic_billing_starts_at: '2027-01-01',
    });
    expect(supabase.rpc).toHaveBeenCalledWith('change_subscription_plan_no_charge', {
      p_subscription_id: null,
      p_participant_id: PERSON_ID,
      p_new_plan_definition_id: NEW_PLAN_ID,
      p_effective_date: '2026-12-01',
      p_notes: 'move to core',
      p_created_by: 'legacy_shared_key',
    });
    expect(supabase.from).not.toHaveBeenCalled();
    expect(supabase.inserted.charges).toEqual([]);
    expect(JSON.stringify(supabase.rpc.mock.calls)).not.toContain('upgrade_subscription_prorated');
    expect(JSON.stringify(supabase.rpc.mock.calls)).not.toContain('create_subscription');
  });

  it('accepts subscription_id and participant_id / plan_definition_id aliases', async () => {
    const supabase = createSupabase();
    const app = createApp(supabase);
    const res = await request(app)
      .post('/api/admin/billing/subscription-plan-change')
      .set('x-admin-key', SHARED_KEY)
      .send({
        subscription_id: SUBSCRIPTION_ID,
        plan_definition_id: NEW_PLAN_ID,
      });
    expect(res.status).toBe(200);
    expect(supabase.rpc).toHaveBeenCalledWith(
      'change_subscription_plan_no_charge',
      expect.objectContaining({
        p_subscription_id: SUBSCRIPTION_ID,
        p_participant_id: null,
        p_new_plan_definition_id: NEW_PLAN_ID,
        p_effective_date: null,
      }),
    );
  });

  it('accepts person_id as an alias of participant_id', async () => {
    const supabase = createSupabase();
    const app = createApp(supabase);
    const res = await request(app)
      .post('/api/admin/billing/subscription-plan-change')
      .set('x-admin-key', SHARED_KEY)
      .send({
        participant_id: PERSON_ID,
        new_plan_definition_id: NEW_PLAN_ID,
        effective_date: '2026-12-01',
      });
    expect(res.status).toBe(200);
    expect(supabase.rpc).toHaveBeenCalledWith(
      'change_subscription_plan_no_charge',
      expect.objectContaining({
        p_subscription_id: null,
        p_participant_id: PERSON_ID,
        p_new_plan_definition_id: NEW_PLAN_ID,
      }),
    );
  });

  it.each([
    ['same_plan', 400],
    ['inactive_plan', 400],
    ['no_active_subscription', 404],
    ['plan_not_found', 404],
    ['subscription_not_found', 404],
  ])('maps %s to HTTP %s', async (error, status) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const supabase = createSupabase({ data: null, error: { message: error } });
    const app = createApp(supabase);
    const res = await request(app)
      .post('/api/admin/billing/subscription-plan-change')
      .set('x-admin-key', SHARED_KEY)
      .send({ person_id: PERSON_ID, plan_id: NEW_PLAN_ID });
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ ok: false, error });
    expect(supabase.inserted.charges).toEqual([]);
  });
});
