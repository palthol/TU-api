# API task claim

- Task ID: `BILL-1`
- Owner: Cursor Cloud Agent
- Claimed at: `2026-12-15T18:38:00Z`
- Base branch: `develop`
- Base commit: `873d7a85af3cac591df3f939b78897dc5a95865c`
- Production write authorized: no
- Status: `done`

## Scope and allowed files

- `services/api/src/routes/admin/billing.js`
- `services/api/src/index.js`
- `services/api/src/index.admin-cron-mount.test.js`
- `services/api/src/lib/subscriptionAutocharge.js`
- `services/api/src/lib/subscriptionAutocharge.test.js`
- `services/api/src/lib/staffAuth.test.js`
- `services/api/src/routes/admin/generate-autocharge-subscriptions.test.js`
- `services/api/.env.example`
- `workers/billing-cron/`
- `docs/admin-api.md`, `docs/current-state.md`, `docs/use-guide.md`, `docs/deployment.md`, `docs/database-overview.md`, `docs/api-capability-audit.md`, `docs/recurring-billing-obligations.md`
- `AGENTS.md`
- Shared queue files

## Verification evidence

`HEAD` at claim time matched `origin/develop` = `873d7a85af3cac591df3f939b78897dc5a95865c`.

### Commands

1. `npm --workspace services/api run test` — exit 0; **621/621** (63 files).
2. Root `npm test` — exit 0; same Vitest plus three offline selftests.
3. `git diff --check` — exit 0.
4. No `supabase db push`, no Cloudflare/Render resource create, no production contact.

### What shipped

- `POST /api/admin/billing/autocharge-subscriptions` on `requireAdminOrCron`.
- Default `SUBSCRIPTION_AUTOCHARGE_ENABLED` off → 200 `{ disabled: true, created: 0 }`, no RPC.
- Flag on → `generate_subscription_charges(p_dry_run)`. Dry-run writes nothing and skips Discord. Apply posts count + total only.
- Worker retargeted to this route; wrangler cron `0 12 * * *`; Worker not deployed.

## Handoff or blocker

`done`. Owner must still: deploy Worker, set `CRON_SECRET` / `DISCORD_WEBHOOK_URL` / `SUBSCRIPTION_AUTOCHARGE_ENABLED` on the API. No migration.
