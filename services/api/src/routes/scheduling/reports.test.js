import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequireAdmin } from '../../lib/requireAdmin.js';
import { AUTH_METHOD } from '../../lib/staffAuth.js';
import { createAdminSchedulingV2Router } from './index.js';

const ADMIN_KEY = 'test-admin-key-reports';
const SESSION_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const SESSION_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const PAT_1 = 'cccccccc-3333-4333-8333-333333333331';
const PAT_2 = 'cccccccc-3333-4333-8333-333333333332';

const financeStaff = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'finance@example.com',
  displayName: 'Finance',
  role: 'finance',
  authMethod: AUTH_METHOD.STAFF_KEY,
  actorLabel: 'staff:11111111-1111-4111-8111-111111111111',
};

function createReportFixture() {
  const sessions = [
    {
      id: SESSION_A,
      starts_at: '2026-12-15T00:00:00.000Z',
      ends_at: '2026-12-15T01:00:00.000Z',
      session_label: 'Gi Fundamentals',
      class_id: 'c1111111-1111-4111-8111-111111111111',
      cancelled_at: null,
    },
    {
      id: SESSION_B,
      starts_at: '2026-12-16T00:00:00.000Z',
      ends_at: '2026-12-16T01:00:00.000Z',
      session_label: 'Gi Fundamentals',
      class_id: 'c1111111-1111-4111-8111-111111111111',
      cancelled_at: null,
    },
  ];
  const bookings = [
    {
      id: 'b1111111-1111-4111-8111-111111111111',
      session_id: SESSION_A,
      participant_id: PAT_1,
      status: 'attended',
      credit_state: 'consumed',
    },
    {
      id: 'b2222222-2222-4222-8222-222222222222',
      session_id: SESSION_A,
      participant_id: PAT_2,
      status: 'no_show',
      credit_state: 'consumed',
    },
    {
      id: 'b3333333-3333-4333-8333-333333333333',
      session_id: SESSION_B,
      participant_id: PAT_1,
      status: 'late_cancelled',
      credit_state: 'consumed',
    },
    {
      id: 'b4444444-4444-4444-8444-444444444444',
      session_id: SESSION_B,
      participant_id: PAT_2,
      status: 'booked',
      credit_state: 'held',
    },
  ];
  const people = [
    { id: PAT_1, full_name: 'Pat One', email: 'one@tu-test.invalid' },
    { id: PAT_2, full_name: 'Pat Two', email: 'two@tu-test.invalid' },
  ];

  function createQuery(table) {
    const state = { filters: [], inFilters: [], gte: null, lte: null };
    const run = () => {
      let rows = [];
      if (table === 'sessions') rows = sessions.map((row) => ({ ...row }));
      else if (table === 'bookings') rows = bookings.map((row) => ({ ...row }));
      else if (table === 'participants') rows = people.map((row) => ({ ...row }));
      else return { data: null, error: { message: `unknown_table:${table}` } };

      if (state.gte) {
        rows = rows.filter((row) => String(row[state.gte.col] || '') >= state.gte.val);
      }
      if (state.lte) {
        rows = rows.filter((row) => String(row[state.lte.col] || '') <= state.lte.val);
      }
      for (const f of state.filters) {
        rows = rows.filter((row) => row[f.col] === f.val);
      }
      for (const f of state.inFilters) {
        rows = rows.filter((row) => f.val.includes(row[f.col]));
      }
      return { data: rows, error: null };
    };
    const api = {
      select() {
        return api;
      },
      eq(col, val) {
        state.filters.push({ col, val });
        return api;
      },
      in(col, val) {
        state.inFilters.push({ col, val });
        return api;
      },
      gte(col, val) {
        state.gte = { col, val };
        return api;
      },
      lte(col, val) {
        state.lte = { col, val };
        return api;
      },
      order() {
        return api;
      },
      then(resolve, reject) {
        return Promise.resolve(run()).then(resolve, reject);
      },
    };
    return api;
  }

  return {
    from(table) {
      return createQuery(table);
    },
  };
}

function createApp({ requireAdmin = createRequireAdmin(), supabase, lookupStaff }) {
  const admin = lookupStaff != null ? createRequireAdmin({ lookupStaff }) : requireAdmin;
  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use(admin);
  router.use('/scheduling-v2', createAdminSchedulingV2Router({ supabase }));
  app.use('/api/admin', router);
  return app;
}

describe('scheduling-v2 attendance reports', () => {
  const previousAdminKey = process.env.ADMIN_API_KEY;

  beforeEach(() => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
  });

  afterEach(() => {
    if (previousAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = previousAdminKey;
  });

  it('summarizes attendance per session', async () => {
    const app = createApp({ supabase: createReportFixture() });
    const res = await request(app)
      .get('/api/admin/scheduling-v2/reports/attendance?from=2026-12-15&to=2026-12-16')
      .set('x-admin-key', ADMIN_KEY);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.rows).toHaveLength(2);
    expect(res.body.rows[0]).toMatchObject({
      session_id: SESSION_A,
      booked: 0,
      checked_in: 1,
      no_shows: 1,
      late_cancels: 0,
    });
    expect(res.body.rows[1]).toMatchObject({
      session_id: SESSION_B,
      booked: 1,
      checked_in: 0,
      no_shows: 0,
      late_cancels: 1,
    });
  });

  it('summarizes classes attended and credits used per participant', async () => {
    const app = createApp({ supabase: createReportFixture() });
    const res = await request(app)
      .get('/api/admin/scheduling-v2/reports/participants?from=2026-12-15&to=2026-12-16')
      .set('x-admin-key', ADMIN_KEY);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.rows).toEqual([
      {
        participant_id: PAT_1,
        full_name: 'Pat One',
        email: 'one@tu-test.invalid',
        classes_attended: 1,
        credits_used: 2,
      },
      {
        participant_id: PAT_2,
        full_name: 'Pat Two',
        email: 'two@tu-test.invalid',
        classes_attended: 0,
        credits_used: 1,
      },
    ]);
  });

  it('rejects inverted and overlong ranges', async () => {
    const app = createApp({ supabase: createReportFixture() });
    const inverted = await request(app)
      .get('/api/admin/scheduling-v2/reports/attendance?from=2026-12-16&to=2026-12-15')
      .set('x-admin-key', ADMIN_KEY);
    expect(inverted.status).toBe(400);
    expect(inverted.body.error).toBe('end_must_be_on_or_after_start');
    const long = await request(app)
      .get('/api/admin/scheduling-v2/reports/attendance?from=2026-01-01&to=2026-12-31')
      .set('x-admin-key', ADMIN_KEY);
    expect(long.status).toBe(400);
    expect(long.body.error).toBe('range_too_long');
  });

  it('allows finance to read reports', async () => {
    const app = createApp({
      supabase: createReportFixture(),
      lookupStaff: async () => financeStaff,
    });
    const res = await request(app)
      .get('/api/admin/scheduling-v2/reports/attendance?from=2026-12-15&to=2026-12-16')
      .set('x-admin-key', 'finance-key');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
});
