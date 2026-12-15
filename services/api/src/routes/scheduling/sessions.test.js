import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequireAdmin } from '../../lib/requireAdmin.js';
import { AUTH_METHOD } from '../../lib/staffAuth.js';
import { createAdminSchedulingV2Router } from './index.js';

const ADMIN_KEY = 'test-admin-key-v2-sessions';
const SESSION_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const SESSION_ID_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const CLASS_ID = 'cccccccc-3333-4333-8333-333333333333';
const PAT_1 = 'dddddddd-4444-4444-8444-444444444441';
const PAT_2 = 'dddddddd-4444-4444-8444-444444444442';
const PAT_3 = 'dddddddd-4444-4444-8444-444444444443';

const financeStaff = {
  id: '11111111-1111-1111-1111-111111111111',
  email: 'finance@example.com',
  displayName: 'Finance',
  role: 'finance',
  authMethod: AUTH_METHOD.STAFF_KEY,
  actorLabel: 'staff:11111111-1111-1111-1111-111111111111',
};

const deskStaff = {
  id: '22222222-2222-2222-2222-222222222222',
  email: 'desk@example.com',
  displayName: 'Desk',
  role: 'front_desk',
  authMethod: AUTH_METHOD.STAFF_KEY,
  actorLabel: 'staff:22222222-2222-2222-2222-222222222222',
};

function clone(row) {
  return row ? { ...row } : null;
}

function createSessionListFixture() {
  const sessions = new Map();
  const classes = new Map();
  const bookings = new Map();

  function applyFilters(rows, filters) {
    let next = rows;
    for (const f of filters) {
      if (f.op === 'eq') next = next.filter((r) => r[f.col] === f.val);
      if (f.op === 'in') next = next.filter((r) => f.val.includes(r[f.col]));
      if (f.op === 'gte') next = next.filter((r) => String(r[f.col]) >= f.val);
      if (f.op === 'lte') next = next.filter((r) => String(r[f.col]) <= f.val);
      if (f.op === 'is') {
        next = next.filter((r) => (f.val === null ? r[f.col] == null : r[f.col] === f.val));
      }
    }
    return next;
  }

  function createQuery(table) {
    const state = { filters: [], orders: [], range: null, terminal: null };

    function rowsFor() {
      if (table === 'sessions') return [...sessions.values()];
      if (table === 'classes') return [...classes.values()];
      if (table === 'bookings') return [...bookings.values()];
      return [];
    }

    const run = () => {
      if (table !== 'sessions' && table !== 'classes' && table !== 'bookings') {
        return { data: null, error: { message: `unknown_table:${table}` } };
      }
      let rows = applyFilters(rowsFor(), state.filters);
      for (const order of state.orders) {
        rows.sort((a, b) => {
          const cmp = String(a[order.col] ?? '').localeCompare(String(b[order.col] ?? ''));
          return order.opts?.ascending === false ? -cmp : cmp;
        });
      }
      if (state.range) rows = rows.slice(state.range.from, state.range.to + 1);
      if (state.terminal === 'maybeSingle' || state.terminal === 'single') {
        return { data: rows[0] ? clone(rows[0]) : null, error: null };
      }
      return { data: rows.map(clone), error: null };
    };

    const api = {
      select() {
        return api;
      },
      eq(col, val) {
        state.filters.push({ op: 'eq', col, val });
        return api;
      },
      in(col, val) {
        state.filters.push({ op: 'in', col, val });
        return api;
      },
      gte(col, val) {
        state.filters.push({ op: 'gte', col, val });
        return api;
      },
      lte(col, val) {
        state.filters.push({ op: 'lte', col, val });
        return api;
      },
      is(col, val) {
        state.filters.push({ op: 'is', col, val });
        return api;
      },
      order(col, opts) {
        state.orders.push({ col, opts });
        return api;
      },
      range(from, to) {
        state.range = { from, to };
        return api;
      },
      maybeSingle() {
        state.terminal = 'maybeSingle';
        return Promise.resolve(run());
      },
      single() {
        state.terminal = 'single';
        return Promise.resolve(run());
      },
      then(resolve, reject) {
        return Promise.resolve(run()).then(resolve, reject);
      },
    };
    return api;
  }

  function seedClass(row = {}) {
    classes.set(row.id ?? CLASS_ID, {
      id: CLASS_ID,
      name: 'Class 1',
      capacity: 4,
      ...row,
    });
  }

  function seedSession(row = {}) {
    const id = row.id ?? SESSION_ID;
    sessions.set(id, {
      id,
      starts_at: '2026-06-01T23:00:00.000Z',
      ends_at: '2026-06-02T00:00:00.000Z',
      session_label: 'Class 1',
      schedule_template_id: null,
      class_id: CLASS_ID,
      capacity: null,
      notes: null,
      cancelled_at: null,
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
      ...row,
    });
  }

  function seedBooking(row = {}) {
    const id = row.id ?? randomUUID();
    bookings.set(id, {
      id,
      session_id: SESSION_ID,
      participant_id: PAT_1,
      status: 'booked',
      ...row,
    });
  }

  function cancelSession({ p_session_id }) {
    const existing = sessions.get(p_session_id);
    if (!existing) return { data: null, error: { message: 'session_not_found' } };
    if (existing.cancelled_at) {
      return { data: { already_cancelled: true, session: clone(existing) }, error: null };
    }
    const updated = {
      ...existing,
      cancelled_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    sessions.set(existing.id, updated);
    return { data: { already_cancelled: false, session: clone(updated) }, error: null };
  }

  return {
    from(table) {
      return createQuery(table);
    },
    async rpc(name, args) {
      if (name === 'cancel_session') return cancelSession(args);
      return { data: null, error: { message: `unknown_rpc:${name}` } };
    },
    seedClass,
    seedSession,
    seedBooking,
    sessions,
  };
}

function createApp({ requireAdmin = createRequireAdmin(), supabase }) {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use(requireAdmin);
  router.use('/scheduling-v2', createAdminSchedulingV2Router({ supabase }));
  app.use('/api/admin', router);
  return app;
}

function auth(req) {
  return req.set('x-admin-key', ADMIN_KEY);
}

describe('admin scheduling-v2 sessions', () => {
  const previousAdminKey = process.env.ADMIN_API_KEY;

  beforeEach(() => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
  });

  afterEach(() => {
    if (previousAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = previousAdminKey;
    vi.useRealTimers();
  });

  it('lists sessions in a date range with capacity, booked, open, and waitlist counts', async () => {
    const supabase = createSessionListFixture();
    supabase.seedClass({ capacity: 4 });
    supabase.seedSession();
    supabase.seedSession({
      id: SESSION_ID_B,
      starts_at: '2026-06-08T23:00:00.000Z',
      ends_at: '2026-06-09T00:00:00.000Z',
    });
    supabase.seedBooking({ participant_id: PAT_1, status: 'booked' });
    supabase.seedBooking({ participant_id: PAT_2, status: 'attended' });
    supabase.seedBooking({ participant_id: PAT_3, status: 'waitlisted' });
    const app = createApp({ supabase });

    const res = await auth(
      request(app).get('/api/admin/scheduling-v2/sessions').query({ start: '2026-06-01', end: '2026-06-07' }),
    );
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.rowCount).toBe(1);
    expect(res.body.rows[0]).toMatchObject({
      id: SESSION_ID,
      class_id: CLASS_ID,
      capacity: 4,
      booked_count: 1,
      occupied_count: 2,
      open_count: 2,
      waitlist_count: 1,
    });
  });

  it('defaults to the next 14 gym-local days when start and end are omitted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T15:00:00.000Z'));
    const supabase = createSessionListFixture();
    supabase.seedClass();
    supabase.seedSession();
    const app = createApp({ supabase });
    const res = await auth(request(app).get('/api/admin/scheduling-v2/sessions'));
    expect(res.status).toBe(200);
    expect(res.body.start).toBe('2026-06-01');
    expect(res.body.end).toBe('2026-06-14');
    expect(res.body.rowCount).toBe(1);
  });

  it('omits cancelled sessions unless include_cancelled=true', async () => {
    const supabase = createSessionListFixture();
    supabase.seedClass();
    supabase.seedSession({ cancelled_at: '2026-05-01T00:00:00.000Z' });
    const app = createApp({ supabase });
    const hidden = await auth(
      request(app).get('/api/admin/scheduling-v2/sessions').query({ start: '2026-06-01', end: '2026-06-07' }),
    );
    expect(hidden.body.rowCount).toBe(0);
    const shown = await auth(
      request(app)
        .get('/api/admin/scheduling-v2/sessions')
        .query({ start: '2026-06-01', end: '2026-06-07', include_cancelled: 'true' }),
    );
    expect(shown.body.rowCount).toBe(1);
    expect(shown.body.rows[0].cancelled_at).toBeTruthy();
  });

  it('returns one session with seat counts', async () => {
    const supabase = createSessionListFixture();
    supabase.seedClass({ capacity: 2 });
    supabase.seedSession();
    supabase.seedBooking({ status: 'booked' });
    supabase.seedBooking({ participant_id: PAT_2, status: 'waitlisted' });
    const app = createApp({ supabase });
    const res = await auth(request(app).get(`/api/admin/scheduling-v2/sessions/${SESSION_ID}`));
    expect(res.status).toBe(200);
    expect(res.body.session).toMatchObject({
      id: SESSION_ID,
      capacity: 2,
      booked_count: 1,
      open_count: 1,
      waitlist_count: 1,
    });
  });

  it('cancels a session and is idempotent on repeat', async () => {
    const supabase = createSessionListFixture();
    supabase.seedClass();
    supabase.seedSession();
    const app = createApp({ supabase });
    const first = await auth(request(app).post(`/api/admin/scheduling-v2/sessions/${SESSION_ID}/cancel`));
    expect(first.status).toBe(200);
    expect(first.body.already_cancelled).toBe(false);
    expect(first.body.session.cancelled_at).toBeTruthy();
    const second = await auth(request(app).post(`/api/admin/scheduling-v2/sessions/${SESSION_ID}/cancel`));
    expect(second.status).toBe(200);
    expect(second.body.already_cancelled).toBe(true);
    expect(second.body.session.cancelled_at).toBe(first.body.session.cancelled_at);
  });

  it('keeps create/patch stubbed and validates ids and dates', async () => {
    const app = createApp({ supabase: createSessionListFixture() });
    expect((await auth(request(app).post('/api/admin/scheduling-v2/sessions').send({}))).status).toBe(501);
    expect(
      (await auth(request(app).patch(`/api/admin/scheduling-v2/sessions/${SESSION_ID}`).send({}))).status,
    ).toBe(501);
    expect((await auth(request(app).get('/api/admin/scheduling-v2/sessions/not-a-uuid'))).body.error).toBe(
      'invalid_session_id',
    );
    expect(
      (await auth(request(app).get('/api/admin/scheduling-v2/sessions').query({ start: '2026-06-01' }))).body
        .error,
    ).toBe('invalid_end');
    expect(
      (
        await auth(
          request(app).get(`/api/admin/scheduling-v2/sessions/cccccccc-3333-4333-8333-333333333399`),
        )
      ).body.error,
    ).toBe('session_not_found');
  });

  it('lets finance read sessions but not cancel them', async () => {
    const supabase = createSessionListFixture();
    supabase.seedClass();
    supabase.seedSession();
    const financeApp = createApp({
      requireAdmin: createRequireAdmin({ lookupStaff: async () => financeStaff }),
      supabase,
    });
    const listed = await request(financeApp)
      .get('/api/admin/scheduling-v2/sessions')
      .query({ start: '2026-06-01', end: '2026-06-07' })
      .set('x-admin-key', 'finance-key');
    expect(listed.status).toBe(200);
    const forbidden = await request(financeApp)
      .post(`/api/admin/scheduling-v2/sessions/${SESSION_ID}/cancel`)
      .set('x-admin-key', 'finance-key');
    expect(forbidden.status).toBe(403);

    const deskApp = createApp({
      requireAdmin: createRequireAdmin({ lookupStaff: async () => deskStaff }),
      supabase,
    });
    const cancelled = await request(deskApp)
      .post(`/api/admin/scheduling-v2/sessions/${SESSION_ID}/cancel`)
      .set('x-admin-key', 'desk-key');
    expect(cancelled.status).toBe(200);
  });
});
