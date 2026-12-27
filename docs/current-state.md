# API current state

**Verified:** 2026-12-15 (production `schema_migrations` read 2026-12-14: all in-repo migrations through `20261212114245` are applied, including scheduling v2 and billing ledger/recurrence; project is **not** paused); 2026-11-09 (CI pgTAP job gated on `supabase/**` and `.github/workflows/ci.yml`); 2026-11-01 (GitHub Actions CI added: Vitest + waiver schema guard on PR/`develop`/`main`; local-only pgTAP job); 2026-10-29 (merged `origin/develop` into `cursor/custom-household-billing`; owner-approved deletion of remote `chore/subscription-backfill-2026-09`); 2026-10-24 (work-queue refresh against git history, PRs #41–#47, tag `v1.1.0`; Discord waiver summaries released to `main`; Discord digest **live cron needs verification**); 2026-10-03 (local obligation implementation; 191 API tests and 177 isolated PostgreSQL/pgTAP assertions; no production access); 2026-09-29 (Cloudflare Worker source added; production deployment remains gated); 2026-09-24 (production migration history, production row-count snapshot, billing scheduler decision, subscription-generator limitations); 2026-09-21 (billing uniqueness scope and per-class conversion anchor); 2026-09-16 (Stripe webhook → `record_payment`); 2026-09-14 (Discord cron runbook; staff RBAC; schedule templates); 2026-09-05 (deploy inventory)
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
| Schema | production history matches the repo through Release 2 (2026-12-15) | Owner confirmed `20261215120000` and `20261215130000` applied in production under those exact versions | Applied: `0001`–`0020` plus every timestamped file in `supabase/migrations/` through `20261215130000`. **Pending owner OK before prod apply:** `20261215140000`, `20261215150000`, `20261215160000` (class credits + holds + late/no-show consume). |
| Public/admin routes | implemented | Routes mounted; Vitest + local admin-read smoke | Seven stub surfaces still return `501 not_implemented` (see below). Staff can generate `sessions` from weekly `classes` and read class-credit balances (Release 3 SCH-5; production apply of `20261215140000` needs owner OK). |
| Reporting | obligation-aware backend validated locally | Real PostgREST payer views, payment balances, both reminder consumers with loopback transport stub; legacy contracts retained | Sibling frontend adoption and operator review pending |
| Billing/receipts | explicit payer obligations validated locally; deployment gated | 177 real PostgreSQL assertions and 22 live scenarios include generation/lifecycle races, independent payer cycles and atomic payment/reporting flows | No production obligation backfill/activation. Plan-based autocharge HTTP exists and is off by default (BILL-1). Worker not deployed. Sibling frontend adoption, operator review and explicit rollout approval remain gates. |
| Subscriptions | shipped on production schema (PRs #74–#88) | Plan recurrence (`20261201234420`), next-period plan change (`20261201234424`), prepaid enrollment (`20261212114236`), anniversary `billing_day` (`20261212114245`), ledger invoices (`20261201234416` / `20261212114242`), placeholders (`20261124120000`). `GET /billing/subscriptions/current` returns `id` and qualifies `plan_definitions!subscriptions_plan_definition_id_fkey` (PRs #86/#87, released #88). Dedicated cron `POST /api/admin/billing/autocharge-subscriptions` (BILL-1 / Release 4) reuses that RPC. | Obligation `generate_monthly_charges()` is unchanged and still empty in production. HTTP autocharge is **off** until `SUBSCRIPTION_AUTOCHARGE_ENABLED`. Worker `tu-billing-cron` is **not deployed**; wrangler lists `0 12 * * *`. |
| Scheduling | v2 schema + Release 2 applied in production (PRs #55–#71, #96–#101) | Classes catalog, Eastern `generate_sessions` / cancel, `session_content`, `classes.description` + `sessions.class_id`, staff `bookings` RPCs, `POST /api/admin/scheduling-v2/generate-sessions` (`generate_sessions_from_classes`). Bookings attach to existing session rows. **Entitlement:** default `enforce_entitlement: true` blocks when `can_attend_group_session` is false. Class-credit **balance**, **adjustments**, and booking **holds** reuse `plan_entitlements` / `entitlement_credits` (SCH-5/SCH-6). | Migrations `20261215120000` and `20261215130000` **are** applied in production. `20261215140000`–`20261215160000` need owner OK. Staff attendance reports are read-only (SCH-9). |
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
- Subscription autocharge Worker source now lists `0 12 * * *` and calls `POST /api/admin/billing/autocharge-subscriptions`. It is **not deployed**. The API no-ops until `SUBSCRIPTION_AUTOCHARGE_ENABLED` is true. No Cloudflare resource is created from this change. Obligation `generate_monthly_charges()` remains unscheduled.
- Additive payer reports now expose one row per charge with canonical outstanding debt and nested participant coverage; both Discord handlers consume payer reminders. Legacy member reports retain their old contracts. Sibling frontend adoption and operator review remain gates. Today-only covered entitlement changes create no charges; legacy paid upgrades are unchanged. Replacement cutovers require a shared boundary and cannot precede the predecessor billing start; unmatched anchor changes and missed periods/proration require explicit operator handling.
- Discord notifications: operator Render cron runbook is in [deployment.md](./deployment.md) (API-AUTO-002). **Live cron enablement needs verification** (2026-10-24): no `render.yaml`, Render MCP unavailable, last written check 2026-09-14 said no live job was created. Digest is the only recommended scheduled job; `payment-reminders` stays on-demand because it repeats digest’s overdue / due-soon list. Handlers have no last-run marker, so a manual Trigger Run plus the scheduled tick can still double-post.
- Schedule-template CRUD and recurring-session generation exist in-repo (API-SCHED-001); migration `20260914202053` is applied in production.
- Enrollment-only subscription backfill CLI (API-OPS-003): `npm run roster:export` / `npm run roster:backfill` in [subscription-backfill.md](./subscription-backfill.md). Default dry-run; `--apply` is gated and does not create charges or obligations. This documentation change does not record a production apply.
- Staff authorization is per-person hashed `x-admin-key` values with roles
  `owner` / `front_desk` / `finance` (API-AUTH-001 / API-ADR-005). The shared
  `ADMIN_API_KEY` remains an owner compatibility actor (`legacy_shared_key`)
  until operators rotate. Migration `20260914185843` is applied in production; there are currently no `staff_users` rows, so the shared compatibility key may still be operationally relevant.
- CORS defaults to `*` when `ALLOWED_ORIGIN` is absent; production currently reflects `*`.
- **Seven stub route groups still return `501 { ok: false, error: "not_implemented" }`:**
  `GET/POST /api/admin/scheduling-v2/class-types`,
  `GET/POST /api/admin/scheduling-v2/instructors`,
  `GET/POST/PATCH /api/admin/scheduling-v2/sessions` create/patch only (`GET` list/detail and `POST .../cancel` are implemented),
  `GET /api/calendar/class-types`,
  `GET /api/calendar/sessions`,
  `GET/POST /api/member/bookings`,
  `GET /api/member/me`.
  Release 2 SCH-1/SCH-2 add staff generate-sessions and v2 session list/cancel; remaining stubs stay unless the owner picks them.
- Release 3 (credits and reports, PRs #102–#107) is on `develop`. Class-credit migrations `20261215140000`–`20261215160000` still need owner OK before production apply. Release 4 (BILL-1) adds scheduled subscription autocharge with no migration. Remaining product work includes the `501` stubs and member self-booking. See [release-process.md](./release-process.md) and [work-queue/README.md](../work-queue/README.md).

## Verification baseline

- GitHub Actions CI (`.github/workflows/ci.yml`) runs `npm ci`, `npm test` (Vitest + offline selftests), and `npm run guard:waiver-schema` on pull requests and pushes to `develop`/`main`. A separate job starts local Supabase (`supabase start` / `db reset --local`) and runs `supabase test db supabase/tests/database --local` only when `supabase/**` or `.github/workflows/ci.yml` change. Another job, **admin-read smoke (local Supabase)**, starts the same stack and GETs enrollment board / subscriptions / plans / invoices / people / classes / sessions / bookings when API or schema paths change (catches PostgREST `PGRST201`). No production secrets or hosted-project tokens are used. The existing waiver/smoke workflow still runs and now also triggers on `develop`.
- `npm --workspace services/api test` / root `npm test`: **621 tests / 63 files** plus three offline selftests (2026-12-15, BILL-1). Historical: 610/61 (2026-12-15 Release 3); 567/56 (2026-12-15); 222/222, 21 files (2026-11-01); 191/191, 20 files (2026-10-01).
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

## Shipped since v1.1.0 (PRs #55–#88)

Billing and scheduling on `develop`/`main` through PR #88:

- Scheduling v2 scaffolding, weekly `classes`, Eastern session times, session content, class descriptions / `sessions.class_id`, staff booking (#55, #60, #66, #67, #70, #71).
- Admin cookie sessions, public POST hardening, Express 5, key-name reads (#56–#59, #63–#64).
- Placeholder participants, no-charge plan change, Cash App-style ledger, plan-based recurrence, prepaid enrollment, invoice `sent`, anniversary `billing_day` (#72, #74–#76, #81, #83, #84; release #85).
- PGRST201 `plan_definitions` embed disambiguation and current-subscription `id` (#86, #87; release #88).
- Migration filename alignment to production version ids (#77, #79).

## Discord waiver contact feature (released 2026-10-14)

Released to `main` on 2026-10-14 via [PR #47](https://github.com/palthol/TU-api/pull/47); merged to `develop` the same day via [PR #46](https://github.com/palthol/TU-api/pull/46). Two Discord messages per newly persisted waiver: operator summary and separate vCard attachments. Medical wording is withheld because Discord channel permissions/consent are not established. Existing Slack layout, persistence and other notification workflows remain unchanged. Device import, real Discord attachment UI, and durable delivery remain unverified. Delivery receipts are process-local, not an outbox. See [discord-waiver-notifications.md](./discord-waiver-notifications.md) for actual guardian/medical mappings and limitations. PR #47 left “Production deploy after merge (Render)” unchecked; this refresh records the git release, not a verified Render deploy. No production data was read or written during this 2026-10-24 docs check.
