/**
 * Admin read checks against a seeded local API + PostgREST.
 * Production targets are the caller's responsibility (assertNonProductionTargets).
 */

import { nyCalendarDate } from '../../services/api/src/lib/gymTime.js';
import { tuTestRunNote } from './tu-test-data.mjs';
import { ensureFakePeople, seedSchedulingV2 } from './tu-test-schedule-seed.mjs';

export const STATIC_ADMIN_READ_PATHS = Object.freeze([
  '/api/admin/billing/enrollment-board',
  '/api/admin/billing/plans',
  '/api/admin/billing/invoices',
  '/api/admin/billing/people',
  '/api/admin/scheduling-v2/classes',
  '/api/admin/scheduling/sessions',
  '/api/admin/scheduling-v2/sessions',
]);

export const PGRST201_READ_PATHS = Object.freeze([
  '/api/admin/billing/enrollment-board',
  '/api/admin/billing/subscriptions/current',
]);

/**
 * @param {{ participantId: string, sessionId: string }} ids
 */
export function buildAdminReadChecks({ participantId, sessionId }) {
  return [
    { name: 'enrollment-board', path: '/api/admin/billing/enrollment-board' },
    {
      name: 'subscriptions-current',
      path: `/api/admin/billing/subscriptions/current?participant_id=${encodeURIComponent(participantId)}`,
    },
    { name: 'plans', path: '/api/admin/billing/plans' },
    { name: 'invoices', path: '/api/admin/billing/invoices' },
    { name: 'people', path: '/api/admin/billing/people' },
    { name: 'people-search', path: '/api/admin/participants/search?q=TU-TEST' },
    { name: 'classes', path: '/api/admin/scheduling-v2/classes' },
    { name: 'sessions', path: '/api/admin/scheduling/sessions' },
    { name: 'v2-sessions', path: '/api/admin/scheduling-v2/sessions' },
    {
      name: 'generate-sessions-from-classes',
      method: 'POST',
      path: '/api/admin/scheduling-v2/generate-sessions',
      body: {},
    },
    {
      name: 'bookings',
      path: `/api/admin/scheduling-v2/sessions/${encodeURIComponent(sessionId)}/bookings`,
    },
    {
      name: 'public-occurrences',
      path: '/api/calendar/occurrences',
      auth: false,
    },
  ];
}

export async function seedAdminReadFixtures(supabase, { runId }) {
  const people = await ensureFakePeople(supabase, { runId, existing: [], needed: 3 });
  const { data: plan, error: planErr } = await supabase
    .from('plan_definitions')
    .select('id')
    .eq('name', 'Basic Group Plan')
    .eq('is_active', true)
    .maybeSingle();
  if (planErr || !plan?.id) {
    throw new Error('Could not load plan_definitions "Basic Group Plan". Run supabase db reset --local.');
  }

  const first = people[0];
  const { error: subErr } = await supabase.from('subscriptions').insert({
    account_id: first.accountId,
    participant_id: first.participantId,
    plan_definition_id: plan.id,
    status: 'active',
    starts_at: nyCalendarDate(),
    notes: tuTestRunNote(runId),
  });
  if (subErr) throw new Error(`subscription insert: ${subErr.message}`);

  const v2 = await seedSchedulingV2(supabase, {
    runId,
    participantIds: people.map((p) => p.participantId),
    actor: 'tu-admin-read-smoke',
  });

  return { people, planId: plan.id, scheduling: v2 };
}

/**
 * @param {{ apiBase: string, adminKey: string, path: string }} opts
 */
export async function getAdminJson({ apiBase, adminKey, path, method = 'GET', body, auth = true }) {
  const url = `${apiBase}${path}`;
  const headers = {};
  if (auth !== false) headers['x-admin-key'] = adminKey;
  const init = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { parse_error: true, raw: text.slice(0, 300) };
  }
  return { status: res.status, body: parsed, url };
}

export function describeReadFailure({ name, status, body, url }) {
  const code = body?.code || body?.error || '';
  const nested = body?.dbError?.code || '';
  const pgrst = [code, nested, JSON.stringify(body)].some((v) => String(v).includes('PGRST201'));
  return [
    `${name} ${url} → HTTP ${status}`,
    pgrst ? 'PostgREST PGRST201 (ambiguous embed)' : null,
    body?.error ? `error=${body.error}` : null,
    body?.ok === false ? 'ok=false' : null,
  ]
    .filter(Boolean)
    .join('; ');
}

export function isSuccessfulAdminRead({ status, body }) {
  if (status < 200 || status >= 300) return false;
  if (!body || typeof body !== 'object') return false;
  if (body.ok !== true) return false;
  if (body.error) return false;
  const blob = JSON.stringify(body);
  if (blob.includes('PGRST201')) return false;
  return true;
}

export async function runAdminReadChecks({ apiBase, adminKey, participantId, sessionId, supabase }) {
  const checks = buildAdminReadChecks({ participantId, sessionId });
  const failures = [];
  const results = [];

  for (const check of checks) {
    const got = await getAdminJson({
      apiBase,
      adminKey,
      path: check.path,
      method: check.method,
      body: check.body,
      auth: check.auth,
    });
    results.push({ name: check.name, ...got });
    if (!isSuccessfulAdminRead(got)) {
      failures.push(describeReadFailure({ name: check.name, ...got }));
    } else if (check.name === 'public-occurrences') {
      const first = Array.isArray(got.body?.occurrences) ? got.body.occurrences[0] : null;
      if (!first || !Object.hasOwn(first, 'session_id') || !Object.hasOwn(first, 'open_spots')) {
        failures.push(
          `public-occurrences missing session_id or open_spots on first occurrence`,
        );
      }
    }
  }

  const { data: canAttend, error: rpcErr } = await supabase.rpc('can_attend_group_session', {
    p_participant_id: participantId,
    p_session_label: null,
  });
  if (rpcErr) {
    failures.push(`RPC can_attend_group_session: ${rpcErr.code || ''} ${rpcErr.message}`);
  } else {
    results.push({ name: 'rpc-can_attend_group_session', status: 200, body: { ok: true, canAttend } });
  }

  return { failures, results };
}
