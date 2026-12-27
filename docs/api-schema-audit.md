# API ↔ Supabase schema audit (live verification)

**Historical audit date:** 2026-09-14 (original audit 2026-05-29)  
**Current migration-status refresh:** 2026-09-24

**Product map:** [api-capability-audit.md](./api-capability-audit.md) (notifications, finance, scheduling).  
**Project:** Temple Underground — Supabase `jhxzecxkccqlgyazhsnb` (production, live traffic)
**Audited API:** `services/api` (this repo — the deployed admin/waiver API)
**Method:** Live introspection of the production database (tables, views, functions,
columns, check constraints) cross-checked against every route in
`services/api/src/routes/**` and the services/lib it calls.

> This is the authoritative API repo. The `admin/` repo's `services/api` scaffold was
> retired in favor of this service — do not re-introduce a second backend.
>
> **Status note (2026-12-15):** production `schema_migrations` (read-only, 2026-12-14) lists every repository migration through `20261212114245`, including scheduling v2, placeholders, billing ledger, recurrence, prepaid enrollment, invoice `sent`, and anniversary billing. The project is **not** paused. Use [current-state.md](./current-state.md) for operational status. Historical audit paragraphs below stay as 2026-09 evidence.

---

## TL;DR

The API code is **structurally aligned** with the database: every RPC it calls, every
view it reads, and every column it writes exists in the live schema with matching names,
types, and check-constraint vocabularies.

All expected schema changes are present in production. `list_migrations` (2026-09-03)
returns `0001`–`0020` plus `20260608191715_marketing_leads_first_last_name`. The repo
file is now `20260608191715_marketing_leads_first_last_name.sql` so the version id
matches live history. A later `db push` will not re-apply that SQL. Those migrations were pending at the time of the audit; production verification on 2026-09-24 confirms they and the later migrations through `20260921221500` are now applied.

Remaining work is **operational smoke-testing** (finance, scheduling, subscriptions) and
**engineering hardening** (non-transactional write paths — see §3).

---

## 1. Migration status

`list_migrations` on the live project (2026-09-03) returns **`0001`–`0020`** plus
timestamped migration **`20260608191715`**. The repo now uses that same version
prefix for the marketing-lead name split. Later files `20260914150818` (waiver
idempotency, formerly `0022`), `20260914185843` (staff RBAC, formerly `0023`),
and `20260914202053` (`generate_sessions`, formerly `0024`) are applied in production.

This environment could not re-query production on 2026-09-14 (no Supabase MCP,
service-role key, or CLI access token). Filenames were aligned to the last
verified live versions. Production `schema_migrations` was not rewritten, and
pending SQL was not pushed.

| Migration | Creates | API code that depends on it |
| --- | --- | --- |
| `0017_personal_finance_entries.sql` | table `personal_finance_entries` (+ checks, RLS, indexes) | `billing.js`: `POST/GET /billing/personal-finance-entries`, `POST .../:id/invoice-status` |
| `0018_fix_private_schema_grants_for_event_capture.sql` | `grant usage on schema private` + execute grants to `service_role` for event-capture functions | waiver submission path (`participants` INSERT → event-capture trigger → `private.*`) |
| `0019_charge_discounts.sql` | table `charge_discounts`, trigger `charge_discounts_set_applied_amount()`, discount-aware rewrite of `view_charge_net`, total-guard triggers, `charges.amount_cents` lock trigger | `billing.js`: `GET/POST /billing/charge-discounts` (and the discount line in the receipts "Formal billing" tab) |
| `0020_tier1_subscription_and_session_cancel.sql` | `sessions.cancelled_at`, RPC `create_subscription(...)`, updated `view_ops_today_sessions` | `billing.js`: `POST /billing/subscriptions`; `scheduling.js`: session list/get/create/patch + attendance upsert |
| `20260608191715_marketing_leads_first_last_name.sql` | `marketing_leads.first_name` / `last_name`; drops `name` | `POST /api/lead` |
| `20261124120000_placeholder_participants.sql` | `participants.is_placeholder`, `placeholder_reason`, `dob_is_placeholder`, `dob_placeholder_reason`; nullable `email`; RPC `create_placeholder_participant` | `POST /participants/placeholders`; `GET /billing/enrollment-board`; roster `is_placeholder` |
| `20261212114236_subscription_enrollment_initial_payment.sql` | RPC `create_subscription_with_initial_payment(...)` wrapping `create_subscription` + `record_payment` | `POST /billing/subscriptions` optional `initial_payment` / `prepaid` + `next_charge_date` |
| `20261212114242_invoice_sent_status.sql` | `invoices.status` allows `sent`; `invoices.sent_at` | `GET /billing/invoices?status=`, `POST /billing/invoices/:id/mark-sent`; listing/print payloads include `sent_at` |
| `20261212114245_subscription_anniversary_billing.sql` | `subscriptions.billing_day`; anniversary `generate_subscription_charges`; prepaid RPC `p_billing_day` | `POST /billing/subscriptions` optional `billing_day`; `PATCH /billing/subscriptions/:id`; list/detail `billing_day` |
| `20261215120000_generate_sessions_from_classes.sql` | unique `(class_id, starts_at)`; RPC `generate_sessions_from_classes` | `POST /api/admin/scheduling-v2/generate-sessions` (applied in production) |
| `20261215130000_booking_staff_actors.sql` | `bookings.booked_by` / `cancelled_by` / `checked_in_by` / `no_show_by` uuid FKs to `staff_users`; text labels on `*_label`; RPC `p_staff_user_id` | booking create/cancel/check-in/no-show (applied in production) |
| `20261215140000_class_credits.sql` | `gym_week_start`; `entitlement_credits.issued_by` / `week_start`; RPCs `class_credit_balance`, `adjust_class_credits` | `GET/POST /api/admin/scheduling-v2/participants/:id/credits` (needs owner OK before production apply) |
| `20261215150000_booking_credit_holds.sql` | `bookings.credit_state`; hold at book/promote, consume at check-in, release on early cancel; `p_override` | booking create/cancel/check-in (needs owner OK before production apply) |
| `20261215160000_late_cancel_no_show_credits.sql` | trigger `bookings_apply_credit_outcome`: late cancel and no-show consume a held credit | cancel / no-show (needs owner OK before production apply) |

**Verification (2026-09-03):**

```sql
select table_name from information_schema.tables
where table_schema='public' and table_name in ('personal_finance_entries','charge_discounts');
-- expect 2 rows

select column_name from information_schema.columns
where table_schema='public' and table_name='sessions' and column_name='cancelled_at';
-- expect 1 row

select proname from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and proname = 'create_subscription';
-- expect 1 row
```

---

## 2. Endpoint-by-endpoint alignment

Legend: **OK** = exists & matches.

### Billing (`routes/admin/billing.js`)

| Endpoint | DB objects | Status |
| --- | --- | --- |
| `POST /billing/external-counterparty-accounts` | `accounts` (insert; `status='active'`) | OK — `accounts.status` check allows `active`/`inactive` |
| `GET /billing/charge-discounts` | `charge_discounts` | OK |
| `POST /billing/charge-discounts` | `charge_discounts` (+ `view_charge_net`) | OK — see §3 note on `applied_amount_cents` |
| `POST /billing/charge-adjustments` | `charge_adjustments` | OK — `adjustment_type='write_off'`, `amount_cents>0` match checks |
| `POST /billing/payment-refunds` | RPC `record_payment_refund(p_payment_id,p_amount_cents,p_reason,p_created_by,p_idempotency_key)` | OK — signature matches exactly |
| `POST /billing/subscriptions` | RPC `create_subscription(...)`; optional `create_subscription_with_initial_payment(...)` | OK — 8-arg `create_subscription` unchanged (0020 / `20261201234420`); prepaid helper is `20261212114236` + `p_billing_day` in `20261212114245` (applied); `plan_id`/`start_date` aliases; `409 overlapping_active_subscription` |
| `PATCH /billing/subscriptions/:id` | `subscriptions.billing_day`, `next_charge_date` | OK (`20261212114245`, applied) |
| `POST /billing/subscription-plan-change` | RPC `change_subscription_plan_no_charge(...)` | OK (`20261201234413` + `20261201234424`, applied); next billing date |
| `POST /billing/generate-subscription-charges` | RPC `generate_subscription_charges(p_dry_run)` | OK (`20261201234420` + anniversary `20261212114245`, applied) |
| `POST /billing/charges`, `POST /billing/charges/:id/void`, `POST /billing/ledger/payments`, `POST /billing/invoices`, `GET /billing/invoices`, `POST /billing/invoices/:id/mark-sent` | `charges`, `invoices`, RPCs `record_ledger_payment` / `create_invoice_from_open_charges` | OK (`20261201234416` applied); `charges.source` from `20261201234420`; `sent` / `sent_at` from `20261212114242` |
| `GET /billing/enrollment-board` | `participants`, `account_members`, `subscriptions`, `waivers` | OK (`20261124120000` applied) |
| `POST /billing/subscription-upgrade` | RPC `upgrade_subscription_prorated(...)` | OK |
| `POST /billing/per-class/charge-from-attendance` | RPC `create_pay_per_class_charge(p_attendance_id,p_due_at,p_notes,p_created_by)` | OK |
| `POST /billing/per-class/upgrade-to-monthly` | RPC `upgrade_per_class_to_monthly(...)` | OK |
| `POST /billing/record-payment` | `charges`, `payments`, `payment_allocations`, `receipts`, `view_charge_net` | OK — see §3 atomicity caveat |
| `POST /billing/receipts/:id/void` | `receipts` (soft void) | OK |
| `POST /billing/receipts/issue-for-refund` | `payment_refunds`, `payments`, `receipts` | OK — satisfies `check_receipt_kind_refs` (money_out_refund needs payment_id + payment_refund_id) |
| `GET /billing/marketing-leads` | `marketing_leads` | OK |
| `GET/POST /billing/operating-expenses` | `operating_expenses` | OK — `category in (rent,utilities,other)` matches |
| `POST /billing/personal-finance-entries` | `personal_finance_entries` | OK |
| `GET /billing/personal-finance-entries` | `personal_finance_entries` | OK |
| `POST /billing/personal-finance-entries/:id/invoice-status` | `personal_finance_entries` | OK |

### Participants (`routes/admin/participants.js`)

| Endpoint | DB objects | Status |
| --- | --- | --- |
| `GET /participants/search` | `participants`, `account_members`, `accounts` | OK — preferred-account logic uses roles `payer`/`guardian` which match `check_account_member_role` |
| `POST /participants/placeholders` | RPC `create_placeholder_participant(...)` (`20261124120000`, applied) | OK — applied in production |
| `POST /participants/merge` | RPC `merge_participants(p_canonical_participant_id,p_duplicate_participant_id)` | OK |

### Reporting (`routes/admin/reporting.js`, `lib/reportingViewQuery.js`)

| Endpoint | DB objects | Status |
| --- | --- | --- |
| `GET /reporting/views/:slug` | 19 whitelisted views | OK — all 19 slugs resolve to existing views |
| `GET /reporting/summary/primary-kpis` | `view_analytics_primary_kpis_monthly` | OK — selected columns exist |
| `GET /finance/monthly-summary` | `view_analytics_revenue_waterfall_monthly`, `operating_expenses` | OK — `net_cash_collected_cents`, `month_start` exist |

All 19 reporting-view slugs were confirmed present in the live DB:
`view_analytics_primary_kpis_monthly`, `view_member_payment_board`,
`view_member_payment_reminders`, `view_orphan_waivers`, `view_orphan_waiver_summary`,
`view_charge_net`, `view_waiver_documents`, `participant_entitlement_status`,
`view_ops_today_sessions`, `view_ops_upcoming_access_issues`,
`view_ops_waiver_compliance_gaps`, `view_ops_ar_aging`,
`view_ops_unallocated_or_partial_payment_risk`,
`view_analytics_revenue_waterfall_monthly`, `view_analytics_subscription_movement`,
`view_analytics_attendance_utilization_weekly`, `view_analytics_entitlement_burn`,
`view_analytics_affiliate_program_performance`, `view_analytics_data_hygiene`.

### Scheduling (`routes/admin/scheduling.js`)

| Endpoint | DB objects | Status |
| --- | --- | --- |
| `GET /scheduling/sessions` | `sessions` | OK — includes `cancelled_at` (0020) |
| `GET /scheduling/sessions/:sessionId` | `sessions`, `attendance_records` | OK |
| `POST /scheduling/sessions` | `sessions` | OK — `check_session_times` enforced in API + DB |
| `PATCH /scheduling/sessions/:sessionId` | `sessions` | OK — supports reschedule, notes, soft cancel via `cancelled_at` |
| `POST /scheduling/sessions/:sessionId/attendance` | `attendance_records`, RPC `can_attend_group_session` | OK — upsert on `(session_id, participant_id)` |

### Waivers / viewer / public

| Endpoint | DB objects | Status |
| --- | --- | --- |
| `POST /api/lead` | `marketing_leads` | OK |
| `POST /api/waivers/submit` | `participants`, `accounts`, `account_members`, `waivers`, `emergency_contacts`, `waiver_medical_histories`, `audit_trails`, storage buckets, event ledger | OK — all insert payload columns exist; see §3 waiver atomicity caveat |
| `GET /api/admin/waivers` | `view_waiver_documents` | OK — selected columns exist |
| `GET /api/admin/waivers/:id` | `waivers`, `audit_trails` + signed storage URLs | OK |
| `GET /api/viewer/waiver-documents` | `view_waiver_documents` (Cloudflare Access) | OK |
| Discord notifications | `view_member_payment_reminders`, `marketing_leads` | OK — `reminder_bucket`, `name`, `actual_price`, etc. exist |

---

## 3. Notes & non-blocking observations

1. **`charge_discounts` `applied_amount_cents: 1` is intentional, not a bug.** `billing.js`
   inserts a placeholder `1`; migration `0019`'s `BEFORE INSERT` trigger
   `charge_discounts_set_applied_amount()` overwrites it server-side
   (flat = `least(gross, flat_amount_cents)`, percent = `floor(gross*bps/10000)`). The
   API then re-reads `view_charge_net.net_due_cents` for the response. **Do not "fix" the
   `1` to compute in JS** — that would double-handle the math and diverge from the DB
   source of truth.

2. **Some write paths are not atomic (all-or-nothing).** An **atomic** operation either
   completes every step successfully or rolls back as if nothing happened — the client
   never sees a half-finished state. These handlers perform **sequential** database/storage
   steps without a single Postgres transaction wrapping them:

   - **`record-payment`:** payment → allocations → receipt. A failure after the payment
     insert can leave a payment with partial/no allocations or no receipt.
   - **`POST /api/waivers/submit`:** storage uploads → waiver row → audit row (and related
     rows). A failure after storage upload or waiver insert can leave orphaned files or
     duplicate waivers if the client retries after a 500.

   Recommendation (future hardening, not an alignment issue): move multi-step writes into
   a single Postgres RPC (e.g. `record_payment(...)`) or add idempotency keys, mirroring
   `record_payment_refund`.

3. **Response envelope.** This API returns `200` with `{ ok: true, ... }` on success and
   `{ ok: false, error }` on failure. The receipts client (`adminFetch`) keys off
   `res.ok` (any 2xx) and reads `data.<field>` / `data.error`, so the envelope is
   consistent with the consumer. (The retired admin-repo spec described `201` for creates;
   the real API uses `200` — the design docs in the `admin/` repo reflect the real
   behavior.)

4. **Authorization model is correct.** `/api/admin/*` is gated by `x-admin-key`;
   `/api/viewer/*` uses Cloudflare Access JWT + email allowlist; the service uses the
   Supabase **service-role** client (bypasses RLS), so each route is responsible for its
   own authz. No admin route bypasses the key.

---

## 4. Production usage snapshot (live, 2026-09-03)

Counts confirm **live production traffic**. Integrity checks were clean:

| Check | Result |
| --- | --- |
| participants | 32 |
| participants merged (`merged_into_participant_id` set) | 0 |
| participants with no `account_members` link | **0** (every participant is tethered to an account) |
| waivers | 36 |
| waivers with null `participant_id` | **0** |
| waivers with no matching `audit_trails` row | **0** |
| audit_trails | 12 |
| charges / payments / receipts | 0 / 0 / 0 (formal billing not yet exercised) |
| subscriptions / sessions / attendance | 0 / 0 / 0 |
| personal finance / operating expenses / marketing leads | 0 / 0 / 0 |

The 2026-09-03 refresh checked usage counts and migration/schema presence; it did not rerun
every integrity query from the 2026-06-01 audit. See the workspace
`docs/current-state.md` for the current verification boundary.

---

## 5. Action checklist

- [x] **Apply migrations `0017`–`0020`** to the live project (confirmed 2026-06-01).
- [x] Verify `personal_finance_entries`, `charge_discounts`, `sessions.cancelled_at`, and
      `create_subscription` exist on production.
- [x] Smoke-test finance endpoints (personal-finance, charge-discounts, record-payment). (API-VAL-001, local Supabase + local API)
- [x] Smoke-test Tier 1 endpoints (scheduling CRUD, subscription enrollment, cron auth). (API-VAL-002, local Supabase + local API; Discord webhook unset → `discord_webhook_not_configured`)
- [ ] (Optional hardening) Wrap `record-payment` and waiver submit in atomic RPCs or add
      idempotency keys.
- [x] Historical schema-alignment note archived at
      `docs/archive/working/schema-changes-and-admin-api-alignment.md` (pinned to
      `0001`–`0012`; not current truth).
