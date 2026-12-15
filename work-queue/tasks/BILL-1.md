# BILL-1 — Automated subscription charges

- Status: **done**
- Lane: automation
- Depends on: API-AUTO-003, API-AUTO-004
- Production writes: no
- Branch from: `develop` as `noble-6/bill-1-subscription-autocharge-0f1d`
- Release: Release 4 (Automated subscription charges), stack 1 of 1

## Agent prompt

Let the existing scheduler/cron auth path (`x-cron-secret` / `CRON_SECRET`) call
the plan-based subscription charge generator through a dedicated endpoint.
Keep it off by default behind `SUBSCRIPTION_AUTOCHARGE_ENABLED`. Idempotent via
existing `generate_subscription_charges` uniqueness. Dry-run without writes.
Fail-soft Discord summary (count + total, no last names). Wire the Cloudflare
Worker schedule in config; do not create cloud resources.

## Allowed paths

- `services/api/src/routes/admin/billing.js`
- `services/api/src/index.js`
- `services/api/src/index.admin-cron-mount.test.js`
- `services/api/src/lib/subscriptionAutocharge.js`
- `services/api/src/lib/subscriptionAutocharge.test.js`
- `services/api/src/lib/staffAuth.test.js`
- `services/api/src/routes/admin/generate-autocharge-subscriptions.test.js`
- `services/api/.env.example`
- `workers/billing-cron/`
- `docs/admin-api.md`
- `docs/current-state.md`
- `docs/use-guide.md`
- `docs/deployment.md`
- `docs/database-overview.md`
- `docs/api-capability-audit.md`
- `AGENTS.md`
- Shared queue files

## Acceptance

- Dedicated cron endpoint; flag default false → 200 disabled no-op, no RPC
- Dry-run reports would-create without writing
- Second apply is `created: 0`
- Missing/wrong secret → 401
- No migration
