#!/usr/bin/env node
/**
 * Local admin-read smoke: seed fake people/classes/bookings, boot the API against
 * local PostgREST, and GET enrollment board, subscriptions, plans, invoices,
 * people, classes, sessions, and bookings. Fails on any error (including PGRST201).
 *
 * Usage:
 *   npm run test:admin-read-smoke
 *   node scripts/admin-read-smoke.mjs
 *
 * Requires a running local Supabase (`npm run supabase:start` then
 * `npx supabase db reset --local`). Never targets production.
 *
 * CI: GitHub Actions job "admin-read smoke (local Supabase)" starts local
 * Supabase, resets the DB, and runs this script. Vitest + the selftest of the
 * route list always run in `npm test` without Docker.
 */

import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { readSupabaseSecretKey } from '../services/api/src/lib/readSupabaseSecretKey.js';
import { loadTuTestEnv, REPO_ROOT, resolveApiBase, resolveSupabaseUrl } from './lib/tu-test-env.mjs';
import { assertNonProductionTargets, isLocalUrl } from './lib/tu-test-guard.mjs';
import {
  credentialsFromStatus,
  parseStatusEnv,
  parseStatusJson,
} from './lib/local-supabase-status.mjs';
import {
  runAdminReadChecks,
  seedAdminReadFixtures,
} from './lib/tu-admin-read-smoke.mjs';

const DEFAULT_PORT = 13001;
const HEALTH_WAIT_MS = 30_000;

function supabaseBin() {
  const local = resolve(REPO_ROOT, 'node_modules/.bin/supabase');
  return existsSync(local) ? local : 'supabase';
}

function supabaseStatus(format) {
  return execFileSync(supabaseBin(), ['status', '-o', format], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: '1' },
    cwd: REPO_ROOT,
  });
}

function readLocalSupabaseCredentials() {
  let fromJson = { apiUrl: '', serviceRoleKey: '' };
  try {
    fromJson = credentialsFromStatus(parseStatusJson(supabaseStatus('json')));
  } catch {
    fromJson = { apiUrl: '', serviceRoleKey: '' };
  }
  if (fromJson.apiUrl && fromJson.serviceRoleKey) return fromJson;

  let fromEnv = { apiUrl: '', serviceRoleKey: '' };
  try {
    const parsed = parseStatusEnv(supabaseStatus('env'));
    fromEnv = credentialsFromStatus(parsed);
  } catch {
    fromEnv = { apiUrl: '', serviceRoleKey: '' };
  }
  return {
    apiUrl: fromJson.apiUrl || fromEnv.apiUrl,
    serviceRoleKey: fromJson.serviceRoleKey || fromEnv.serviceRoleKey,
  };
}

function printNotRunningHelp(err) {
  console.error('Local Supabase is not available.');
  if (err?.message) console.error(err.message.split('\n')[0]);
  console.error(`
Start a local stack (never production):

  npm run supabase:start
  npx supabase db reset --local
  npm run test:admin-read-smoke

CI runs this against the workflow's local Supabase job. \`npm test\` does not
start Docker; it only runs Vitest plus the offline route-list selftest.
`);
}

async function waitForHealth(apiBase, timeoutMs) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${apiBase}/health`);
      if (res.ok) return;
      lastErr = new Error(`health HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw lastErr || new Error('health timeout');
}

function startApi({ port, supabaseUrl, serviceRole, adminKey }) {
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: resolve(REPO_ROOT, 'services/api'),
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME || '',
      NODE_ENV: 'test',
      PORT: String(port),
      SUPABASE_URL: supabaseUrl,
      SUPABASE_SECRET_KEY: serviceRole,
      ADMIN_API_KEY: adminKey,
      ALLOWED_ORIGIN: '*',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (buf) => {
    stderr += buf.toString('utf8');
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  });
  return { child, getStderr: () => stderr };
}

async function stopChild(child) {
  if (!child || child.killed || child.exitCode != null) return;
  const pid = child.pid;
  if (!pid) return;
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
      resolveStop();
    }, 2000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveStop();
    });
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      clearTimeout(timer);
      resolveStop();
    }
  });
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(`Admin read smoke against local Supabase + local API.

Usage: npm run test:admin-read-smoke

Requires local Supabase (PostgREST). Production is refused.
CI job: "admin-read smoke (local Supabase)".`);
    return;
  }

  await loadTuTestEnv();

  const envApi = process.env.TU_TEST_API_BASE ? resolveApiBase() : undefined;
  const envSupabase = resolveSupabaseUrl() || undefined;
  if (envApi || envSupabase) {
    assertNonProductionTargets({ apiBase: envApi, supabaseUrl: envSupabase });
  }

  let supabaseUrl = envSupabase || '';
  let serviceRole = readSupabaseSecretKey();
  try {
    const local = readLocalSupabaseCredentials();
    supabaseUrl = supabaseUrl || local.apiUrl;
    serviceRole = serviceRole || local.serviceRoleKey;
  } catch (err) {
    if (!supabaseUrl || !serviceRole) {
      printNotRunningHelp(err);
      process.exitCode = 1;
      return;
    }
  }

  if (!supabaseUrl || !serviceRole) {
    printNotRunningHelp(
      new Error(
        'missing SUPABASE_URL or service role key (supabase status omits SERVICE_ROLE_KEY when gotrue is excluded)',
      ),
    );
    process.exitCode = 1;
    return;
  }

  const adminKey = process.env.ADMIN_API_KEY || 'ci-admin-read-smoke';
  const port = Number.parseInt(process.env.TU_ADMIN_READ_SMOKE_PORT || String(DEFAULT_PORT), 10);
  const existingApi = process.env.TU_TEST_API_BASE ? resolveApiBase() : null;
  const apiBase = existingApi || `http://127.0.0.1:${port}`;

  assertNonProductionTargets({ supabaseUrl, apiBase });
  if (!isLocalUrl(supabaseUrl) || !isLocalUrl(apiBase)) {
    console.error('Admin-read smoke is local-only. Do not set TU_TEST_ALLOW_REMOTE for this script.');
    process.exitCode = 1;
    return;
  }

  console.log(`API base: ${apiBase}`);
  console.log(`Supabase URL: ${supabaseUrl}`);

  const supabase = createClient(supabaseUrl, serviceRole);
  const runId = crypto.randomUUID().slice(0, 8);
  const fixtures = await seedAdminReadFixtures(supabase, { runId });
  const participantId = fixtures.people[0].participantId;
  const unlimitedParticipantId = fixtures.people[1].participantId;
  const sessionId = fixtures.scheduling.sessionId;
  const bookingId = fixtures.scheduling.bookings.checkedIn.id;
  console.log(`seeded runId=${runId} participant=${participantId} session=${sessionId}`);

  let started = null;
  try {
    if (!existingApi) {
      started = startApi({ port, supabaseUrl, serviceRole, adminKey });
      try {
        await waitForHealth(apiBase, HEALTH_WAIT_MS);
      } catch (err) {
        console.error('API failed to become healthy.');
        console.error(err.message || err);
        const stderr = started.getStderr().replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]+/g, '[redacted]');
        if (stderr.trim()) console.error(stderr.trim());
        process.exitCode = 1;
        return;
      }
    } else {
      await waitForHealth(apiBase, 5000);
    }

    const { failures, results } = await runAdminReadChecks({
      apiBase,
      adminKey,
      participantId,
      sessionId,
      unlimitedParticipantId,
      bookingId,
      supabase,
    });

    for (const row of results) {
      console.log(`PASS ${row.name} HTTP ${row.status}`);
    }

    if (failures.length) {
      console.error('\nAdmin-read smoke failed:');
      for (const line of failures) console.error(`- ${line}`);
      process.exitCode = 1;
      return;
    }

    console.log(`\n${results.length} admin-read checks passed (local only).`);
  } finally {
    await stopChild(started?.child);
  }
}

main().catch((err) => {
  console.error(err.code === 'TU_TEST_PRODUCTION_TARGET' ? err.message : err);
  process.exitCode = 1;
});
