# Database overview: what to expect and further optimizations

Summary of repository schema and optional next steps. Obligation billing schema (`20260930063526` onward) is applied in production; obligation rows were not backfilled. The billing Worker is still **not deployed**; `wrangler.jsonc` now lists `0 12 * * *` for plan-based autocharge (BILL-1), not obligation generation. See [recurring-billing-obligations.md](recurring-billing-obligations.md).

Corrective migration `20261003045729_serialize_subscription_enrollment.sql`
preserves legacy enrollment and initial-charge contracts but adds a participant
row lock shared with covered enrollment and an inclusive-date overlap check.
No historical data is changed. Local real-Supabase evidence is recorded in
[the 2026-10-03 validation report](obligation-validation-attempt-2026-10-03.md).

---

## 1. What the current setup provides

### 1.1 Data model (in short)


| Area                      | Tables / objects                                                                                                                      | Purpose                                                                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Waivers**               | `participants`, `waivers`, `emergency_contacts`, `waiver_medical_histories`, `audit_trails`                                           | Signup flow; a participant may have multiple waiver rows (medical + emergency contact per submission), plus an audit row per submission. `participants.is_placeholder` / `placeholder_reason` and `dob_is_placeholder` / `dob_placeholder_reason` (`20261124120000`, applied) mark name-only members created before a signed waiver. Unknown DOB uses stand-in date `1900-01-01` (`placeholder_date_of_birth()`). `email` may be null for placeholders. RPC `create_placeholder_participant` is service_role only. |
| **View**                  | `view_waiver_documents`                                                                                                               | One row per waiver with participant, medical, emergency contact, and latest audit — used for PDF generation and reporting.                                               |
| **Accounts & billing**    | `accounts`, `account_members`, `plan_definitions`, `plan_entitlements`, `subscriptions`, `billing_obligations`, `billing_obligation_participants`, `charges`, `payments`, `payment_allocations`, `invoices`, `invoice_charges` | One account (payer) can have many participants; plans define price and entitlements; subscriptions link account+participant to a plan for access; explicit obligations own recurring amounts/cycles; charges and payments are ledgers. Formal `invoices` (`INV-0001`, …) are applied (`20261201234416`). Status `sent` and `sent_at` are added by `20261212114242` (applied). |
| **Schedule & attendance** | `schedule_templates`, `sessions`, `session_content`, `bookings` (v2 staff roster), `attendance_records`, `private_usage`, `entitlement_credits`, `access_overrides`, `classes` (v2 catalog) | Recurring schedule, concrete sessions, who attended; private minutes; bonus class credits; time-limited overrides. Scheduling v2 weekly class catalog is `classes` (`20261101100000`, applied), with optional `description` and nullable `sessions.class_id` (`20261113175150`). `duration_minutes` is the class default duration. `session_content` (`20261101101000`) holds per-session notes, an https video link, and visibility. `bookings` (`20261113190000`) is the staff-operated roster (capacity, waitlist, late-cancel, check-in, no-show) on existing `sessions` rows; optional `sessions.capacity` falls back to `classes.capacity`. Staff UUID actors (`booked_by` / `cancelled_by` / `checked_in_by` / `no_show_by`) are applied (`20261215130000`). Weekly occurrences can be materialized via `generate_sessions_from_classes` (`20261215120000`, applied). Class credits reuse `plan_entitlements` + `entitlement_credits` (`issued_by`, `week_start`; `20261215140000`, needs owner OK). Booking holds live on `bookings.credit_state` (`20261215150000` / `20261215160000`, need owner OK): hold at book, consume at check-in / late cancel / no-show, release on early cancel. v1 `attendance_records` is unchanged. |
| **Admin**                 | `app_admin`, `private.is_admin()`, RLS on all tables                                                                                  | Only users listed in `app_admin` (or the service role) can read/write.                                                                                                   |


### 1.2 What works out of the box

- **Waiver flow**
Create participant and waiver (and related rows); query `view_waiver_documents` for PDF/reporting. RLS: admin-only. Staff may also create placeholder participants (`create_placeholder_participant`) who can book/check in before a waiver exists.
- **Placeholder enrollment**
  Atomic create of participant + account (new or existing) + membership, optionally `create_subscription` with `create_initial_charge := false`. Duplicate unmerged `full_name` raises `duplicate_name`. Migration `20261124120000` is applied in production.
- **Prepaid enrollment**
  Optional `POST /billing/subscriptions` `initial_payment` / `prepaid` calls `create_subscription_with_initial_payment` (`20261212114236`, applied) so the first-period charge is paid and allocated in the same transaction as enrollment.
- **Billing**
  - Create accounts, plans, subscriptions; create charges and payments manually or via your app.
  - **Monthly charge generation:** `generate_subscription_charges(dry_run)` (migration `20261201234420`, applied) bills active subscriptions from `next_charge_date` at the catalog plan price. Contract `term_end` / `billing_mode` (`monthly` or `upfront`) live on `subscriptions`. Unique `(subscription_id, period_start)` prevents double-charging a period. `charges.source` is `subscription` / `enrollment` / `manual` / `proration`. Nullable `billing_day` (`20261212114245`, applied) keeps calendar-month ends when null and uses anniversary clamp when 1–31. `generate_monthly_charges()` still reads only explicitly active `billing_obligations` (empty in production).
  - **Worker cron:** `workers/billing-cron/` now targets plan-based
    `POST /api/admin/billing/autocharge-subscriptions` (`0 12 * * *` UTC in
    config). The Worker is not deployed. The API no-ops until
    `SUBSCRIPTION_AUTOCHARGE_ENABLED` is true. Obligation rows were not
    backfilled. See [design and remaining gates](recurring-billing-obligations.md).

- **Entitlements**
  - **View:** `participant_entitlement_status` — per participant, per entitlement: usage (sessions or minutes), credits, `has_availability`, `remaining`. Respects `reset_rule` (e.g. calendar week) and active `access_overrides`.
  - **Helper:** `can_attend_group_session(participant_id, session_label)` — returns true if the participant has an active override or a group-session entitlement with availability (optional session label filter).
- **Security**
  - RLS on every table; only admins (and service_role) get access.
  - Views use `security_invoker = on`; functions use `search_path = public`.
  - First admin: insert into `app_admin` via Dashboard SQL with the **service_role** key.

### 1.3 What the DB does *not* do by itself

- **Charge generation** — Plan recurrence: call `generate_subscription_charges()`, owner/finance `POST /api/admin/billing/generate-subscription-charges`, or the cron route `POST /api/admin/billing/autocharge-subscriptions` (off until `SUBSCRIPTION_AUTOCHARGE_ENABLED`). Migration `20261201234420` (applied) schedules `pg_cron` job `generate_subscription_charges_daily` only when the extension is installed; local stacks without `pg_cron` skip it. Obligation `generate_monthly_charges()` is separate.
- **Other recurring cadences** — Obligations are monthly/USD only. The existing per-class attendance RPC remains separate.
- **Payment collection** — Obligation generation records debt; it does not debit a card. Existing Stripe webhooks and manual payment recording use the same ledger.
- **Public waiver submission** — Waiver tables stay admin-only at the RLS layer. Participants submit through `POST /api/waivers/submit`, which uses the API’s **service role**. Do not add anonymous RLS write policies unless that is an explicit product change.
- **Auth** — Supabase Auth handles login; `app_admin` only decides who can access **data** in this project.

---

## 2. Indexes and performance (current + one extra)

Already in place in production (verified 2026-09-24: `0001`–`0020` plus all timestamped migrations through `20260921221500`):

- Core FKs and common filters: participants (email, full_name); waivers (participant_id, signed_at_utc); audit_trails (participant_id, waiver_id + created_at); emergency_contacts, waiver_medical_histories; accounts (status); subscriptions, charges, payments, payment_allocations, sessions, attendance_records, private_usage, access_overrides, entitlement_credits; plan_entitlements (plan_definition_id).
- Billing: non-unique partial index on `charges(subscription_id, coverage_start)` where `status != 'void'`, plus unique index `uq_charges_monthly_period_coverage_nonvoid` for non-void `charge_kind = monthly_period` rows (`20260921221500`).
- Views: indexes support `view_waiver_documents` (latest audit per waiver) and `participant_entitlement_status` (entitlements, usage, credits, overrides).

So you can expect:

- **Small/medium data:** Queries and the two main views should stay fast.
- **Large data (e.g. 100k+ waivers, millions of attendance rows):** Still fine for normal admin usage; if the entitlement view is hit very often, consider a materialized view (see below).

---

## 3. Optional further optimizations

Only consider these if you see real slowness or plan for much higher load.


| Option                                                     | When to consider                                                                                 | Effort                                                                                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| **Materialized view for `participant_entitlement_status`** | Dashboard or API hits this view a lot and near–real-time isn’t required.                         | Create mat view, refresh on a schedule (e.g. every 5–15 min) or after relevant writes.                          |
| **Scheduled refresh job**                                  | You want “good enough” freshness for entitlement display without recalculating on every request. | Use pg_cron (or external cron) to run `REFRESH MATERIALIZED VIEW CONCURRENTLY participant_entitlement_status;`. |
| **Expression index on sessions**                           | You often filter “sessions this week” by `date_trunc('week', starts_at)`.                        | `create index ... on sessions (date_trunc('week', starts_at));`                                                 |
| **Partial index on active plans**                          | Dashboard almost always filters `plan_definitions` by `is_active = true`.                        | `create index ... on plan_definitions (...) where is_active = true;`                                            |
| **ANALYZE after bulk loads**                               | You import large batches of data (participants, waivers, attendance).                            | Run `ANALYZE participants;` (etc.) or rely on autovacuum/analyze.                                               |


No need to add these unless you have a concrete performance or scaling requirement.

---

## 4. Summary

- **Functionality:** Waiver capture, waiver document view, accounts/plans/subscriptions, charges and payments (manual or via your app), monthly charge generation when you call it, entitlement view and “can attend” helper, admin-only RLS, secure views and functions.
- **Expectations:** DB is ready for admin-driven use and for the dashboard/API to rely on the views and functions above. Charge generation and payment recording are under your control (cron + app).
- **Optimizations:** Indexing is in good shape; add a materialized view and/or scheduled refresh only if the entitlement view becomes a bottleneck.

## Obligation schema (applied; no production backfill)

`billing_obligations` has a required payer FK, immutable economic terms, draft/active/paused/ended states, explicit billing start, exclusive replacement cutoff, and audited lifecycle transitions. `billing_obligation_participants` is informational. Both tables enable RLS and grant access only to the service role. `charges.billing_obligation_id` uses a composite FK with `account_id`; the new unique index includes all statuses. The existing subscription monthly-only index is retained.

Existing member payment boards/reminders remain subscription-based and exclude obligation charges. Account receivable and charge net-due views still work. An operator reporting/UI decision is a deployment gate; do not assign the entire household charge to every participant.


Follow-up migration `20261001080133_obligation_reporting_entitlements.sql` adds
`view_payer_charge_board` and `view_payer_payment_reminders` (invoker, service-role
only), and atomic `enroll_obligation_entitlement` (service-role only). Reports
include all ledger charges without participant fan-out and use `view_charge_net`
minus allocations. The entitlement RPC creates no debt and never updates
obligation terms. Chained replacement cutovers must be at or after the predecessor's
billing start. No new table, backfill, or ledger is introduced by this follow-up.
