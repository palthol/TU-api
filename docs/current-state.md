# API current state

**Verified:** 2026-11-09 (CI pgTAP job gated on `supabase/**` and `.github/workflows/ci.yml`); 2026-11-01 (GitHub Actions CI added: Vitest + waiver schema guard on PR/`develop`/`main`; local-only pgTAP job); 2026-10-29 (merged `origin/develop` into `cursor/custom-household-billing`; owner-approved deletion of remote `chore/subscription-backfill-2026-09`); 2026-10-24 (work-queue refresh against git history, PRs #41–#47, tag `v1.1.0`; Discord waiver summaries released to `main`; Discord digest **live cron needs verification**); 2026-10-03 (local obligation implementation; 191 API tests and 177 isolated PostgreSQL/pgTAP assertions; no production access); 2026-09-29 (Cloudflare Worker source added; production deployment remains gated); 2026-09-24 (production migration history, production row-count snapshot, billing scheduler decision, subscription-generator limitations); 2026-09-21 (billing uniqueness scope and per-class conversion anchor); 2026-09-16 (Stripe webhook → `record_payment`); 2026-09-14 (Discord cron runbook; staff RBAC; schedule templates); 2026-09-05 (deploy inventory)
**Repository:** `palthol/TU-api`  
**Production database:** Supabase `jhxzecxkccqlgyazhsnb`  
**Deployed API:** Render — `https://api.templeunderground.com` (see [deployment.md](./deployment.md))

This is the API repository's status source of truth. Use `admin-api.md` for request and
response contracts and `api-schema-audit.md` for detailed schema evidence.

**Local verification update — 2026-10-03:** branch `cursor/custom-household-billing`,
commit `0c97a4cce45cb69bf2c86d690f5152ef1b3a0708` plus uncommitted corrective migration
`20261003045729`. Real Docker/Supabase PostgreSQL 17.6 replayed all 31 migrations;
191 API unit tests, 177 pgTAP assertions, populated-history preservation/reapplication,
and 22 live database/HTTP/concurrency scenarios passed. The original mixed-enrollment
gap was reproduced and fixed with a shared participant lock and overlap rejection.
The 2026-10-01 Docker/HTTP/concurrency blockers below are historical, not current.
No production contact, commit/push, deployment, backfill or cron enabling occurred.
See [the full validation report](obligation-validation-attempt-2026-10-03.md).

## Status

| Domain | Status | Evidence | Qualification |
| --- | --- | --- | --- |
| Deployment / health | verified | Live `/health` and `/health/deep` on public host | Render dashboard service ID not readable via MCP |
| Waiver submission | verified | 32 participants and 36 waivers in production | Only workflow proven by production usage |
| Schema | verified for the 2026-09-24 production set; obligation, scheduling-v2, placeholder, and subscription-recurring migrations in-repo only | Production `list_migrations` checked 2026-09-24 | Applied: `0001`–`0020`, `20260608191715`, `20260914150818`, `20260914185843`, `20260914202053`, `20260916174649`, `20260916225225`, `20260921185003`, `20260921221500`. **Not applied:** `20260930063526`, `20261001080133`, `20261003045729` (payer obligations, reporting/entitlements, serialized enrollment), scheduling-v2 (`20261101100000`–`20261113190000`), placeholder participants (`20261124120000`), plan-change (`20261201234413`), billing ledger invoices (`20261201234416`), subscription recurring billing (`20261201234420`, `20261201234424`), prepaid enrollment (`20261211184500`), invoice sent status (`20261211191000`), anniversary billing (`20261211200000`). Production schema writes remain unauthorized. Production project `jhxzecxkccqlgyazhsnb` is paused and must not be unpaused or written. |
| Public/admin routes | implemented | Routes mounted; API suite passes 18/18 | Most business routes lack integration tests |
| Reporting | obligation-aware backend validated locally | Real PostgREST payer views, payment balances, both reminder consumers with loopback transport stub; legacy contracts retained | Sibling frontend adoption and operator review pending |
| Billing/receipts | explicit payer obligations validated locally; deployment gated | 177 real PostgreSQL assertions and 22 live scenarios include generation/lifecycle races, independent payer cycles and atomic payment/reporting flows | No production changes or verification on 2026-10-03. No production obligation backfill/activation. Worker cron list remains empty. Sibling frontend adoption, operator review and explicit rollout approval remain gates. |
| Subscriptions | plan-based recurrence in-repo; not applied to production | `20261201234420` adds `next_charge_date`, contract `term_end` / `billing_mode`, `charges.source`, unique `(subscription_id, period_start)`, and `generate_subscription_charges`. `POST /billing/generate-subscription-charges` supports `dry_run`. Plan change (`20261201234424`) takes effect at the next billing date. Optional prepaid enrollment (`20261211184500`, `create_subscription_with_initial_payment`) records payment + allocation + receipt with the initial charge. Anniversary `billing_day` (`20261211200000`) keeps calendar-month billing when null and clamps anniversary periods when set. Enrollment/conversion/proration/per-class regressions remain. | Do not `db push` `20261201234420`, `20261201234424`, `20261211184500`, or `20261211200000`. Obligation `generate_monthly_charges()` is unchanged. Placeholder enrollment stays in-repo (`20261124120000`). |
| Scheduling | v1 schema applied; production data empty; v2 classes, A2 Eastern cancel, A3 session content, the class/session link, and staff booking are in-repo only | `20260914202053` (`generate_sessions`) is applied. A1 classes CRUD + public 14-day occurrences are in-repo (`20261101100000`). A2 (`20261101100500`) converts template wall-clock times as America/New_York and makes `cancel_session` idempotent. A3 (`20261101101000`) adds `session_content` (notes, https video, visibility). `20261113175150` adds `classes.description` and nullable `sessions.class_id`. `20261113190000` adds `bookings`, optional `sessions.capacity`, and staff booking RPCs (waitlist auto-promote, 3h late-cancel). Roster participant objects include `is_placeholder`. Booking and check-in do not inspect waiver rows, so placeholders can attend before signing. | Production still has 0 sessions and attendance rows, so A2 does not rewrite stored sessions. **Do not** `db push` `20261101100000`, `20261101100500`, `20261101101000`, `20261113175150`, `20261113190000`, or `20261124120000` until an operator applies them. Apply `20261101100500` before deploying an API build that calls `cancel_session`. Apply `20261101101000` before deploying an API build that reads `session_content` (admin content routes and `GET /api/calendar/occurrences`). Apply `20261113175150` before deploying an API build that selects `sessions.class_id` (session routes and `GET /api/calendar/classes`). Apply `20261113190000` before deploying an API build that calls booking RPCs or selects `sessions.capacity`. Apply `20261124120000` before deploying an API build that selects `participants.is_placeholder` or calls `create_placeholder_participant`. Bookings attach to existing session rows; weekly occurrences are not auto-materialized. No charges or credit holds in this slice. **Entitlement:** default `enforce_entitlement: true` blocks when `can_attend_group_session` is false; `enforce_entitlement: false` bypasses that check. |
| Notifications | needs verification | Discord routes exist; Render cron runbook in [deployment.md](./deployment.md); no in-repo scheduler (`render.yaml` absent). 2026-10-24: Render MCP tool discovery failed; Render CLI not installed; cannot list Dashboard cron jobs. Last documented check 2026-09-14: MCP unauthorized and no live job created from API-AUTO-002. | Digest remains documented as once daily (`0 13 * * *` UTC). Dedicated `payment-reminders` cron **not** scheduled in the runbook (same overdue / due-soon list as digest). Do not treat “live cron not enabled” as re-confirmed. |
| On-demand waiver PDF | implemented, unwired | Renderer/route tests pass | Active admin UI uses stored signed PDF URLs |
| Non-prod validation env | documented | [validation-environment.md](./validation-environment.md) | Local Supabase + local API only; production `jhxzecxkccqlgyazhsnb` is out of bounds |

## Production snapshot

Read-only production inspection on 2026-09-24 returned: participants 32; waivers 36; staff_users 0; subscriptions, sessions, attendance, charges, payments, receipts, personal-finance entries, operating expenses, and marketing leads all 0. No production writes were performed during this verification.

No production writes were performed. Deployed Express host is **Render** at
`https://api.templeunderground.com` (also
`https://temple-underground-signup.onrender.com`). Read-only health checks on
2026-09-05: `GET /health` → `{ok:true}`; `GET /health/deep` → `{ok:true,db:true}`.
Live CORS responds with `Access-Control-Allow-Origin: *`. Env **names** only are listed
in [deployment.md](./deployment.md) and `services/api/.env.example`.

## Known gaps and risks

- `record-payment` uses service-role RPC `record_payment` (payment + allocations + optional receipt in one transaction; optional `idempotency_key`). Migration `20260916174649` is applied in production. The sequential fallback remains compatibility code for databases missing the RPC; public Stripe webhooks never use that fallback. Live Stripe endpoint registration was not re-verified during the 2026-09-24 database/documentation audit.
- Waiver submit is retry-safe for the same intent via optional client
  `idempotency_key` or a derived key (identity + `content_version` + signature
  hash). Duplicate POSTs replay the original success envelope and do not create
  extra waivers or accounts (API-HARD-002). Storage + DB remain non-atomic:
  orphan signature/PDF objects and missing related rows are still possible if
  the first attempt dies mid-flow.
- `npm ci` succeeds after develop’s 2026-10-24 lockfile/security merge (`vite` 7.3.7, `vitest` 4.1.12 overrides). `npm audit` reports 0 vulnerabilities (2026-10-29).
- Historical note: 2026-09-03 dependency audit had 3 moderate findings; those were patched on develop (PR #49) without major bumps.
- Route-level billing, subscription, scheduling, and obligation suites pass using in-process fixtures; they do not prove production integration.
- Production's historical generator remains unchanged by this work. Locally, `20260930063526_account_billing_obligations.sql` implements explicit payer amounts, multiple obligations per account, stable anchored periods, and obligation-period uniqueness including voids. No legacy subscription is automatically charged by the new generator. See [design and lifecycle rules](recurring-billing-obligations.md).
- Worker deployment remains disabled (`triggers.crons = []`). Before approval, complete non-production Supabase/PostgREST/concurrent-run validation and operator agreement review. The in-memory PostgreSQL fallback ran real migrations and pgTAP, but does not validate multiple database connections or the Supabase HTTP layer.
- Additive payer reports now expose one row per charge with canonical outstanding debt and nested participant coverage; both Discord handlers consume payer reminders. Legacy member reports retain their old contracts. Sibling frontend adoption and operator review remain gates. Today-only covered entitlement changes create no charges; legacy paid upgrades are unchanged. Replacement cutovers require a shared boundary and cannot precede the predecessor billing start; unmatched anchor changes and missed periods/proration require explicit operator handling.
- Discord notifications: operator Render cron runbook is in [deployment.md](./deployment.md) (API-AUTO-002). **Live cron enablement needs verification** (2026-10-24): no `render.yaml`, Render MCP unavailable, last written check 2026-09-14 said no live job was created. Digest is the only recommended scheduled job; `payment-reminders` stays on-demand because it repeats digest’s overdue / due-soon list. Handlers have no last-run marker, so a manual Trigger Run plus the scheduled tick can still double-post.
- Schedule-template CRUD and recurring-session generation exist in-repo (API-SCHED-001); migration `20260914202053` is applied in production.
- Enrollment-only subscription backfill CLI (API-OPS-003): `npm run roster:export` / `npm run roster:backfill` in [subscription-backfill.md](./subscription-backfill.md). Default dry-run; `--apply` is gated and does not create charges or obligations. This documentation change does not record a production apply.
- Staff authorization is per-person hashed `x-admin-key` values with roles
  `owner` / `front_desk` / `finance` (API-AUTH-001 / API-ADR-005). The shared
  `ADMIN_API_KEY` remains an owner compatibility actor (`legacy_shared_key`)
  until operators rotate. Migration `20260914185843` is applied in production; there are currently no `staff_users` rows, so the shared compatibility key may still be operationally relevant.
- CORS defaults to `*` when `ALLOWED_ORIGIN` is absent; production currently reflects `*`.

## Verification baseline

- GitHub Actions CI (`.github/workflows/ci.yml`) now runs `npm ci`, `npm test` (Vitest), and `npm run guard:waiver-schema` on pull requests and pushes to `develop`/`main`. A separate job starts local Supabase (`supabase start` / `db reset --local`) and runs `supabase test db supabase/tests/database --local` only when `supabase/**` or `.github/workflows/ci.yml` change (job-level path filter; skipped required checks still report success). No production secrets or hosted-project tokens are used. The existing waiver/smoke workflow still runs and now also triggers on `develop`.
- `npm --workspace services/api test` / root `npm test`: **222/222 passing**, 21 files (2026-11-01, this CI branch). Historical: 222/222 (2026-10-29, after merging `origin/develop`); 191/191, 20 files (2026-10-01, obligation branch before Discord waiver tests).
- `npm run supabase:start` and `npm run test:billing-db`: local stack startup blocked by unavailable Docker/Podman; the CLI suite then reports connection refused at `127.0.0.1:54322`. No production connection was attempted.
- `TU_PGLITE_ROOT=/tmp/tu-billing-runtime/node_modules/@electric-sql/pglite TU_PGTAP_BUNDLE=/tmp/tu-billing-pg/pgtap.tar.gz node scripts/test-billing-pglite.mjs`: **165/165 pgTAP assertions passing** (37 legacy, 84 obligation, 44 reporting/integration). All repository migrations and catalog seed replay in a fresh in-memory PostgreSQL instance; the follow-up migration also reapplies successfully, and synthetic pre-existing subscriptions, charges, payments, and allocations survive both obligation migrations unchanged. RLS, private RPC grants, and service-role operations are exercised. See [reproduction instructions](validation-environment.md#isolated-postgresql-fallback-without-docker).
- `npm run guard:waiver-schema`: passing. `git diff --check`: passing.
- No production access, migration, seed, obligation activation, Worker deployment, queue modification, push, or merge occurred. Production evidence in the snapshot above remains dated 2026-09-24.
- Deploy inventory (API-OPS-001): public host + health documented in [deployment.md](./deployment.md) (2026-09-05).
- Discord cron runbook (API-AUTO-002): auth header `x-cron-secret` / env `CRON_SECRET`; digest `POST /api/admin/notifications/discord/daily-digest` at `0 13 * * *` UTC; `payment-reminders` not scheduled. Failure keys: `401 unauthorized`, `500 discord_webhook_not_configured`, `502 discord_*`. 2026-09-14 finding: live Render cron not created. 2026-10-24: cannot re-confirm Dashboard state (Render MCP unavailable).
- Validation environment (API-GATE-001): seed/cleanup procedure in [validation-environment.md](./validation-environment.md). Production project `jhxzecxkccqlgyazhsnb` and `https://api.templeunderground.com` are out of bounds for VAL writes.
- Waiver submit idempotency (API-HARD-002): Vitest covers first submit, duplicate replay, notification throw, unchanged validation errors, and a missing-column fallback so live submits still work before `20260914150818` is applied. Migration `20260914150818` (formerly `0022`) is applied in production.
- Staff RBAC (API-AUTH-001): Vitest covers missing/wrong key (`401 unauthorized`), shared-key owner compatibility, personal staff keys, finance/front_desk `403 forbidden`, cron `x-cron-secret` actor, and owner staff CRUD. Migration `20260914185843` (formerly `0023`) is applied in production.
- Schedule templates (API-SCHED-001): Vitest covers template create/update, generate-sessions, duplicate generate, and validation errors. Migration `20260914202053` (formerly `0024`) is applied in production.
- Atomic record-payment (API-HARD-001): Vitest covers RPC success, RPC failure with no leftover rows, idempotent retry, idempotency-key conflict, and missing-function sequential fallback. Migration `20260916174649` is applied in production.
- Stripe webhook (API-PAY-001): Vitest covers signature accept/reject, `payment_intent.succeeded` → `record_payment` (`method=card`, `issued_by=stripe_webhook`, `idempotency_key=stripe:pi_…`), duplicate event replay with one payment, unmatched metadata `400 unmatched_payment`, missing RPC `503` with no sequential inserts, ignored `charge.succeeded`, `refund.created` → `record_payment_refund`, and refund-before-payment `400 payment_not_found`. Migration `20260916225225` is applied in production. Env name `STRIPE_WEBHOOK_SECRET` only.

## Follow-up review evidence (2026-10-01)

Starting commit `da021cfd63b87a868947d03cb2f3e15d70488666`, same branch. New
migration `20261001080133_obligation_reporting_entitlements.sql` rejects chained
replacement cutovers before the predecessor's start, adds invoker payer reports,
and exposes a service-only no-charge entitlement RPC. API adds one owner/finance
route, two report slugs, and switches Discord handlers to issued-charge debt.
No production access, real notification sends, queue edits, push, merge, or deploy.
Worker `triggers.crons` remains empty. No rollout action is authorized by these repository changes.

Populated replay compares the complete original subscription, charge (excluding
the added null obligation column), payment and allocation JSON before/after both
obligation migrations and follow-up reapplication. It also verifies that the
migrations create no obligations and legacy automation creates no debt.
Single-session SQL tests and mocked API tests do not establish multiple-connection
serialization, PostgREST schema discovery/authentication, or Supabase integration.
Full commands and blockers are in `validation-environment.md`.

## Discord waiver contact feature (released 2026-10-14)

Released to `main` on 2026-10-14 via [PR #47](https://github.com/palthol/TU-api/pull/47); merged to `develop` the same day via [PR #46](https://github.com/palthol/TU-api/pull/46). Two Discord messages per newly persisted waiver: operator summary and separate vCard attachments. Medical wording is withheld because Discord channel permissions/consent are not established. Existing Slack layout, persistence and other notification workflows remain unchanged. Device import, real Discord attachment UI, and durable delivery remain unverified. Delivery receipts are process-local, not an outbox. See [discord-waiver-notifications.md](./discord-waiver-notifications.md) for actual guardian/medical mappings and limitations. PR #47 left “Production deploy after merge (Render)” unchecked; this refresh records the git release, not a verified Render deploy. No production data was read or written during this 2026-10-24 docs check.
