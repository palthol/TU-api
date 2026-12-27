import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nyWallClockToUtc } from '../../lib/gymTime.js';
import { createRequireAdmin } from '../../lib/requireAdmin.js';
import { AUTH_METHOD } from '../../lib/staffAuth.js';
import { createAdminSchedulingV2Router } from './index.js';

const ADMIN_KEY = 'test-admin-key-generate-from-classes';
const CLASS_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const CLASS_ID_B = 'bbbbbbbb-2222-4222-8222-222222222222';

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

function isoDowFromIsoDate(dateStr) {
  const jsDay = new Date(`${dateStr}T00:00:00.000Z`).getUTCDay();
  return jsDay === 0 ? 7 : jsDay;
}

function eachIsoDateInclusive(start, end) {
  const dates = [];
  let current = start;
  while (current <= end) {
    dates.push(current);
    const next = new Date(`${current}T00:00:00.000Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    current = next.toISOString().slice(0, 10);
  }
  return dates;
}

function normalizeStartTime(value) {
  if (typeof value !== 'string') return value;
  return value.length === 5 ? `${value}:00` : value;
}

function createGenerateFixture() {
  const classes = new Map();
  const sessions = new Map();
  const rpcCalls = [];

  function runGenerate({ p_start_date, p_end_date, p_class_id } = {}) {
    if (p_class_id) {
      const requested = classes.get(p_class_id);
      if (!requested) return { data: null, error: { message: 'class_not_found' } };
      if (!requested.is_active) return { data: null, error: { message: 'class_inactive' } };
    }

    const candidates = [];
    for (const date of eachIsoDateInclusive(p_start_date, p_end_date)) {
      for (const klass of classes.values()) {
        if (!klass.is_active) continue;
        if (p_class_id && klass.id !== p_class_id) continue;
        if (klass.day_of_week !== isoDowFromIsoDate(date)) continue;
        const startTime = normalizeStartTime(klass.start_time);
        let startsAtDate;
        try {
          startsAtDate = nyWallClockToUtc({
            date,
            time: startTime,
            disambiguation: 'earlier',
          });
        } catch (error) {
          if (error?.code === 'nonexistent_wall_time') continue;
          throw error;
        }
        const startsAt = startsAtDate.toISOString();
        const endsAt = new Date(startsAtDate.getTime() + klass.duration_minutes * 60 * 1000).toISOString();
        candidates.push({
          starts_at: startsAt,
          ends_at: endsAt,
          schedule_template_id: null,
          class_id: klass.id,
          capacity: klass.capacity,
          session_label: klass.name,
          notes: null,
        });
      }
    }

    const created = [];
    for (const candidate of candidates) {
      const exists = [...sessions.values()].some(
        (row) => row.class_id === candidate.class_id && row.starts_at === candidate.starts_at,
      );
      if (exists) continue;
      const now = new Date().toISOString();
      const row = {
        id: randomUUID(),
        cancelled_at: null,
        created_at: now,
        updated_at: now,
        ...candidate,
      };
      sessions.set(row.id, row);
      created.push({ ...row });
    }

    created.sort(
      (a, b) => String(a.starts_at).localeCompare(String(b.starts_at)) || String(a.id).localeCompare(String(b.id)),
    );

    return {
      data: {
        created_count: created.length,
        skipped_count: candidates.length - created.length,
        created,
      },
      error: null,
    };
  }

  function seedClass(overrides = {}) {
    const row = {
      id: CLASS_ID,
      name: 'Class 1',
      instructor: 'Alex',
      day_of_week: 1,
      recurrence: 'weekly',
      start_time: '19:00:00',
      duration_minutes: 60,
      capacity: 16,
      is_active: true,
      ...overrides,
      start_time: normalizeStartTime(overrides.start_time ?? '19:00:00'),
    };
    classes.set(row.id, row);
    return row;
  }

  const supabase = {
    from() {
      throw new Error('generate-sessions should not query tables directly');
    },
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      if (name === 'generate_sessions_from_classes') return runGenerate(args);
      return { data: null, error: { message: `unknown_rpc:${name}` } };
    },
  };

  return { supabase, classes, sessions, seedClass, rpcCalls };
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

describe('POST /api/admin/scheduling-v2/generate-sessions', () => {
  const previousAdminKey = process.env.ADMIN_API_KEY;

  beforeEach(() => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
  });

  afterEach(() => {
    if (previousAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = previousAdminKey;
    vi.useRealTimers();
  });

  it('expands active classes across the requested gym-local range', async () => {
    const fixture = createGenerateFixture();
    fixture.seedClass();
    fixture.seedClass({
      id: CLASS_ID_B,
      name: 'Friday Open Mat',
      day_of_week: 5,
      start_time: '18:00:00',
      duration_minutes: 90,
      capacity: 20,
    });
    const app = createApp({ supabase: fixture.supabase });

    const generated = await auth(
      request(app)
        .post('/api/admin/scheduling-v2/generate-sessions')
        .send({ start: '2026-06-01', end: '2026-06-07' }),
    );
    expect(generated.status).toBe(200);
    expect(generated.body.ok).toBe(true);
    expect(generated.body.start).toBe('2026-06-01');
    expect(generated.body.end).toBe('2026-06-07');
    expect(generated.body.created_count).toBe(2);
    expect(generated.body.skipped_count).toBe(0);
    const monday = generated.body.created.find((row) => row.class_id === CLASS_ID);
    expect(monday.starts_at).toBe('2026-06-01T23:00:00.000Z');
    expect(monday.ends_at).toBe('2026-06-02T00:00:00.000Z');
    expect(monday.capacity).toBe(16);
    expect(monday.session_label).toBe('Class 1');
    expect(monday.schedule_template_id).toBeNull();
  });

  it('defaults to the next 4 Eastern weeks when start and end are omitted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T15:00:00.000Z'));
    const fixture = createGenerateFixture();
    fixture.seedClass();
    const app = createApp({ supabase: fixture.supabase });

    const generated = await auth(request(app).post('/api/admin/scheduling-v2/generate-sessions').send({}));
    expect(generated.status).toBe(200);
    expect(generated.body.start).toBe('2026-06-01');
    expect(generated.body.end).toBe('2026-06-28');
    expect(generated.body.created_count).toBe(4);
    expect(fixture.rpcCalls[0].args).toEqual({
      p_start_date: '2026-06-01',
      p_end_date: '2026-06-28',
      p_class_id: null,
    });
  });

  it('does not duplicate sessions when the same range is generated twice', async () => {
    const fixture = createGenerateFixture();
    fixture.seedClass();
    const app = createApp({ supabase: fixture.supabase });
    const body = { start: '2026-06-01', end: '2026-06-07', class_id: CLASS_ID };

    const first = await auth(request(app).post('/api/admin/scheduling-v2/generate-sessions').send(body));
    expect(first.status).toBe(200);
    expect(first.body.created_count).toBe(1);
    expect(first.body.skipped_count).toBe(0);
    const firstId = first.body.created[0].id;

    const second = await auth(request(app).post('/api/admin/scheduling-v2/generate-sessions').send(body));
    expect(second.status).toBe(200);
    expect(second.body.created_count).toBe(0);
    expect(second.body.skipped_count).toBe(1);
    expect(second.body.created).toEqual([]);
    expect([...fixture.sessions.values()].map((row) => row.id)).toEqual([firstId]);
  });

  it('skips a cancelled occurrence instead of inserting a second session', async () => {
    const fixture = createGenerateFixture();
    fixture.seedClass();
    fixture.sessions.set('cancelled-1', {
      id: 'cancelled-1',
      class_id: CLASS_ID,
      starts_at: '2026-06-01T23:00:00.000Z',
      cancelled_at: '2026-06-01T12:00:00.000Z',
    });
    const app = createApp({ supabase: fixture.supabase });
    const generated = await auth(
      request(app)
        .post('/api/admin/scheduling-v2/generate-sessions')
        .send({ start: '2026-06-01', end: '2026-06-01', class_id: CLASS_ID }),
    );
    expect(generated.status).toBe(200);
    expect(generated.body.created_count).toBe(0);
    expect(generated.body.skipped_count).toBe(1);
  });

  it('rejects inactive and missing class ids', async () => {
    const fixture = createGenerateFixture();
    fixture.seedClass({ is_active: false });
    const app = createApp({ supabase: fixture.supabase });

    const inactive = await auth(
      request(app)
        .post('/api/admin/scheduling-v2/generate-sessions')
        .send({ start: '2026-06-01', end: '2026-06-01', class_id: CLASS_ID }),
    );
    expect(inactive.status).toBe(400);
    expect(inactive.body).toEqual({ ok: false, error: 'class_inactive' });

    const missing = await auth(
      request(app)
        .post('/api/admin/scheduling-v2/generate-sessions')
        .send({ start: '2026-06-01', end: '2026-06-01', class_id: 'cccccccc-3333-4333-8333-333333333333' }),
    );
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ ok: false, error: 'class_not_found' });
  });

  it('validates date range and class id', async () => {
    const app = createApp({ supabase: createGenerateFixture().supabase });
    const post = (body) => auth(request(app).post('/api/admin/scheduling-v2/generate-sessions').send(body));

    expect((await post({ start: '2026-06-01' })).body.error).toBe('invalid_end');
    expect((await post({ end: '2026-06-07' })).body.error).toBe('invalid_start');
    expect((await post({ start: '06-01-2026', end: '2026-06-07' })).body.error).toBe('invalid_start');
    expect((await post({ start: '2026-06-07', end: '2026-06-01' })).body.error).toBe(
      'end_must_be_on_or_after_start',
    );
    expect((await post({ start: '2026-06-01', end: '2026-06-29' })).body.error).toBe('range_too_long');
    expect((await post({ start: '2026-06-01', end: '2026-06-01', class_id: 'nope' })).body.error).toBe(
      'invalid_class_id',
    );
  });

  it('keeps finance from generating sessions and allows front_desk', async () => {
    const fixture = createGenerateFixture();
    fixture.seedClass();
    const financeApp = createApp({
      requireAdmin: createRequireAdmin({ lookupStaff: async () => financeStaff }),
      supabase: fixture.supabase,
    });
    const forbidden = await request(financeApp)
      .post('/api/admin/scheduling-v2/generate-sessions')
      .set('x-admin-key', 'finance-key')
      .send({ start: '2026-06-01', end: '2026-06-01' });
    expect(forbidden.status).toBe(403);

    const deskApp = createApp({
      requireAdmin: createRequireAdmin({ lookupStaff: async () => deskStaff }),
      supabase: fixture.supabase,
    });
    const allowed = await request(deskApp)
      .post('/api/admin/scheduling-v2/generate-sessions')
      .set('x-admin-key', 'desk-key')
      .send({ start: '2026-06-01', end: '2026-06-01' });
    expect(allowed.status).toBe(200);
    expect(allowed.body.created_count).toBe(1);
  });

  it('returns supabase_not_configured when the service-role client is missing', async () => {
    const app = createApp({ supabase: null });
    const res = await auth(request(app).post('/api/admin/scheduling-v2/generate-sessions').send({}));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'supabase_not_configured' });
  });
});
