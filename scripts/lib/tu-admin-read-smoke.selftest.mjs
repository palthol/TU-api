/**
 * Offline checks for the admin-read smoke route list. No network. No production writes.
 */
import assert from 'node:assert/strict';
import {
  credentialsFromStatus,
  parseStatusEnv,
  parseStatusJson,
} from './local-supabase-status.mjs';
import {
  PGRST201_READ_PATHS,
  STATIC_ADMIN_READ_PATHS,
  buildAdminReadChecks,
  describeReadFailure,
  isSuccessfulAdminRead,
} from './tu-admin-read-smoke.mjs';

const participantId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const unlimitedParticipantId = '33333333-3333-4333-8333-333333333333';
const bookingId = '44444444-4444-4444-8444-444444444444';
const checks = buildAdminReadChecks({
  participantId,
  sessionId,
  unlimitedParticipantId,
  bookingId,
});
const names = checks.map((c) => c.name);

assert.deepEqual(
  names,
  [
    'enrollment-board',
    'subscriptions-current',
    'plans',
    'invoices',
    'people',
    'people-search',
    'classes',
    'sessions',
    'v2-sessions',
    'generate-sessions-from-classes',
    'bookings',
    'class-credits',
    'check-in-waiver-warning',
    'attendance-report',
    'participant-report',
    'class-credits-unlimited',
    'public-occurrences',
  ],
);

for (const path of STATIC_ADMIN_READ_PATHS) {
  assert.ok(
    checks.some((c) => c.path === path),
    `missing static path ${path}`,
  );
}

assert.ok(PGRST201_READ_PATHS.includes('/api/admin/billing/enrollment-board'));
assert.ok(PGRST201_READ_PATHS.includes('/api/admin/billing/subscriptions/current'));
assert.ok(checks.find((c) => c.name === 'subscriptions-current').path.includes(participantId));
assert.ok(checks.find((c) => c.name === 'bookings').path.includes(sessionId));
assert.ok(checks.find((c) => c.name === 'class-credits').path.includes(participantId));
assert.ok(
  checks.find((c) => c.name === 'class-credits').path.includes(`session_id=${sessionId}`),
  'class-credits must pin the seeded session week, not the current gym week',
);
assert.ok(checks.find((c) => c.name === 'class-credits-unlimited').path.includes(unlimitedParticipantId));
assert.equal(checks.find((c) => c.name === 'check-in-waiver-warning').method, 'POST');
assert.ok(checks.find((c) => c.name === 'check-in-waiver-warning').path.includes(bookingId));
assert.match(checks.find((c) => c.name === 'attendance-report').path, /reports\/attendance/);
assert.match(checks.find((c) => c.name === 'participant-report').path, /reports\/participants/);
assert.equal(checks.find((c) => c.name === 'public-occurrences').auth, false);
assert.equal(checks.find((c) => c.name === 'public-occurrences').path, '/api/calendar/occurrences');
assert.equal(checks.find((c) => c.name === 'generate-sessions-from-classes').method, 'POST');
assert.equal(
  checks.find((c) => c.name === 'generate-sessions-from-classes').path,
  '/api/admin/scheduling-v2/generate-sessions',
);

assert.equal(isSuccessfulAdminRead({ status: 200, body: { ok: true, rows: [] } }), true);
assert.equal(isSuccessfulAdminRead({ status: 500, body: { ok: false, error: 'internal_error' } }), false);
assert.equal(
  isSuccessfulAdminRead({
    status: 200,
    body: { ok: true, code: 'PGRST201' },
  }),
  false,
);

const described = describeReadFailure({
  name: 'enrollment-board',
  status: 500,
  url: 'http://127.0.0.1/api/admin/billing/enrollment-board',
  body: { ok: false, error: 'internal_error', dbError: { code: 'PGRST201' } },
});
assert.match(described, /PGRST201/);

const parsed = parseStatusJson('Stopped services: [x]\n{"API_URL":"http://127.0.0.1:54321","SERVICE_ROLE_KEY":"demo-jwt"}\n');
assert.equal(parsed.API_URL, 'http://127.0.0.1:54321');
assert.deepEqual(credentialsFromStatus(parsed).apiUrl, 'http://127.0.0.1:54321');
assert.equal(credentialsFromStatus({ API_URL: 'http://127.0.0.1:54321' }).serviceRoleKey, '');
assert.equal(
  credentialsFromStatus(parseStatusEnv('API_URL="http://127.0.0.1:54321"\nSERVICE_ROLE_KEY="demo-jwt"\n')).serviceRoleKey,
  'demo-jwt',
);

console.log('tu-admin-read-smoke.selftest: ok');
