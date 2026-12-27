import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequireAdmin } from '../../lib/requireAdmin.js';
import { AUTH_METHOD } from '../../lib/staffAuth.js';
import { createAdminSchedulingV2Router } from './index.js';

const ADMIN_KEY = 'test-admin-key-credits';
const PAT = 'cccccccc-3333-4333-8333-333333333331';
const SESSION_ID = 'aaaaaaaa-1111-4111-8111-111111111111';

const financeStaff = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'finance@example.com',
  displayName: 'Finance',
  role: 'finance',
  authMethod: AUTH_METHOD.STAFF_KEY,
  actorLabel: 'staff:11111111-1111-4111-8111-111111111111',
};

const deskStaff = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'desk@example.com',
  displayName: 'Desk',
  role: 'front_desk',
  authMethod: AUTH_METHOD.STAFF_KEY,
  actorLabel: 'staff:22222222-2222-4222-8222-222222222222',
};

function limitedBalance(overrides = {}) {
  return {
    participant_id: PAT,
    week_start: '2026-12-14',
    kind: 'weekday',
    mode: 'limited',
    weekly_limit: 1,
    adjustments: 0,
    held: 0,
    consumed: 0,
    spent: 0,
    remaining: 1,
    entitlement_id: 'bbbbbbbb-2222-4222-8222-222222222222',
    applies_to: 'weekday',
    access_override: false,
    ...overrides,
  };
}

function createCreditsFixture() {
  const rpcCalls = [];
  let remaining = 1;

  const supabase = {
    rpc: async (name, args = {}) => {
      rpcCalls.push({ name, args });
      if (name === 'class_credit_balance') {
        if (args.p_participant_id !== PAT) {
          return { data: null, error: { message: 'participant_not_found' } };
        }
        if (args.p_session_id && args.p_session_id !== SESSION_ID) {
          return { data: null, error: { message: 'session_not_found' } };
        }
        return {
          data: limitedBalance({
            remaining,
            adjustments: remaining - 1,
            kind: args.p_session_id === SESSION_ID ? 'weekday' : 'weekday',
          }),
          error: null,
        };
      }
      if (name === 'adjust_class_credits') {
        remaining += args.p_quantity;
        return {
          data: {
            adjustment: {
              id: 'dddddddd-4444-4444-8444-444444444444',
              participant_id: args.p_participant_id,
              quantity: args.p_quantity,
              reason: args.p_reason,
              week_start: args.p_week_start ?? '2026-12-14',
              issued_at: '2026-12-15T17:00:00.000Z',
              issued_by: args.p_staff_user_id ?? null,
            },
            balance: limitedBalance({ remaining, adjustments: remaining - 1 }),
          },
          error: null,
        };
      }
      return { data: null, error: { message: `unknown_rpc:${name}` } };
    },
  };

  return { supabase, rpcCalls };
}

function createApp({ requireAdmin = createRequireAdmin(), supabase, lookupStaff }) {
  const admin =
    lookupStaff != null ? createRequireAdmin({ lookupStaff }) : requireAdmin;
  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use(admin);
  router.use('/scheduling-v2', createAdminSchedulingV2Router({ supabase }));
  app.use('/api/admin', router);
  return app;
}

function auth(req, key = ADMIN_KEY) {
  return req.set('x-admin-key', key);
}

describe('scheduling-v2 class credits', () => {
  const previousAdminKey = process.env.ADMIN_API_KEY;

  beforeEach(() => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
  });

  afterEach(() => {
    if (previousAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = previousAdminKey;
  });

  it('returns the current credit balance', async () => {
    const fixture = createCreditsFixture();
    const app = createApp({ supabase: fixture.supabase });
    const res = await auth(request(app).get(`/api/admin/scheduling-v2/participants/${PAT}/credits`));
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.credits.mode).toBe('limited');
    expect(res.body.credits.weekly_limit).toBe(1);
    expect(res.body.credits.remaining).toBe(1);
    expect(fixture.rpcCalls[0].name).toBe('class_credit_balance');
    expect(fixture.rpcCalls[0].args.p_participant_id).toBe(PAT);
  });

  it('passes session_id so open-mat vs weekday can differ', async () => {
    const fixture = createCreditsFixture();
    const app = createApp({ supabase: fixture.supabase });
    const res = await auth(
      request(app).get(
        `/api/admin/scheduling-v2/participants/${PAT}/credits?session_id=${SESSION_ID}`,
      ),
    );
    expect(res.status).toBe(200);
    expect(fixture.rpcCalls[0].args.p_session_id).toBe(SESSION_ID);
  });

  it('records a staff adjustment with reason and actor', async () => {
    const fixture = createCreditsFixture();
    const app = createApp({
      supabase: fixture.supabase,
      lookupStaff: async (key) => (key === 'desk-key' ? deskStaff : null),
    });
    const res = await auth(
      request(app)
        .post(`/api/admin/scheduling-v2/participants/${PAT}/credits/adjust`)
        .send({ quantity: 2, reason: 'makeup class' }),
      'desk-key',
    );
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.adjustment.quantity).toBe(2);
    expect(res.body.adjustment.reason).toBe('makeup class');
    expect(res.body.adjustment.issued_by).toBe(deskStaff.id);
    expect(res.body.credits.remaining).toBe(3);
    expect(fixture.rpcCalls[0].args).toMatchObject({
      p_participant_id: PAT,
      p_quantity: 2,
      p_reason: 'makeup class',
      p_staff_user_id: deskStaff.id,
    });
  });

  it('rejects a missing reason and a zero quantity', async () => {
    const fixture = createCreditsFixture();
    const app = createApp({ supabase: fixture.supabase });
    const noReason = await auth(
      request(app)
        .post(`/api/admin/scheduling-v2/participants/${PAT}/credits/adjust`)
        .send({ quantity: 1 }),
    );
    expect(noReason.status).toBe(400);
    expect(noReason.body.error).toBe('invalid_reason');
    const zero = await auth(
      request(app)
        .post(`/api/admin/scheduling-v2/participants/${PAT}/credits/adjust`)
        .send({ quantity: 0, reason: 'nope' }),
    );
    expect(zero.status).toBe(400);
    expect(zero.body.error).toBe('invalid_quantity');
    expect(fixture.rpcCalls).toEqual([]);
  });

  it('keeps finance read-only and allows front_desk writes', async () => {
    const fixture = createCreditsFixture();
    const app = createApp({
      supabase: fixture.supabase,
      lookupStaff: async (key) => {
        if (key === 'finance-key') return financeStaff;
        if (key === 'desk-key') return deskStaff;
        return null;
      },
    });
    const read = await auth(
      request(app).get(`/api/admin/scheduling-v2/participants/${PAT}/credits`),
      'finance-key',
    );
    expect(read.status).toBe(200);
    const write = await auth(
      request(app)
        .post(`/api/admin/scheduling-v2/participants/${PAT}/credits/adjust`)
        .send({ quantity: 1, reason: 'bonus' }),
      'finance-key',
    );
    expect(write.status).toBe(403);
    expect(write.body.error).toBe('forbidden');
    const desk = await auth(
      request(app)
        .post(`/api/admin/scheduling-v2/participants/${PAT}/credits/adjust`)
        .send({ quantity: -1, reason: 'desk correction' }),
      'desk-key',
    );
    expect(desk.status).toBe(200);
    expect(desk.body.credits.remaining).toBe(0);
  });
});
