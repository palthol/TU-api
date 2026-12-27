# Admin API — Temple Underground

Admin routes require header **`x-admin-key`** **or** a valid admin session cookie.
The header accepts either:

1. The shared env **`ADMIN_API_KEY`** (legacy compatibility — authenticates as
   actor `legacy_shared_key` with role `owner`), or
2. A personal staff key from `staff_users` (migration `20260914185843_staff_rbac.sql`; SHA-256 hashed).
   Roles: `owner`, `front_desk`, `finance`.

Cookie-session auth (`__Host-tu_admin_session`) authenticates as owner when the
cookie email matches `ADMIN_EMAIL`. Mutating cookie-auth requests also require
`Origin` in `ADMIN_ALLOWED_ORIGINS` (`403 csrf_failed`). `x-admin-key` callers are
unchanged and do not use the CSRF origin check.

Use HTTPS in production; never expose admin or staff keys in public frontends or
any `VITE_*` bundle (the `admin/apps/dashboard` merge UI is for trusted
operators only). Dashboard and receipts paste `x-admin-key` at runtime.

The standalone waiver viewer uses Cloudflare Access and does not consume an admin
key.

**Base URL:** same host as `services/api` (e.g. `http://localhost:3001`).

---

## Conventions

| Topic | Rule |
|--------|------|
| **Auth** | Header `x-admin-key`: shared `ADMIN_API_KEY` (owner compatibility) or a personal staff key; **or** a valid `__Host-tu_admin_session` cookie for `ADMIN_EMAIL`. Missing/wrong → `401 { ok: false, error: "unauthorized" }`. Role denied → `403 { ok: false, error: "forbidden" }`. Cookie-auth mutations without an allowlisted `Origin` → `403 csrf_failed`. Authenticated actor is `req.staff`; mutating admin requests append `staff_audit_events`. Public `POST /api/webhooks/stripe` is **not** admin-authenticated; it verifies Stripe-Signature against `STRIPE_WEBHOOK_SECRET` (API-ADR-006). |
| **Supabase** | Server uses **service role**; internal billing/affiliate RPCs (`record_payment`, `record_ledger_payment`, `create_invoice_from_open_charges`, `record_payment_refund`, `merge_participants`, `create_subscription`, `create_subscription_with_initial_payment`, `create_placeholder_participant`, `change_subscription_plan_no_charge`, `upgrade_subscription_prorated`, `upgrade_per_class_to_monthly`, `create_pay_per_class_charge`, `generate_monthly_charges`, `generate_subscription_charges`, `create_affiliation`, `record_payment_affiliate_credits`, `get_referrer_credit_balance`, `apply_credits_to_account`, `can_attend_group_session`) are **service_role execute only** (migrations `0007` through `0009`, `0020`, `20260916174649`, `20261124120000`, `20261201234413`, `20261201234416`, `20261201234420`, `20261201234424`, `20261212114236`). RPCs `change_subscription_plan_no_charge`, `record_ledger_payment`, `create_invoice_from_open_charges`, `generate_subscription_charges`, and `create_subscription_with_initial_payment` are applied in production (read-only check 2026-12-14). Anniversary `subscriptions.billing_day` is migration `20261212114245` (applied). Scheduling booking RPCs (`book_session`, `cancel_booking`, `check_in_booking`, `mark_booking_no_show`) are the same (`20261113190000`, applied). |
| **Cron / scheduler calls** | Discord notification routes, `POST /api/admin/billing/generate-monthly-charges`, and `POST /api/admin/billing/autocharge-subscriptions` also accept header `x-cron-secret` when **`CRON_SECRET`** is set on the API (in addition to `x-admin-key`). Scheduler calls authenticate as actor `cron`. Discord retains its Render Cron runbook. Plan-based subscription autocharge uses the Cloudflare Worker source in `workers/billing-cron/` (`0 12 * * *` UTC in `wrangler.jsonc`); the Worker is **not deployed**. The API no-ops until `SUBSCRIPTION_AUTOCHARGE_ENABLED` is true. |
| **Idempotency** | `POST .../record-payment` and `POST .../payment-refunds` accept optional `idempotency_key` (unique when set); replays return the same `payment_id` + `receipt_id` or `refund_id`. Public `POST /api/waivers/submit` accepts optional `idempotency_key` (unique when set) and otherwise derives a stable intent key; replays return the original success envelope. Stripe webhooks use Stripe event ids plus `stripe:pi_<payment_intent_id>` / `stripe:re_<refund_id>` as `record_payment` / `record_payment_refund` keys. |
| **Backdated charges** | When inserting charges manually (SQL or future endpoint), set `coverage_start`, `coverage_end`, and `due_at` to the real period; add a `notes` reason (e.g. entered after class) |
| **Partial payments** | Sum of `payment_allocations` for a charge must not exceed **net due** from `view_charge_net` (`gross - affiliate credits - write-offs`). Sum of allocations per `payment_id` must not exceed `payments.amount_cents`. Enforce in app logic when building allocation UIs |
| **Card / invoice** | Prefer exact-amount payment links; if overcharged, record a **refund** for the difference (no wallet / unapplied credit) |
| **Notifications** | Set **`DISCORD_WEBHOOK_URL`** and/or **`SLACK_WEBHOOK_URL`** on the API service. Waiver submission automation sends only to configured providers and never exposes webhook URLs to clients. |
| **Errors** | Failures are non-2xx `{ "ok": false, "error": "<machine_key>" }`. Postgres / PostgREST `message`, `details`, and `hint` are never returned. Shared constraint mappings live in the [error keys](#error-keys) list below. Route-specific keys already documented on each endpoint stay the same. |
| **Pagination** | Shared `parsePagination(query)`: omitted/empty `limit` defaults to **50**, `offset` defaults to **0**. Provided values must be integers (`limit` ≥ 1, `offset` ≥ 0); otherwise **`400 invalid_pagination`** — values are not silently coerced. `limit` above the route max is **clamped** (standard max **200**). Some list routes override the default/max (`GET /waivers` max 100; participant search default 8 / max 25; marketing-leads, operating-expenses, and personal-finance-entries default 100 / max 500). Reporting views keep their own silent-fallback parser. |

---

## Error keys

Database failures are mapped by Postgres / PostgREST code before any raw text is considered. Unknown SQL text becomes `internal_error`. RPC / application raises that already use a snake_case machine key keep that key.

| Key | HTTP status | When |
| --- | --- | --- |
| `related_record_not_found` | `400` (writes) or `404` (explicit read path) | Foreign-key violation (`23503`) |
| `already_exists` | `409` | Unique violation (`23505`), unless the route already documents a more specific key such as `email_taken` |
| `invalid_input` | `400` | Check / not-null / invalid-syntax (`23514`, `23502`, `22P02`) |
| `not_found` | `404` | PostgREST no-row `PGRST116` |
| `internal_error` | `500` | Unmapped database or driver error |
| `invalid_pagination` | `400` | Provided `limit`/`offset` is non-integer, `limit < 1`, or `offset < 0` |
| `rate_limited` | `429` | Public `POST /api/lead`, `POST /api/waivers/submit`, or `GET /api/calendar/occurrences` exceeded the per-IP window |
| `turnstile_failed` | `400` | `TURNSTILE_SECRET_KEY` is set and the Turnstile token is missing or siteverify failed |
| `payload_too_large` | `413` | Public POST JSON body exceeded the route limit |

Existing route-specific keys are unchanged. Common ones include `unauthorized`, `forbidden`, `csrf_failed`, `supabase_not_configured`, `server_error`, `charge_not_found`, `charge_account_mismatch`, `charge_is_void`, `allocation_exceeds_net_due`, `idempotency_key_conflict`, `template_not_found`, `class_not_found`, `session_not_found`, `content_not_found`, `booking_not_found`, `participant_not_found`, `already_booked`, `not_booked`, `booking_closed`, `capacity_not_configured`, `receipt_not_found`, `payment_not_found`, `email_taken`, `last_owner`, `overlapping_active_subscription`, `duplicate_name`, `account_not_found`, `same_plan`, `inactive_plan`, `no_active_subscription`, `plan_not_found`, `subscription_not_found`, `invalid_notes`, `invalid_session_label`, `invalid_cancel`, `query_min_length_2`, `query_too_long`, `nothing_owed`, `overpayment_not_allowed`, `charge_already_void`, `charge_already_paid`, `charge_has_payments`, `nothing_to_invoice`, `invoice_not_found`, `invoice_already_void`, `invalid_sent_at`, `invalid_invoice_status`, `invalid_billing_day`, `no_updates`, and `not_account_member`.

---

## Staff authentication (API-ADR-005)

Personal keys are issued by an `owner` via `POST /api/admin/staff` (plaintext returned once) or by inserting a SHA-256 `key_hash` with the service role. Dashboard/receipts keep sending `x-admin-key`; they do not read `VITE_ADMIN_API_KEY`.

**Role matrix (mutations).** GET is allowed for every active role except `GET /api/admin/staff` (owner). Discord cron routes, `POST /billing/generate-monthly-charges`, and `POST /billing/autocharge-subscriptions` also accept `x-cron-secret` and skip the staff role matrix.

| Role | May mutate |
| --- | --- |
| `owner` | All `/api/admin/*` routes, including staff directory and participant merge |
| `finance` | `/billing/*` (payments, refunds, discounts, subscriptions, expenses, `generate-subscription-charges`). Not scheduling writes, staff, merge, or Discord notification POSTs |
| `front_desk` | `/scheduling/*` (including `/scheduling-v2/*`), `/waivers*`, `POST /participants/placeholders`, `POST /billing/subscriptions` (enrollment), `PATCH /billing/subscriptions/:id` (`billing_day` / `next_charge_date`), `POST /billing/subscription-plan-change` (no-charge plan change), `POST /billing/record-payment`, `POST /billing/ledger/payments`, `POST /billing/charges`, `POST /billing/charges/:id/void`, `POST /billing/invoices`, `POST /billing/invoices/:id/mark-sent`, `POST /billing/external-counterparty-accounts`. Not refunds, write-offs, discounts, expenses, prorated `subscription-upgrade`, `generate-subscription-charges`, staff, or merge |

Unknown mutation paths default to `owner` only. Privileged-write identity is `req.staff.actorLabel` plus a `staff_audit_events` row. Body `created_by` / `recorded_by` remain optional client strings until each route adopts `req.staff`.

Migration `20260914185843_staff_rbac.sql` is applied in production (verified 2026-09-24). Personal staff keys and the shared `ADMIN_API_KEY` compatibility actor are therefore schema-supported.

### `GET /api/admin/auth/me`

Any authenticated staff (including the legacy shared key).

**Response:** `{ "ok": true, "staff": { "id", "email", "display_name", "role", "auth_method", "actor_label" } }`

`auth_method` is `staff_key` | `legacy_shared_key` | `admin_session`. Cron does not use this route.

### `GET /api/admin/staff`

Owner only. Lists directory rows **without** `key_hash`.

**Response:** `{ "ok": true, "rows": [ { "id", "email", "display_name", "role", "key_prefix", "active", "created_at", "updated_at", "last_used_at" } ] }`

### `POST /api/admin/staff`

Owner only. Creates an active staff row and returns the plaintext key once.

**Body:** `{ "email": "desk@example.com", "display_name": "Front Desk", "role": "front_desk" }`

**Response:** `{ "ok": true, "staff": { ...directory fields... }, "api_key": "tu_sk_..." }`

**Errors:** `400` `invalid_email` / `invalid_display_name` / `invalid_role`; `403` `forbidden`; `409` `email_taken`

### `PATCH /api/admin/staff/:id`

Owner only. Optional fields: `display_name`, `role`, `active`, `rotate_key` (boolean). Rotating returns a new `api_key` once. Deactivating or demoting the last active owner returns `409` `last_owner`.

---

## Endpoints

### `GET /health` (public)

Liveness. **Response:** `{ "ok": true }`

### `GET /health/deep` (public)

Checks that the service-role client can reach `participants`. **Response:** `{ "ok": true, "db": true }` or `500` `{ "ok": false, "db": false, "error": "supabase_not_configured" | "db_unreachable" | "server_error" }`.

### `POST /api/lead` (public)

Stores a marketing-site trial inquiry in **`marketing_leads`**. No admin key.

Per-IP rate limit (default **10 / 15 minutes**, env `LEAD_RATE_LIMIT_MAX` /
`LEAD_RATE_LIMIT_WINDOW_MS`). JSON body limit default **16kb** (`LEAD_JSON_LIMIT`).
Over-limit bodies return `413 { "ok": false, "error": "payload_too_large" }`.
Rate-limited requests return `429 { "ok": false, "error": "rate_limited" }`.

**Honeypot:** leave `website` omitted or blank. A filled value is treated as a bot
and returns `200 { "ok": true }` with **no insert**.

**Turnstile:** when `TURNSTILE_SECRET_KEY` is set, send `turnstileToken` (or
`cf-turnstile-response`) in the JSON body. The API siteverifies before the DB
write. Missing/invalid tokens return `400 { "ok": false, "error": "turnstile_failed" }`.
When the secret is unset, the API logs a warning and accepts the request so
existing lead forms keep working until they send tokens.

**Body (JSON)** — align with marketing lead forms (`firstName`, `lastName`, `goals`, `preferredTime`; at least one of `email` or `phone`):

```json
{
  "firstName": "Jane",
  "lastName": "Doe",
  "email": "jane@example.com",
  "phone": "",
  "goals": "first-class",
  "preferredTime": "Evenings after 6pm",
  "notes": "Optional",
  "website": "",
  "turnstileToken": "<cloudflare-turnstile-token>"
}
```

**`goals`:** `first-class` | `fitness-confidence` | `competition` | `weight-management` | `youth-inquiry`

**Response:** `{ "ok": true }`

**Errors:** `400` — `invalid_first_name`, `invalid_last_name`, `email_or_phone_required`, `invalid_email`, `invalid_goals`, `invalid_preferred_time`, `turnstile_failed`, etc. `413` `payload_too_large`. `429` `rate_limited`.

---

### `POST /api/waivers/submit` (public)

Per-IP rate limit (default **10 / 15 minutes**, env `WAIVER_SUBMIT_RATE_LIMIT_MAX` /
`WAIVER_SUBMIT_RATE_LIMIT_WINDOW_MS`). JSON body limit default **512kb**
(`WAIVER_SUBMIT_JSON_LIMIT`) — enough for a signature-pad PNG data URL plus
`vectorJson`, far below the previous global 10MB parser. Over-limit bodies
return `413 { "ok": false, "error": "payload_too_large" }`. Rate-limited
requests return `429 { "ok": false, "error": "rate_limited" }`.

**Honeypot:** leave `website` omitted or blank. A filled value returns
`200 { "ok": true }` with no Storage, PDF, DB, or Discord/Slack side effects
(and no `waiverId`).

**Turnstile:** when `TURNSTILE_SECRET_KEY` is set, send `turnstileToken` (or
`cf-turnstile-response`) in the JSON body. Siteverify runs **before** Storage
uploads, PDF generation, or Discord/Slack. Missing/invalid tokens return
`400 { "ok": false, "error": "turnstile_failed" }`. When the secret is unset,
the API logs a warning and accepts the request so current TU-Signup clients
keep working until they send tokens.

Stores the waiver submission and then records a **`waiver.submitted`** event in `event_ledger`. After persistence, the API sends a notification to each configured webhook provider:

- `DISCORD_WEBHOOK_URL`
- `SLACK_WEBHOOK_URL`

Notification failures are logged server-side and do **not** fail an otherwise successful waiver submission. If neither webhook is configured, the API logs a warning and returns the normal waiver response.

Discord now receives a student/contact summary and a separate in-memory vCard attachment message. It omits submission time, waiver ID and admin reference; medical information is limited to disclosure status pending verified privacy/consent requirements. Slack keeps its existing layout. Mapping, partial delivery handling, process-local retry limits and manual import checks are documented in [discord-waiver-notifications.md](./discord-waiver-notifications.md).

**Success envelope (unchanged fields):** `{ "ok": true, "waiverId": "<uuid>", "participantId": "<uuid>", "accountId": "<uuid>", "accountMemberId": "<uuid>", "sha256": "<hex>" }`

**Failure:** non-2xx `{ "ok": false, "errors": [...] }` and/or `{ "ok": false, "error": "<machine_key>" }` as today.

#### Same intent / idempotency

A retry or double-submit for the **same intent** does not create another waiver, participant, or billing account. The API replays the original success envelope (`waiverId`, `participantId`, `accountId`, `accountMemberId`, and the stored `sha256` when the PDF/audit row exists).

**Same intent** is:

1. **Client `idempotency_key` (preferred).** Optional string, max 200 characters after trim. Empty/omitted means “derive a key”. Mirrors `record_payment_refund`: the key is unique when set (`waivers.idempotency_key`, migration `20260914150818`). A later POST with the same key and the same participant identity (email + date of birth + phone) returns the original envelope and does **not** re-send Discord/Slack notifications.
2. **Derived fallback** when the client omits the key: `derived:v1:` plus SHA-256 of `waiver.submit.v1|{email lowercase}|{date_of_birth}|{phone}|{content_version}|{sha256(signature PNG bytes)}`. Existing TU-Signup payloads that omit `idempotency_key` are therefore retry-safe for an identical signature + identity + `content_version`.

A client key reused for a **different** participant identity returns `409` `{ "ok": false, "error": "idempotency_key_conflict" }`. A new signature (or `content_version`) without a client key is a new intent and creates a new waiver.

**Residual risk:** storage uploads and DB writes are still sequential (not one Postgres transaction). Unique `idempotency_key` prevents duplicate waiver rows once migration `20260914150818` is applied. Until that column exists, the handler falls back to the pre-idempotency insert so live submits keep working; retries can still duplicate. A crash after storage upload and before the waiver insert can leave orphan signature/PDF objects. Related rows (`emergency_contacts`, `waiver_medical_histories`, `audit_trails`, `event_ledger`) may be missing if the first attempt died after the waiver insert; a retry replays IDs and does not duplicate the waiver. Concurrent first-time participant inserts are still matched only in application code (no unique constraint on email+DOB+phone).

---

### `POST /api/webhooks/stripe` (public)

Stripe card-processor webhook (API-ADR-006). **Not** an `/api/admin/*` route.
Authenticate with header `Stripe-Signature` (`t=<unix>,v1=<hex>`) against env
`STRIPE_WEBHOOK_SECRET`. Staff `x-admin-key` does not authenticate this route.
Raw body is required for signature verify (`Content-Type: application/json`).

Does **not** call Stripe. Does **not** use the sequential record-payment fallback.
If RPC `record_payment` is missing, the handler returns `503` `record_payment_unavailable`.

**PaymentIntent metadata (required for money-in):**

| Key | Value |
| --- | --- |
| `tu_account_id` | Billing `accounts.id` UUID |
| `tu_charge_id` | Single charge to allocate the full amount, **or** |
| `tu_allocations` | JSON array `[{ "charge_id": "<uuid>", "amount_cents": 15000 }, ...]` whose cents sum equals the PaymentIntent amount |

Unmatched (missing account/charge metadata) fails closed: `400` `unmatched_payment`.

**Events**

| Stripe type | Behavior |
| --- | --- |
| `payment_intent.succeeded` | `record_payment` with `method=card`, `issued_by=stripe_webhook`, `idempotency_key=stripe:pi_<id>`, allocations as above. Amount is integer cents from `amount_received` (fallback `amount`); currency must be `usd`. |
| `refund.created` (`status=succeeded`) | `record_payment_refund` with `idempotency_key=stripe:re_<id>`, payment looked up via `payment_processor_refs`. |
| `charge.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, disputes, other | `200` `{ "ok": true, "ignored": true }` after storing the event id |

**Success (money-in):** `{ "ok": true, "payment_id": "uuid", "receipt_id": "uuid | null" }`

**Success (refund):** `{ "ok": true, "refund_id": "uuid" }`

**Success (duplicate event):** same envelope as the first processed delivery.

**Errors:**

| Status | `error` |
| --- | --- |
| 401 | `invalid_signature` |
| 400 | `unmatched_payment`, `unsupported_currency`, `invalid_event`, `allocation_sum_must_equal_payment_amount`, `invalid_allocation_row`, `payment_not_found`, plus `record_payment` machine keys (`allocation_exceeds_net_due`, …) |
| 409 | `idempotency_key_conflict` |
| 500 | `stripe_webhook_not_configured`, `supabase_not_configured` |
| 503 | `record_payment_unavailable` |

Live Stripe webhook registration remains an operator deployment step. Migrations `20260916174649` (RPC) and `20260916225225` (processor references) are applied in production as of 2026-09-24.

---

### `GET /api/admin/waivers`

Minimal authenticated list of `view_waiver_documents`. The Cloudflare Access viewer uses `GET /api/viewer/waiver-documents` instead.

**Query:**

- `limit` — optional, default `50`, max `100` (clamped)
- `offset` — optional, default `0`

**Errors:** `400` — `invalid_pagination` when `limit`/`offset` is provided but not a valid integer in range (`limit` ≥ 1, `offset` ≥ 0)

**Response:** `{ "ok": true, "limit": 50, "offset": 0, "rowCount": N, "rows": [...] }`

The standalone waiver viewer (`admin/apps/waiver-viewer`) reads the same view through Cloudflare Access, not the admin key:

```text
GET /api/viewer/waiver-documents?sort=signed_at_utc&order=desc
GET /api/viewer/waiver-documents?sort=participant_full_name&order=asc
```

Operators with an admin key can still use `GET /api/admin/reporting/views/waiver-documents` with the same query parameters.

---

### `GET /api/admin/waivers/:id`

Existing: waiver metadata + signed URLs for PDF and signature.

---

### `POST /api/admin/billing/external-counterparty-accounts`

Creates an `accounts` row for a walk-in / non-member payer (no participant required).

**Body (JSON):**

```json
{
  "display_name": "Walk-in payer",
  "phone": "optional",
  "email": "optional",
  "notes": "optional",
  "created_by": "optional string"
}
```

**Response:** `{ "ok": true, "account_id": "<uuid>", "account": { ... } }`

**Errors:** `400` — `display_name_required`, `account_insert_failed`

---

### `POST /api/admin/billing/charge-adjustments`

Insert a **write-off** row (`charge_adjustments`). Reduces **net due** via `view_charge_net` (with affiliate credits).

**Body (JSON):**

```json
{
  "charge_id": "uuid",
  "amount_cents": 2500,
  "reason": "Hardship — agreed balance reduction",
  "created_by": "optional string"
}
```

**Response:** `{ "ok": true, "id": "<adjustment uuid>" }`

**Errors:** DB trigger if `affiliate_credit_applications + write-offs > charge.amount_cents`.

---

### `GET /api/admin/billing/charge-discounts`

Lists explicit discount line-items applied to a charge.

**Query:** `charge_id` (required UUID), `limit` (optional, default `50`, max `200`, clamped). Invalid `limit` → `400` `invalid_pagination`.

**Response:** `{ "ok": true, "rows": [ ... ] }`

---

### `POST /api/admin/billing/charge-discounts`

Creates an explicit discount line-item (flat amount or percent) for a charge. Discount math is enforced so
`affiliate credits + write-offs + discounts <= charge gross`.

**Body (flat):**

```json
{
  "charge_id": "uuid",
  "discount_type": "flat",
  "flat_amount_cents": 2500,
  "label": "Loyalty discount",
  "reason": "Optional",
  "created_by": "optional"
}
```

**Body (percent):**

```json
{
  "charge_id": "uuid",
  "discount_type": "percent",
  "percent_basis_points": 1000,
  "label": "Referral discount",
  "reason": "Optional",
  "created_by": "optional"
}
```

**Response:** `{ "ok": true, "discount_id": "uuid", "applied_amount_cents": 2500, "net_due_cents": 7500 }`

---

### `POST /api/admin/billing/payment-refunds`

Calls RPC `record_payment_refund`: inserts `payment_refunds`, shrinks `payment_allocations` FIFO, reopens `charges.status` from `paid` → `open` when allocations no longer cover net due. When cumulative refunds for the payment reach the full payment amount, `payments.status` is set to **`refunded`**.

**Body (JSON):**

```json
{
  "payment_id": "uuid",
  "amount_cents": 5000,
  "reason": "Medical partial refund",
  "idempotency_key": "optional-unique-string",
  "created_by": "optional override; defaults to admin_api"
}
```

**Response:** `{ "ok": true, "refund_id": "<uuid>" }`

**Validation (RPC):** payment must be `succeeded`; refund total ≤ payment amount; refund ≤ sum of allocations for that payment.

---

### `POST /api/admin/billing/subscriptions`

Creates an **active** subscription for an existing participant on a plan (enrollment). This is the name-based enrollment form path. Calls RPC `create_subscription` (migration **0020**) when no prepaid fields are sent. **Auth:** `requireAdmin`. Mutations: **owner**, **finance**, and **front_desk**.

For enrollment **without** a first charge, send `create_initial_charge: false`. That is the same helper as the subscription-backfill CLI.

Optional **`initial_payment`** (alias **`prepaid`**) records that the first period was already paid (card, cash, Pay Link, etc.). That path calls RPC `create_subscription_with_initial_payment` (migration `20261212114236`, applied in production) so the subscription, initial charge, payment, allocation, and optional money-in receipt are one transaction. The first period is marked `paid` and does **not** appear in `view_payer_payment_reminders`. Omitting the object leaves the existing unpaid-first-charge enrollment behavior unchanged.

Optional **`next_charge_date`** sets the billing cursor when the prepaid cycle does not start on the 1st. The initial charge’s `coverage_end` becomes the day before that date, and `automatic_billing_starts_at` / `next_charge_date` persist it. When omitted, enrollment still uses calendar month-end (existing behavior).

Optional **`billing_day`** (`integer` 1–31) stores an anniversary anchor on `subscriptions.billing_day` (migration `20261212114245`, applied in production). When set and `next_charge_date` is omitted, enrollment computes the next anniversary after the initial coverage start (clamped to that month’s last day) and uses it as `next_charge_date`. `null` / omitted keeps calendar-month billing. Invalid values (`0`, `32`, non-integers) are `400 invalid_billing_day`.

**Body (JSON):**

```json
{
  "participant_id": "uuid",
  "plan_definition_id": "uuid",
  "plan_id": "uuid alias for plan_definition_id",
  "starts_at": "YYYY-MM-DD optional; defaults to current date in DB",
  "start_date": "YYYY-MM-DD alias for starts_at",
  "ends_at": "YYYY-MM-DD optional",
  "account_id": "uuid optional; defaults to participant's first account_members row",
  "create_initial_charge": "boolean optional; defaults to true for paid monthly plans and false for free/non-monthly plans",
  "notes": "optional text",
  "created_by": "optional; defaults to admin_api",
  "next_charge_date": "YYYY-MM-DD optional billing anchor (must be after the initial coverage start)",
  "billing_day": "integer 1-31 optional anniversary day; omit or null for calendar-month billing",
  "initial_payment": {
    "amount_cents": 10000,
    "method": "card",
    "paid_at": "ISO-8601 optional",
    "reference": "optional",
    "notes": "optional payment notes (distinct from subscription notes)",
    "issued_by": "optional; defaults to created_by / admin_api",
    "issue_receipt": true,
    "idempotency_key": "optional-unique-string"
  }
}
```

`prepaid` is accepted as an alias of `initial_payment`. Sending both is `400 initial_payment_conflict`. Payment `method` matches `POST /billing/record-payment`: `cash`, `card`, `cashapp`, `venmo`, `paypal`, `zelle`, `other`. `amount_cents` is a positive integer. `create_initial_charge: false` cannot be combined with a prepaid object (`400 initial_payment_requires_charge`).

Sibling admin UI may send `{ "participant_id", "account_id?", "plan_id", "start_date?", "create_initial_charge": false }`. `plan_id` is accepted as an alias of `plan_definition_id`; `start_date` is accepted as an alias of `starts_at`. HTTP **200** (not 201) with the fields below.

**Response:**

```json
{
  "ok": true,
  "subscription_id": "uuid",
  "account_id": "uuid",
  "participant_id": "uuid",
  "plan_definition_id": "uuid",
  "initial_charge_id": "uuid | null",
  "automatic_billing_starts_at": "YYYY-MM-DD | null",
  "next_charge_date": "YYYY-MM-DD | null",
  "billing_day": "1-31 | null",
  "payment_id": "uuid included only when initial_payment / prepaid was sent",
  "receipt_id": "uuid | null included only when initial_payment / prepaid was sent"
}
```

When omitted, `create_initial_charge` is resolved from the canonical plan row: a
monthly plan with `price_cents > 0` creates its first charge transactionally in
`create_subscription`; a free or non-monthly plan does not. An explicit boolean
overrides the API default. Even when explicitly enabled, a free monthly plan
creates no monetary charge row.

`automatic_billing_starts_at` remains in the enrollment response for compatibility.
After migration `20261201234420` (applied in production), paid
monthly/contract enrollments also persist `next_charge_date` at the following
period. `POST /api/admin/billing/generate-subscription-charges` bills from that
cursor. Enrollment still does not configure a payer obligation. Pass
`create_initial_charge: false` to skip the current period; the generator will not
recreate that suppressed charge.

Corrective migration `20261003045729` serializes enrollment on the participant
with the covered-entitlement RPC. It rejects overlap with any existing active
subscription, including another payer account and future access. `ends_at` is
inclusive; a nonoverlapping successor starts the following day. Rejection is atomic
and creates neither access nor an initial charge.

**Errors:** `400` — participant/plan not found, inactive plan, no account binding,
explicit `create_initial_charge: true` on a non-monthly plan, plan lookup failure,
or date validation failure. Prepaid field errors: `invalid_initial_payment`,
`initial_payment_conflict`, `invalid_amount_cents`, `invalid_payment_method`,
`invalid_paid_at`, `invalid_next_charge_date`, `invalid_billing_day`, `initial_payment_requires_charge`,
`initial_charge_required`. `409` `overlapping_active_subscription` when the
participant already has an intersecting **active** subscription. `401` `unauthorized`;
`403` `forbidden`. The prepaid RPC (`20261212114236`) and anniversary
`billing_day` (`20261212114245`) are applied in production.

Bulk enrollment of existing monthly payers is **not** an HTTP flag. Use the
operator CLI in [subscription-backfill.md](./subscription-backfill.md) (default
dry-run; `--apply` is enrollment-only with `create_initial_charge: false`).

---

### `PATCH /api/admin/billing/subscriptions/:id`

Updates `billing_day` and/or `next_charge_date` on an existing subscription. **Auth:** `requireAdmin`. Mutations: **owner**, **finance**, and **front_desk** (same path prefix as enrollment). Migration `20261212114245` is applied in production.

At least one of `billing_day` or `next_charge_date` is required (`400 no_updates`). `billing_day` is an integer 1–31, or `null` to return to calendar-month billing. `next_charge_date` is `YYYY-MM-DD` or `null` (clears the generator cursor and `automatic_billing_starts_at`). Setting `next_charge_date` also writes `automatic_billing_starts_at` to the same date.

**Body (JSON):**

```json
{
  "billing_day": 16,
  "next_charge_date": "2027-01-16"
}
```

**Response:**

```json
{
  "ok": true,
  "subscription_id": "uuid",
  "account_id": "uuid",
  "participant_id": "uuid",
  "plan_definition_id": "uuid",
  "status": "active",
  "billing_day": 16,
  "next_charge_date": "2027-01-16",
  "automatic_billing_starts_at": "2027-01-16"
}
```

**Errors:** `400 invalid_subscription_id`, `invalid_billing_day`, `invalid_next_charge_date`, `no_updates`; `404 subscription_not_found`; `503 subscription_schema_unavailable` when `billing_day` is not on the database yet; `401` / `403`.

---

### `GET /api/admin/billing/plans`

Read-only plan catalog for finance receipt prefills. Staff-authenticated; **owner**,
**finance**, and **front_desk** may read (same GET matrix as other `/billing/*`
routes). Cookie session and `x-admin-key` (shared or personal staff key) both work.
No migration; reads existing `plan_definitions`.

Returns **active** catalog rows only (`is_active = true`). Inactive plans are omitted.
Money is integer cents. Field names match the table.

**Response:**

```json
{
  "ok": true,
  "plans": [
    {
      "id": "uuid",
      "name": "Basic Group Plan",
      "plan_category": "group",
      "billing_cadence": "monthly",
      "price_cents": 10000,
      "is_active": true
    }
  ]
}
```

`plan_category` is `group` | `private` | `hybrid`. `billing_cadence` is
`per_session` | `monthly` | `contract` | `custom`. Empty catalog:
`{ "ok": true, "plans": [] }`. Rows are ordered by category, price, then name.

**Errors:** `401` `unauthorized`, `403` `forbidden` (not expected for active staff
roles on GET), `500` `supabase_not_configured` / `internal_error`.

---

### `GET /api/admin/billing/subscriptions/current`

Read-only current enrollment plan for a chosen person and/or payer account. Same
auth as `GET /billing/plans`. Prefer `participant_id` (a participant has at most
one overlapping active subscription). `account_id` is accepted for payer-first
lookups; if an account has several currently effective enrollments, the most
recently started one wins.

Does not return names, emails, or other personal fields — only the plan used to
prefill a receipt amount, plus the current subscription `id` so operators can
`PATCH /billing/subscriptions/:id`.

**Query:**

- `participant_id` — optional UUID
- `account_id` — optional UUID

At least one is required. Both may be sent together (AND).

**Response (no current enrollment, including production’s empty subscriptions):**

```json
{ "ok": true, "id": null, "plan": null, "billing_day": null, "next_charge_date": null }
```

**Response (enrolled):**

```json
{
  "ok": true,
  "id": "uuid",
  "plan": {
    "id": "uuid",
    "name": "Basic Group Plan",
    "plan_category": "group",
    "billing_cadence": "monthly",
    "price_cents": 10000,
    "is_active": true
  },
  "billing_day": 16,
  "next_charge_date": "2027-01-16"
}
```

`id` is the current `subscriptions` row UUID (the same id used by `PATCH /billing/subscriptions/:id`). It is `null` when there is no current enrollment.

`billing_day` / `next_charge_date` are `null` when there is no current enrollment, and when the current row still uses calendar-month billing (`billing_day` null). Migration `20261212114245` is applied in production.

A subscription is current when `status = 'active'`, `starts_at` is today or
earlier (America/New_York calendar date), and `ends_at` is null or today or
later. Paused, cancelled, expired, and future-dated access return `plan: null`
and `id: null`.
Unknown ids also return `plan: null` (not 404). If the person is still enrolled
on a catalog row that was later deactivated, that plan is returned with
`is_active: false`.

**Errors:** `400` `participant_or_account_id_required`, `invalid_participant_id`,
`invalid_account_id`; `401` `unauthorized`; `500` `supabase_not_configured` /
`internal_error`.

---

### `GET /api/admin/billing/enrollment-board`

Roster of unmerged participants with current enrollment, account, placeholder flags, and whether any waiver row exists. **Auth:** `requireAdmin`. **owner**, **finance**, and **front_desk** may read.

A subscription is current with the same rule as `GET /billing/subscriptions/current`: `status = 'active'`, `starts_at` today or earlier (America/New_York), `ends_at` null or today or later.

**Query:**

- `status` — optional `enrolled` | `unenrolled` | `placeholder`. Filters **rows** only. `placeholder` is `is_placeholder = true` (a placeholder with a plan still matches this filter). `enrolled` / `unenrolled` use the current-subscription rule.
- `q` — optional name search, minimum 2 characters, maximum 80 after trim. Literal `ILIKE` against `full_name` (`%` and `_` escaped). Applied to both **counts** and **rows**.

**Response:**

```json
{
  "ok": true,
  "counts": {
    "total": 3,
    "enrolled": 1,
    "unenrolled": 2,
    "placeholders": 1
  },
  "rows": [
    {
      "participant_id": "uuid",
      "first_name": "Casey",
      "last_name": "Placeholder",
      "is_placeholder": true,
      "placeholder_reason": "name only; no waiver yet",
      "dob_is_placeholder": true,
      "waiver_signed": false,
      "account_id": "uuid",
      "account_name": "Casey Placeholder household",
      "subscription": {
        "id": "uuid",
        "plan_id": "uuid",
        "plan_name": "Basic Group Plan",
        "status": "active",
        "start_date": "2026-11-01",
        "billing_day": 16,
        "next_charge_date": "2027-01-16"
      }
    }
  ]
}
```

`first_name` / `last_name` are split from stored `participants.full_name` on the first space. `subscription` is `null` when there is no currently effective enrollment. `waiver_signed` is true when at least one `waivers` row exists for that person. `counts` ignore `status` and follow `q`.

**Errors:** `400` `invalid_status`, `query_min_length_2`, `query_too_long`; `401` `unauthorized`; `500` `supabase_not_configured` / `internal_error`.

---

### `POST /api/admin/billing/generate-subscription-charges`

Plan-based recurring generator. Calls service-role-only `generate_subscription_charges(p_dry_run)`. **Auth:** `requireAdmin`. Mutations: **owner** and **finance** (not front_desk, not `x-cron-secret`). Migration `20261201234420` is applied in production.

For each **active** `billing_mode = 'monthly'` subscription with `next_charge_date` ≤ America/New_York today, creates one `monthly_period` charge at the (pending or current) plan price and stops at `term_end` / `ends_at`. When `billing_day` is **null** (the default), coverage ends on the last day of that calendar month and `next_charge_date` becomes the 1st of the following month (existing behavior). When `billing_day` is 1–31, the next period starts on that day in the following calendar month, clamped to that month’s last day (`LEAST(billing_day, last_day)`), `period_end` is the day before, and `next_charge_date` advances to that next start (e.g. 16 → Dec 16–Jan 15 then Jan 16; 29 → Dec 29–Jan 28 then Jan 29 → Feb 28 in a common year → Mar 29). Paid-upfront (`billing_mode = 'upfront'`) subscriptions are skipped. Safe to run twice (unique `(subscription_id, period_start)` plus the cursor). Pending plan swaps apply when that next period is billed. Migrations `20261201234420` and `20261212114245` are applied in production.

**Dry-run** (no writes):

```bash
curl -sS -X POST "$API/api/admin/billing/generate-subscription-charges" \
  -H "x-admin-key: $ADMIN_API_KEY" \
  -H "content-type: application/json" \
  -d '{"dry_run": true}'
```

`dry_run` is also accepted as `?dry_run=true`. Omit it or send `false` to apply.

```json
{
  "ok": true,
  "ran_at": "ISO timestamp",
  "dry_run": true,
  "created": 0,
  "would_create": 1,
  "charge_ids": [],
  "charges": [{
    "charge_id": null,
    "account_id": "uuid",
    "subscription_id": "uuid",
    "amount_cents": 10000,
    "coverage_start": "2036-02-01",
    "coverage_end": "2036-02-29",
    "due_at": "2036-02-01",
    "period_start": "2036-02-01",
    "dry_run": true
  }]
}
```

Apply success uses `created` for inserted rows and `would_create: 0`. Failures: `400 invalid_dry_run`; `401` / `403`; `500 supabase_not_configured` / `internal_error`.

A guarded `pg_cron` job `generate_subscription_charges_daily` (`15 5 * * *`) is installed by the same migration when the `pg_cron` extension exists; local stacks without it skip the schedule. That job bypasses `SUBSCRIPTION_AUTOCHARGE_ENABLED`; the HTTP scheduler below is the supported product path.

### `POST /api/admin/billing/autocharge-subscriptions`

Dedicated scheduler entry for plan-based recurrence. Same RPC as
`POST /billing/generate-subscription-charges` (`generate_subscription_charges(p_dry_run)`).
**Auth:** `x-admin-key` **or** `x-cron-secret` when `CRON_SECRET` is set (actor `cron`).
Staff keys: **owner** and **finance** (not front_desk).

**Off by default.** Unless `SUBSCRIPTION_AUTOCHARGE_ENABLED` is `true` / `1` / `yes` / `on`
(case-insensitive), the handler returns a 200 no-op and does **not** call the RPC:

```json
{
  "ok": true,
  "disabled": true,
  "ran_at": "ISO timestamp",
  "dry_run": false,
  "created": 0,
  "would_create": 0,
  "charge_ids": [],
  "charges": [],
  "total_cents": 0
}
```

When the flag is on, `dry_run` is accepted in the JSON body or as `?dry_run=true`
(same parser as the owner/finance route). Apply (`dry_run` omitted/false) writes
through the existing unique `(subscription_id, period_start)` index; a second
run the same day returns `created: 0`. Dry-run does not write and does not post
Discord. After a real apply, the API posts a fail-soft staff Discord line with
**count and dollar total only** (no member names) to `DISCORD_WEBHOOK_URL`.

```json
{
  "ok": true,
  "disabled": false,
  "ran_at": "ISO timestamp",
  "dry_run": false,
  "created": 1,
  "would_create": 0,
  "charge_ids": ["uuid"],
  "charges": [{ "charge_id": "uuid", "amount_cents": 10000 }],
  "total_cents": 10000
}
```

Failures: `400 invalid_dry_run`; `401` / `403`; `500 supabase_not_configured` /
`internal_error`. Manual owner/finance generation is unchanged and is **not**
gated by the env flag.

Cloudflare Worker source `workers/billing-cron/` POSTs this route daily at
`0 12 * * *` UTC. This repository does not deploy that Worker. Ticks are inert
until the flag is on. Owner steps (env **names** only): `workers/billing-cron/README.md`
and [deployment.md](./deployment.md#daily-subscription-autocharge-scheduler).

### `POST /api/admin/billing/generate-monthly-charges`

Calls the service-role-only `generate_monthly_charges()` RPC. After migration
`20260930063526`, creates one open charge per **active payer obligation and current
anchored billing period**, using the obligation's agreed integer-cent amount.
Legacy subscriptions and plan prices are not inputs. Inactive payer accounts,
drafts, pauses, endings, and future billing starts do not generate charges.

No request body or HTTP as-of-date override. Authentication remains `x-admin-key`
or `x-cron-secret`. Response keys and RPC result columns are unchanged:

```json
{
  "ok": true,
  "ran_at": "ISO timestamp",
  "created": 1,
  "charge_ids": ["uuid"],
  "charges": [{
    "charge_id": "uuid", "account_id": "uuid", "subscription_id": null,
    "amount_cents": 12345, "coverage_start": "2031-01-31",
    "coverage_end": "2031-02-27", "due_at": "2031-01-31"
  }]
}
```

`subscription_id` is null for an obligation charge; its
`charges.billing_obligation_id` identifies the source agreement. Success with no
new charge returns `created: 0`, `charge_ids: []`, `charges: []`. Structured run
logs and existing charge audit capture remain in place. Failures remain `400`
with the RPC error, or `500 supabase_not_configured` / `server_error`.

The business date uses America/New_York. Coverage starts at the anchored day,
clamped to month-end, and ends the day before the next independently computed
boundary; due date is coverage start. Late runs preserve original period dates.
Entire missed periods require manual review and are not automatically backfilled.
A unique obligation ID + period-start index includes voided charges, so retries
cannot rebill a waived period. The legacy non-void subscription monthly-period
index remains unchanged. See [obligation design](recurring-billing-obligations.md).

The Cloudflare Worker no longer calls this obligation route. It now targets
`POST /billing/autocharge-subscriptions`. Obligation generation stays
owner/cron-callable here and is still empty in production.

### `GET /api/admin/billing/obligations`

Staff-authenticated; all active staff roles may read. Required query:
`account_id` UUID. Returns `{ "ok": true, "obligations": [...] }`, newest first.
Each row contains the obligation fields and
`billing_obligation_participants: [{ "participant_id": "uuid" }]`.

### `POST /api/admin/billing/obligations`

Owner/finance only; cron and front desk cannot configure obligations. Atomically
calls `create_billing_obligation`. Every new row is a **draft** (USD only):

```json
{
  "id": "caller-generated UUID reused for retries",
  "account_id": "explicit payer UUID",
  "label": "Shared training agreement",
  "amount_cents": 12345,
  "anchor_date": "2031-01-31",
  "participant_ids": ["optional participant UUID"],
  "notes": "optional text",
  "replaces_obligation_id": "optional predecessor UUID"
}
```

`id`, `account_id`, `label` (trimmed, 1–200 characters), positive integer
`amount_cents` (maximum 2147483647), and a real ISO `anchor_date` are required.
Participant links never affect the amount and do not imply account membership.
No email/family matching. Unsupported fields (including `status` and `currency`)
are rejected. Missing/invalid linked participants roll back the whole create.
Success: `{ "ok": true, "obligation": { ...stored row... } }`.
Duplicate ID: `409`; reconcile via GET, do not invent a new ID on retry.

### `POST /api/admin/billing/obligations/:id/transition`

Owner/finance only. Calls `transition_billing_obligation` atomically with:

- `{ "action": "activate", "billing_starts_on": "2031-02-28" }`:
  draft activation or paused resume, requiring an explicit anchor boundary.
- `{ "action": "pause" }`: active/paused obligation stops generating immediately.
- `{ "action": "end" }`: terminal; existing charges stay intact.

Response: `{ "ok": true, "obligation": { ...stored row... } }`.
Resume requires a current/future boundary and cannot move the baseline backwards.
Repeated activation with the same baseline is a no-op. Replacements must cut over
on a boundary shared by both cycles, after all predecessor charge coverage; the
old exclusive end and new activation commit together. In-place amount/payer/anchor
changes are unsupported; create a replacement. No automatic refunds or proration.

These routes return `400` with `invalid_*` validation keys,
`unsupported_obligation_field`, or the database error. Lifecycle keys include
`billing_start_required`, `billing_start_must_be_anchor_boundary`,
`active_payer_account_required`, `ended_obligation_is_terminal`,
`pause_before_changing_billing_start`, `resume_requires_current_or_future_boundary`,
`billing_start_cannot_move_backwards`, `billing_start_is_after_obligation_end`,
`replacement_not_available`, `replacement_must_start_at_previous_boundary`,
`replacement_overlaps_existing_charge`, `only_active_obligation_can_pause`, and
`billing_obligation_not_found`. Auth failures remain 401/403; missing Supabase is
500 `supabase_not_configured`; unexpected exceptions are 500 `server_error`.

---

### `POST /api/admin/billing/subscription-plan-change`

Staff **no-charge** plan change for a person who already has a current active subscription. Keeps that subscription row and the current paid period. The new catalog plan is stored on `pending_plan_definition_id` and takes effect at `next_charge_date` (the next generated `monthly_period` charge uses the new plan price). Creates **no** `charges` row and **no** proration.

This is not `POST /billing/subscription-upgrade` (owner/finance, charged prorated delta, in-place plan id). It is also not obligation entitlement enrollment. Enrollment still uses `POST /billing/subscriptions` (`409 overlapping_active_subscription` when already active).

**Auth:** `requireAdmin`. Mutations: **owner**, **finance**, and **front_desk** (same as create).

Calls RPC `change_subscription_plan_no_charge` (migration `20261201234413` plus `20261201234424`, applied in production). Does not call `BillingService.resolveInitialChargePreference`; a charge is never allowed on this path. When `next_charge_date` is null, the plan id is updated immediately still without a charge.

**Body (JSON):**

```json
{
  "subscription_id": "uuid xor person_id/participant_id",
  "person_id": "uuid alias of participant_id",
  "participant_id": "uuid alias of person_id",
  "plan_id": "uuid of the new plan",
  "plan_definition_id": "uuid alias of plan_id",
  "new_plan_definition_id": "uuid alias of plan_id",
  "effective_date": "YYYY-MM-DD optional; defaults to America/New_York today in the RPC",
  "notes": "optional text",
  "created_by": "optional; defaults to req.staff.actorLabel or admin_api"
}
```

Provide **exactly one** of `subscription_id` or `person_id`/`participant_id`. HTTP **200**.

**Response:**

```json
{
  "ok": true,
  "old_subscription_id": "uuid",
  "new_subscription_id": "uuid",
  "account_id": "uuid",
  "participant_id": "uuid",
  "plan_definition_id": "uuid",
  "current_plan_definition_id": "uuid",
  "pending_plan_definition_id": "uuid | null",
  "effective_date": "YYYY-MM-DD",
  "takes_effect_on": "YYYY-MM-DD",
  "next_charge_date": "YYYY-MM-DD | null",
  "initial_charge_id": null,
  "automatic_billing_starts_at": "YYYY-MM-DD | null"
}
```

`old_subscription_id` and `new_subscription_id` are the same row. `initial_charge_id` is always `null`. `takes_effect_on` is `next_charge_date` when a future period exists.

**Errors:** `400` — `subscription_or_person_id_required`, `subscription_xor_person_id`, `plan_id_required`, `invalid_subscription_id`, `invalid_person_id`, `invalid_plan_id`, `invalid_effective_date`, `invalid_notes`, `invalid_created_by`, `same_plan`, `inactive_plan`; `404` — `no_active_subscription`, `plan_not_found`, `subscription_not_found`, `participant_not_found`; `409` `overlapping_active_subscription`; `401` `unauthorized`; `403` `forbidden`. Missing RPC is `500` `internal_error` (the RPC migration is applied in production).

---

### `POST /api/admin/billing/subscription-upgrade`

Calls RPC `upgrade_subscription_prorated`: **upgrade only** (new plan `price_cents` > old). Inserts a **prorated delta** `charges` row for the rest of the current period (from `effective_date` or today through period end) and sets `subscriptions.plan_definition_id`. **Auth:** owner and finance only (`front_desk` is `403 forbidden`).

**Body (JSON):**

```json
{
  "subscription_id": "uuid",
  "new_plan_definition_id": "uuid",
  "effective_date": "YYYY-MM-DD optional; defaults to current date in DB"
}
```

**Response:** `{ "ok": true, "proration_charge_id": "<uuid>" }`

---

### `POST /api/admin/billing/per-class/charge-from-attendance`

Calls RPC `create_pay_per_class_charge` to create one `charges` row from one attendance row.

Rules:
- Manual-only flow (no automatic trigger on attendance writes).
- Attendance must be `present`.
- Participant must have an active `per_session` subscription covering the attendance date.
- Idempotent by attendance row (same attendance returns the existing charge).

**Body (JSON):**

```json
{
  "attendance_record_id": "uuid",
  "due_at": "YYYY-MM-DD optional; defaults to session date",
  "notes": "optional text",
  "created_by": "optional override; defaults to admin_api"
}
```

**Response:** `{ "ok": true, "charge_id": "<uuid>" }`

---

### `POST /api/admin/billing/per-class/upgrade-to-monthly`

Calls RPC `upgrade_per_class_to_monthly`: ends the active `per_session` subscription as of `effective_date`, creates a monthly subscription, and optionally creates an initial monthly charge.

The returned legacy `automatic_billing_starts_at` remains for compatibility but
is ignored by recurring generation after `20260930063526`. Conversion does not
create or activate an obligation. Its optional initial charge remains a one-off
`monthly_period` charge; pass `create_initial_charge: false` when covered by an
existing agreement. A free monthly target has no initial monetary charge.

```json
{
  "participant_id": "uuid",
  "new_plan_definition_id": "uuid",
  "effective_date": "YYYY-MM-DD optional; defaults to current date in DB",
  "create_initial_charge": "boolean optional; defaults to true",
  "notes": "optional text",
  "conversion_policy": "optional: no_credit | manual_writeoff_allowed"
}
```

**Response:**

```json
{
  "ok": true,
  "old_subscription_id": "uuid",
  "new_subscription_id": "uuid",
  "initial_charge_id": "uuid | null",
  "automatic_billing_starts_at": "YYYY-MM-DD | null"
}
```

---

### `POST /api/admin/billing/record-payment`

Calls RPC `record_payment`: inserts a **succeeded** `payments` row, **`payment_allocations`** to one or more charges (same `account_id`), and optionally a **`money_in`** receipt in **one transaction**. Marks each charge **`paid`** when total allocations for that charge reach **net due** (`view_charge_net`). Allocation amounts are integer cents and must not exceed remaining headroom (`net_due_cents` minus existing allocations).

Migration `20260916174649` is applied in production as of 2026-09-24, so production `record-payment` can use the transactional/idempotent RPC. The legacy sequential fallback remains code compatibility for databases missing the RPC; public Stripe webhooks never use that fallback (API-ADR-006).

**Body (JSON):**

```json
{
  "account_id": "uuid",
  "amount_cents": 15000,
  "method": "card",
  "issued_by": "front_desk",
  "allocations": [{ "charge_id": "uuid", "amount_cents": 15000 }],
  "paid_at": "ISO-8601 optional",
  "reference": "optional",
  "notes": "optional",
  "issue_receipt": true,
  "idempotency_key": "optional-unique-string"
}
```

**`method`:** one of `cash`, `card`, `cashapp`, `venmo`, `paypal`, `zelle`, `other` (see `PAYMENT_METHODS` in `billing.js`).

**`idempotency_key`:** optional string, max 200 characters after trim. Unique when set (`payments.idempotency_key`). A later POST with the same key and the same `account_id`, `amount_cents`, and `method` returns the original `{ payment_id, receipt_id }` and does **not** insert another payment, allocation, or receipt. The same key with a different account, amount, or method returns `409` `{ "ok": false, "error": "idempotency_key_conflict" }`. Stripe webhooks pass `stripe:pi_<payment_intent_id>` on this RPC (see `POST /api/webhooks/stripe`).

**Response:** `{ "ok": true, "payment_id": "uuid", "receipt_id": "uuid | null" }`

**Validation (RPC):** charges must exist, belong to `account_id`, and not be `void`; each allocation must be a positive integer cent amount; allocation sum must equal `amount_cents`; each allocation must be ≤ remaining `view_charge_net` headroom.

---

## Billing ledger (Cash App-style)

Person-centric owed / paid / invoice screen. Routes live in `services/api/src/routes/admin/billing-ledger.js`. **Auth:** owner, finance, and front_desk (GET is already open to every staff role). Schema is migration `20261201234416_billing_ledger_invoices.sql` (applied in production). `charges.source` is added by `20261201234420` (applied). Invoice `status=sent` and `sent_at` come from `20261212114242` (applied). Ledger inserts still set `source: "manual"` and retry without the column if it is missing.

`person_id` and `participant_id` are aliases of the same UUID.

### `POST /api/admin/billing/charges`

Create a manual open charge (the **Owed** button). `charge_kind` is `manual`. Coverage start/end equal `due_at`.

**Body:**

```json
{
  "person_id": "uuid",
  "participant_id": "uuid alias of person_id",
  "account_id": "optional uuid (must be a membership)",
  "amount_cents": 4500,
  "description": "Drop-in class owed",
  "due_at": "YYYY-MM-DD"
}
```

`notes` is accepted as an alias of `description`.

**Response:** `{ "ok": true, "charge": { "id", "account_id", "participant_id", "amount_cents", "currency", "due_at", "status": "open", "notes", "description", "charge_kind": "manual", "source", "outstanding_cents", ... } }`

**Errors:** `400` `person_id_required`, `invalid_person_id`, `invalid_account_id`, `invalid_amount_cents`, `description_required`, `invalid_due_at`, `not_account_member`, `account_not_found`; `404` `participant_not_found`

### `POST /api/admin/billing/charges/:chargeId/void`

Soft-void an **open** charge. The row is not deleted. Charges with payment allocations cannot be voided (`charge_has_payments`); refund first.

**Body:** `{ "reason": "required text" }` (`void_reason` is accepted as an alias)

**Response:** `{ "ok": true, "charge": { "id", "status": "void", "void_reason", "voided_at", ... } }`

**Errors:** `400` `invalid_charge_id`, `reason_required`; `404` `charge_not_found`; `409` `charge_already_void`, `charge_already_paid`, `charge_has_payments`

### `GET /api/admin/billing/people`

Lightweight searchable people list with each person's open balance.

**Query:** `q` (optional, same min/max as participant search), `limit` / `offset` (shared pagination).

**Response:**

```json
{
  "ok": true,
  "rows": [
    {
      "person_id": "uuid",
      "participant_id": "uuid",
      "full_name": "Alex Billtest",
      "email": "alex.billtest@example.test",
      "cell_phone": null,
      "balance_owed_cents": 8000,
      "account_id": "uuid | null"
    }
  ]
}
```

**Errors:** `400` `query_min_length_2`, `query_too_long`, `invalid_pagination`; `503` `ledger_schema_unavailable` when `view_person_billing_balance` is missing

### `GET /api/admin/billing/people/:personId/ledger`

Per-person ledger: open charges (oldest due first), balance owed, invoices, payments, receipts, plus a combined `entries` array **newest first**.

**Query:** optional `account_id`.

**Response:**

```json
{
  "ok": true,
  "person": { "person_id": "uuid", "participant_id": "uuid", "full_name": "...", "email": null, "cell_phone": null },
  "account": { "account_id": "uuid", "role": "member", "status": "active", "primary_contact_name": "...", "primary_contact_email": null, "primary_contact_phone": null },
  "balance_owed_cents": 7000,
  "open_charges": [{ "id": "uuid", "amount_cents": 3000, "outstanding_cents": 2000, "due_at": "YYYY-MM-DD", "status": "open" }],
  "invoices": [{ "id": "uuid", "invoice_number": "INV-0001", "total_cents": 5000, "status": "issued", "sent_at": null }],
  "payments": [{ "id": "uuid", "amount_cents": 1000, "method": "cash", "allocations": [{ "charge_id": "uuid", "amount_cents": 1000 }] }],
  "receipts": [{ "id": "uuid", "receipt_number": 7, "receipt_kind": "money_in", "amount_cents": 1000 }],
  "entries": [{ "type": "payment | receipt | invoice | charge", "at": "ISO-8601", "id": "uuid" }]
}
```

**Errors:** `400` `invalid_person_id`, `invalid_account_id`, `not_account_member`; `404` `participant_not_found`

### `POST /api/admin/billing/ledger/payments`

Record a payment by **amount + person + method** (`cash` | `card` | `other`). Applies to that person's **oldest open charges first** (`due_at`, then `created_at`, then `id`), splitting across charges as needed, in one `record_ledger_payment` transaction that **always** creates a `money_in` receipt. Blocked when nothing is owed or when `amount_cents` exceeds the open balance.

**Body:**

```json
{
  "person_id": "uuid",
  "account_id": "optional uuid",
  "amount_cents": 6000,
  "method": "cash",
  "issued_by": "optional (defaults to req.staff.actorLabel)",
  "paid_at": "ISO-8601 optional",
  "notes": "optional",
  "idempotency_key": "optional-unique-string"
}
```

**Response:**

```json
{
  "ok": true,
  "payment_id": "uuid",
  "receipt_id": "uuid",
  "account_id": "uuid",
  "participant_id": "uuid",
  "amount_cents": 6000,
  "allocations": [{ "charge_id": "uuid", "amount_cents": 3000 }],
  "balance_owed_cents": 2000
}
```

**Errors:** `400` `person_id_required`, `invalid_person_id`, `invalid_account_id`, `invalid_amount_cents`, `invalid_payment_method`, `invalid_notes`, `invalid_idempotency_key`, `invalid_paid_at`, `not_account_member`, `issued_by_required`; `404` `participant_not_found`, `account_not_found`; `409` `nothing_owed` / `overpayment_not_allowed` (both include `balance_owed_cents`); `503` `ledger_rpc_unavailable`

This does not replace `POST /billing/record-payment` (explicit allocations). Use that route when the operator picks charge lines; use this route for the Cash App-style amount box.

### `POST /api/admin/billing/invoices`

Create a formal numbered invoice from the person's **open, uninvoiced** charges (optional `charge_ids` subset). Numbers are `INV-0001`, `INV-0002`, … from a single-row counter updated in the same transaction (`private.next_invoice_number`) so concurrent issuers neither duplicate nor skip numbers on rollback.

**Body:**

```json
{
  "person_id": "uuid",
  "account_id": "optional uuid",
  "due_at": "YYYY-MM-DD optional (default: latest linked charge due_at)",
  "issued_at": "YYYY-MM-DD optional (default: America/New_York today)",
  "charge_ids": ["optional uuid subset"],
  "created_by": "optional"
}
```

**Response:**

```json
{
  "ok": true,
  "invoice_id": "uuid",
  "invoice_number": "INV-0001",
  "account_id": "uuid",
  "participant_id": "uuid",
  "issued_at": "YYYY-MM-DD",
  "due_at": "YYYY-MM-DD",
  "status": "issued",
  "total_cents": 8000,
  "currency": "USD",
  "charge_ids": ["uuid"]
}
```

**Errors:** `400` `person_id_required`, `invalid_person_id`, `invalid_account_id`, `invalid_due_at`, `invalid_issued_at`, `invalid_charge_ids`, `not_account_member`, `charge_not_found`; `404` `participant_not_found`, `account_not_found`; `409` `nothing_to_invoice`; `503` `invoice_rpc_unavailable`

### `GET /api/admin/billing/invoices/:invoiceId`

Everything needed to print one invoice: header, person, account, and line items (description from `charges.notes`, snapshot `amount_cents`, current outstanding).

**Response:**

```json
{
  "ok": true,
  "invoice": {
    "id": "uuid",
    "invoice_number": "INV-0001",
    "account_id": "uuid",
    "participant_id": "uuid",
    "issued_at": "YYYY-MM-DD",
    "due_at": "YYYY-MM-DD",
    "status": "issued",
    "total_cents": 8000,
    "currency": "USD",
    "sent_at": null,
    "charge_ids": ["uuid"]
  },
  "person": { "person_id": "uuid", "full_name": "...", "email": null, "cell_phone": null },
  "account": { "account_id": "uuid", "status": "active", "primary_contact_name": "...", "primary_contact_email": null, "primary_contact_phone": null },
  "lines": [
    {
      "charge_id": "uuid",
      "amount_cents": 3000,
      "description": "Drop-in class owed",
      "charge_kind": "manual",
      "due_at": "YYYY-MM-DD",
      "status": "open",
      "outstanding_cents": 3000
    }
  ]
}
```

**Errors:** `400` `invalid_invoice_id`; `404` `invoice_not_found`; `503` `invoice_schema_unavailable`

Invoice objects on this route, the person ledger, and the list route include `sent_at` (`null` until marked sent). Status values are `issued`, `sent`, `paid`, `void`. Existing `issued` / `paid` / `void` callers are unchanged.

### `GET /api/admin/billing/invoices`

Paginated formal-invoice list. Optional `status` filter (`issued` | `sent` | `paid` | `void`).

**Query:** `status` (optional), `limit` / `offset` (shared pagination; default limit 50, max 200).

**Response:** `{ "ok": true, "rows": [{ "id", "invoice_number", "account_id", "participant_id", "issued_at", "due_at", "status", "total_cents", "currency", "sent_at", "charge_ids", ... }] }`

**Errors:** `400` `invalid_pagination`, `invalid_invoice_status`; `503` `invoice_schema_unavailable`

### `POST /api/admin/billing/invoices/:invoiceId/mark-sent`

Record that an invoice was sent to the payer. Lifecycle is `issued` → `sent` → `paid` / `void`.

**Body:** `{ "sent_at": "ISO-8601 optional" }` — omitted / empty defaults to now. Date-only `YYYY-MM-DD` is accepted as UTC midnight.

**Behavior:**

- `issued` → `sent`, sets `sent_at` (provided or now).
- Already `sent`: **idempotent 200**; returns the existing `sent_at` and does not overwrite it.
- `void`: `409` `invoice_already_void`.
- `paid`: **does not downgrade** to `sent`. If `sent_at` is null, stamps it; if `sent_at` is already set, returns the row unchanged.

**Response:** `{ "ok": true, "invoice": { "id", "status": "sent", "sent_at": "ISO-8601", ... } }` (`status` stays `paid` for the paid path).

**Errors:** `400` `invalid_invoice_id`, `invalid_sent_at`; `404` `invoice_not_found`; `409` `invoice_already_void`; `503` `invoice_schema_unavailable`

**Auth:** owner, finance, front_desk (same prefix as other `/billing/invoices*` writes).

---

### `POST /api/admin/billing/receipts/:receiptId/void`

**Body:** `{ "void_reason": "required text" }`

**Response:** `{ "ok": true, "receipt_id": "uuid" }`

---

### `POST /api/admin/billing/receipts/issue-for-refund`

After a **`payment_refunds`** row exists: voids the active **`money_in`** receipt for that payment (if any) and inserts **`money_out_refund`** tied to the refund.

**Body:** `{ "payment_refund_id": "uuid", "issued_by": "required", "notes": "optional" }`

---

### `GET /api/admin/billing/marketing-leads`

**Query:** `limit` — optional, default `100`, max `500` (clamped). Invalid `limit` → `400` `invalid_pagination`.

**Response:** `{ "ok": true, "rows": [ ... ] }`

---

### `GET /api/admin/billing/operating-expenses`

**Query:** `limit` — optional, default `100`, max `500` (clamped). Invalid `limit` → `400` `invalid_pagination`.

**Response:** `{ "ok": true, "rows": [ ... ] }`

---

### `POST /api/admin/billing/operating-expenses`

**Body:**

```json
{
  "category": "rent",
  "amount_cents": 120000,
  "expense_date": "2026-04-01",
  "vendor_name": "optional",
  "notes": "optional",
  "created_by": "optional"
}
```

**`category`:** `rent` | `utilities` | `other`

**Response:** `{ "ok": true, "id": "uuid" }`

---

### `POST /api/admin/billing/personal-finance-entries`

Operator-owned rows in **`personal_finance_entries`**: quick cash log or lightweight invoice drafts. Does **not** replace `payments` / `receipts`; use formal billing routes when you need allocations against `charges`.

**Body — cash received**

```json
{
  "entry_kind": "cash_received",
  "member_display_name": "Jane Doe",
  "amount_cents": 15000,
  "method": "cash",
  "issued_by": "Your name",
  "notes": "optional",
  "account_id": "optional uuid",
  "charge_id": "optional uuid"
}
```

**`method`:** one of `cash`, `card`, `cashapp`, `venmo`, `paypal`, `zelle`, `other`.

**Body — invoice**

```json
{
  "entry_kind": "invoice",
  "member_display_name": "Jane Doe",
  "amount_cents": 15000,
  "issued_by": "Your name",
  "notes": "optional",
  "due_at": "2026-04-23",
  "invoice_status": "draft"
}
```

If `due_at` is omitted, the API defaults to **tomorrow (UTC date)**. `invoice_status` defaults to `draft` and must be one of `draft`, `sent`, `paid`, `void`.

**Response:** `{ "ok": true, "id": "<uuid>" }`

---

### `GET /api/admin/billing/personal-finance-entries`

**Query:** `limit` (optional, default `100`, max `500`, clamped; invalid → `400` `invalid_pagination`), `entry_kind` (optional: `cash_received` or `invoice`)

**Response:** `{ "ok": true, "rows": [ ... ] }`

---

### `POST /api/admin/billing/personal-finance-entries/:entryId/invoice-status`

Updates **`invoice_status`** for an **`invoice`** entry only.

**Body:** `{ "status": "sent" }` — one of `draft`, `sent`, `paid`, `void`

**Response:** `{ "ok": true, "id": "<uuid>", "invoice_status": "sent" }`

---

### Scheduling (`/api/admin/scheduling/*`)

Session and attendance writes for front-desk workflows. Requires migration **0020** (`sessions.cancelled_at`). Template CRUD uses existing `schedule_templates`. Recurring generation uses **20260914202053** (`generate_sessions` RPC + unique `(schedule_template_id, starts_at)`), with Eastern-time conversion and idempotent cancel from **`20261101100500_scheduling_v2_eastern_time_and_cancel_idempotency.sql`** (applied in production). Soft-cancel remains the only session delete.

`day_of_week` is ISO-8601 (`1` = Monday … `7` = Sunday). Template `start_time` is America/New_York wall-clock on each matching calendar date. `generate_sessions` converts it to UTC the same way as `gymTime`: the earlier instant when the civil time repeats, and no session when the civil time does not exist.

#### `GET /api/admin/scheduling/templates`

List schedule templates.

**Query:** `include_inactive=true`, `limit` (default 50, max 200, clamped), `offset` (default 0)

Inactive templates are omitted unless `include_inactive=true`.

**Response:** `{ "ok": true, "limit", "offset", "rowCount", "rows": [ ... ] }`

**Errors:** `400` — `invalid_pagination`

#### `GET /api/admin/scheduling/templates/:templateId`

**Response:** `{ "ok": true, "template": { ... } }`

**Errors:** `400` — `invalid_template_id`; `404` — `template_not_found`

#### `POST /api/admin/scheduling/templates`

**Body (JSON):**

```json
{
  "name": "Class 1",
  "day_of_week": 1,
  "start_time": "19:00",
  "duration_minutes": 60,
  "is_active": true,
  "notes": "optional"
}
```

`is_active` defaults to `true`. `start_time` is `HH:MM` or `HH:MM:SS`.

**Response:** `{ "ok": true, "template": { ... } }`

**Errors:** `400` — `name_required`, `invalid_day_of_week` (must be integer 1–7), `invalid_start_time` (`HH:MM` or `HH:MM:SS`), `invalid_duration_minutes` (integer > 0), `invalid_is_active` (boolean), `invalid_notes` (string or null). Wrong types are rejected, not coerced.

#### `PATCH /api/admin/scheduling/templates/:templateId`

Partial update. Deactivate with `"is_active": false`. Existing sessions are not rewritten when a template changes.

**Response:** `{ "ok": true, "template": { ... } }`

**Errors:** `400` — `no_updates`, same field keys as create; `404` — `template_not_found`

#### `POST /api/admin/scheduling/generate-sessions`

Expands **active** templates into `sessions` for an inclusive calendar-date range via RPC `generate_sessions` (`service_role` execute only). Optional `template_id` limits generation to one template. `session_label` is the template `name`. `starts_at` is template `start_time` interpreted as **America/New_York** wall-clock and stored in UTC. `ends_at` is that instant plus `duration_minutes`.

Examples: `2026-06-01 19:00` → `2026-06-01T23:00:00Z` (EDT); `2026-01-05 19:00` → `2026-01-06T00:00:00Z` (EST); `2026-11-01 01:30` → `2026-11-01T05:30:00Z` (earlier fall-back instant). `2027-03-14 02:30` is omitted: `created_count` and `skipped_count` do not include it.

Generating the same range twice does not create duplicates: unique `(schedule_template_id, starts_at)` (including cancelled sessions). Retry response: `created_count: 0` and `skipped_count` for already-present occurrences. Wrapper response keys are unchanged. Each created session includes `class_id: null`; generation does not assign a class.

**Body (JSON):**

```json
{
  "start": "2026-06-01",
  "end": "2026-06-07",
  "template_id": "uuid optional"
}
```

Max span is 366 days (`end - start`).

**Response:** `{ "ok": true, "start", "end", "created_count", "skipped_count", "created": [ ... sessions ... ] }`

**Errors:** `400` — `invalid_start`, `invalid_end`, `end_must_be_on_or_after_start`, `range_too_long`, `invalid_template_id`, `template_inactive`; `404` — `template_not_found`

#### `GET /api/admin/scheduling/sessions`

List sessions with optional filters.

**Query:** `start`, `end` (YYYY-MM-DD), `session_label`, `include_cancelled=true`, `limit` (default 50, max 200, clamped), `offset` (default 0)

**Response:** `{ "ok": true, "limit", "offset", "rowCount", "rows": [ ... ] }`

Each session includes `class_id` (`uuid` or `null`) and `capacity` (integer 1–500 or `null`).

**Errors:** `400` — `invalid_start`, `invalid_end`, `invalid_pagination`

#### `GET /api/admin/scheduling/sessions/:sessionId`

Single session plus its `attendance_records`.

**Response:** `{ "ok": true, "session": { ... }, "attendance": [ ... ] }`

#### `POST /api/admin/scheduling/sessions`

**Body (JSON):**

```json
{
  "starts_at": "ISO-8601 datetime",
  "ends_at": "ISO-8601 datetime",
  "session_label": "optional e.g. Class 1",
  "schedule_template_id": "uuid optional",
  "class_id": "uuid optional",
  "capacity": 12,
  "notes": "optional"
}
```

**Response:** `{ "ok": true, "session": { ... } }`

Session objects include `class_id` (`uuid` or `null`) and `capacity` (integer 1–500 or `null`). Omitting `class_id` stores null and does not change the other fields. Omitting `capacity` stores null; booking then uses `classes.capacity` when `class_id` is set.

**Errors:** `400` — `invalid_starts_at`, `invalid_ends_at`, `ends_at_must_be_after_starts_at`, `invalid_schedule_template_id`, `invalid_session_label` (string or null), `invalid_notes` (string or null), `invalid_class_id`, `invalid_capacity`; `404` — `class_not_found`. Unique `(schedule_template_id, starts_at)` → `409` `already_exists`. Missing template FK → `400` `related_record_not_found`.

#### `PATCH /api/admin/scheduling/sessions/:sessionId`

Partial update. Set `"cancel": true` to soft-cancel via RPC `cancel_session`. The first cancel sets `cancelled_at` and appends one `event_ledger` row (`session.cancelled`, category `system`, reason `manual_cancellation`). Cancelling an already-cancelled session returns **200** with the original session: `cancelled_at` and `updated_at` stay put, and no second event is written. `"cancel": false` clears `cancelled_at`. Reschedule with `starts_at` / `ends_at`. A notes edit on an already-cancelled session still applies and does not move `cancelled_at`.

**Response:** `{ "ok": true, "session": { ... } }` (same session fields as before, plus `class_id` and `capacity`)

`class_id` is optional. Send `null` or `""` to clear the link. A class that does not exist returns `class_not_found`. Other fields are unchanged when only `class_id` is sent. `capacity` is optional (integer 1–500). Send `null` or `""` to clear it.

**Errors:** `400` — `no_updates`, `invalid_starts_at`, `invalid_ends_at`, `ends_at_must_be_after_starts_at`, `invalid_schedule_template_id`, `invalid_session_label`, `invalid_notes`, `invalid_cancel` (boolean), `invalid_class_id`, `invalid_capacity`; `404` — `session_not_found`, `class_not_found`; `409` — `already_exists`

#### `POST /api/admin/scheduling/sessions/:sessionId/attendance`

Upserts attendance for one or more participants (unique per session + participant).

**Body (JSON):**

```json
{
  "records": [
    { "participant_id": "uuid", "status": "present | no_show | cancelled", "recorded_by": "optional" }
  ],
  "enforce_entitlement": true,
  "recorded_by": "optional default for rows without recorded_by"
}
```

When `enforce_entitlement` is true (default), `present` rows call `can_attend_group_session` first; blocked participants appear in `blocked` and are not upserted.

**Response:** `{ "ok": true, "session_id", "upserted": [ ... ], "blocked": [ { "participant_id", "reason" } ] }`

**Errors:** `400` — `session_cancelled`, `all_records_blocked`, validation errors

---

### Scheduling v2 (`/api/admin/scheduling-v2/*` and public calendar)

Class catalog, session content, and staff-operated booking. Migrations **`20261101100000`**, **`20261101101000`**, **`20261113175150`**, **`20261113190000`**, **`20261215120000`**, and **`20261215130000`** are applied in production. Staff can materialize weekly `classes` into `sessions` for the next 4 Eastern weeks via `POST /api/admin/scheduling-v2/generate-sessions` (RPC `generate_sessions_from_classes`). `session_content` and `bookings` attach to existing `sessions` rows. `sessions.class_id` optionally points at a class. `sessions.capacity` is an optional per-session seat cap; booking uses it when set, otherwise `classes.capacity`. Class credits (SCH-5) reuse `plan_entitlements` + `entitlement_credits`; migration `20261215140000` needs owner OK before production apply.

Staff mutations follow the existing scheduling RBAC matrix (`owner`, `front_desk`). Finance may **read** classes, session content, and booking rosters and is **forbidden** on writes. Auth is the shared `requireAdmin` middleware: `x-admin-key` **or** cookie session; cookie mutations need `Origin` in `ADMIN_ALLOWED_ORIGINS`.

`day_of_week` is ISO-8601 (`1` = Monday … `7` = Sunday). `start_time` is gym-local `HH:MM` or `HH:MM:SS` in **America/New_York**, the same clock as v1 `schedule_templates.start_time`. `recurrence` is `weekly` only. Public occurrences are still expanded from `classes`; staff generation writes matching `sessions` rows.

Seven stub groups still return `501 not_implemented`: admin `scheduling-v2/class-types`, `scheduling-v2/instructors`, and v2 session **create/patch**; public `GET /api/calendar/class-types` and `GET /api/calendar/sessions`; member `GET/POST /api/member/bookings` and `GET /api/member/me`. Session **list**, **cancel**, **content**, and **bookings** under a session id are implemented.

#### `GET /api/admin/scheduling-v2/classes`

List classes.

**Query:** `include_inactive=true`, `limit` (default 50, max 200, clamped), `offset` (default 0)

Inactive classes are omitted unless `include_inactive=true`.

**Response:** `{ "ok": true, "limit", "offset", "rowCount", "rows": [ ... ] }`

**Errors:** `400` — `invalid_pagination`

#### `GET /api/admin/scheduling-v2/classes/:classId`

**Response:** `{ "ok": true, "class": { "id", "name", "description", "instructor", "day_of_week", "recurrence", "start_time", "duration_minutes", "capacity", "is_active", "created_at", "updated_at" } }`

**Errors:** `400` — `invalid_class_id`; `404` — `class_not_found`

#### `POST /api/admin/scheduling-v2/classes`

**Body (JSON):**

```json
{
  "name": "Class 1",
  "description": "Bring a towel",
  "instructor": "Alex Rivera",
  "day_of_week": 1,
  "start_time": "19:00",
  "duration_minutes": 90,
  "capacity": 16,
  "recurrence": "weekly",
  "is_active": true
}
```

`is_active` defaults to `true`. `recurrence` defaults to `weekly`. `description` is optional; blank stores null; trimmed length is 1–2000. `capacity` is an integer 1–500. `duration_minutes` is the default duration, an integer 1–1440. Sessions keep their own `starts_at` / `ends_at`.

**Response:** `{ "ok": true, "class": { ... } }`

**Errors:** `400` — `invalid_name`, `invalid_description`, `invalid_instructor`, `invalid_day_of_week`, `invalid_start_time`, `invalid_duration_minutes`, `invalid_capacity`, `invalid_recurrence`, `invalid_is_active`

#### `PATCH /api/admin/scheduling-v2/classes/:classId`

Partial update. Deactivate with `"is_active": false`. Public occurrence listing is computed on read, so template edits apply to future expansions immediately.

**Response:** `{ "ok": true, "class": { ... } }`

**Errors:** `400` — `no_updates`, same field keys as create, including `invalid_description`; `404` — `class_not_found`

Send `"description": null` to clear the description. `duration_minutes` remains the default duration.

#### `DELETE /api/admin/scheduling-v2/classes/:classId`

Hard-deletes the catalog row. Bookings hang off `sessions`, not `classes`; deleting a class sets `sessions.class_id` to null and leaves bookings in place. Prefer `"is_active": false` to hide a class without deleting it.

**Response:** `{ "ok": true, "class": { ... } }` (deleted row)

**Errors:** `400` — `invalid_class_id`; `404` — `class_not_found`

#### `POST /api/admin/scheduling-v2/generate-sessions`

Staff-only (owner / `front_desk`). Expands **active** weekly `classes` into `sessions` for the next **4** gym-local calendar days × 7 (`America/New_York`) via RPC `generate_sessions_from_classes` (`service_role` execute only). No scheduler. Optional `class_id` limits generation to one class. Optional `start` / `end` (`YYYY-MM-DD`) override the default window; both must be sent together. Inclusive range, max 28 calendar days.

`session_label` is the class `name`. `class_id` and `capacity` are copied from the class. `starts_at` is class `start_time` interpreted as **America/New_York** wall-clock and stored in UTC (same `ny_wall_clock_to_utc` / `gymTime` rules as `generate_sessions`). Spring-forward nonexistent times are omitted and are not counted as skipped.

Generating the same range twice does not create duplicates: unique `(class_id, starts_at)` (including cancelled sessions). Retry response: `created_count: 0` and `skipped_count` for already-present occurrences.

**Body (JSON, all optional):**

```json
{
  "start": "2026-06-01",
  "end": "2026-06-28",
  "class_id": "uuid optional"
}
```

Omit `start` and `end` to use gym-today through gym-today + 27 days.

**Response:** `{ "ok": true, "start", "end", "created_count", "skipped_count", "created": [ session rows ] }`

**Errors:** `400` — `invalid_start`, `invalid_end`, `end_must_be_on_or_after_start`, `range_too_long`, `invalid_class_id`, `class_inactive`; `404` — `class_not_found`; `403` — `forbidden` (finance)

Migration `20261215120000_generate_sessions_from_classes.sql` is applied in production.

#### `GET /api/admin/scheduling-v2/sessions`

Staff session list with seat counts. Default window is the next **14** gym-local calendar days when `start` / `end` are omitted. Both `start` and `end` must be sent together (`YYYY-MM-DD`). Bounds are UTC day start/end on `starts_at`, matching v1 `GET /api/admin/scheduling/sessions`. Cancelled sessions are omitted unless `include_cancelled=true`.

**Query:** `start`, `end`, `include_cancelled=true`, `limit` (default 50, max 200, clamped), `offset` (default 0)

**Response:**

```json
{
  "ok": true,
  "start": "2026-06-01",
  "end": "2026-06-14",
  "limit": 50,
  "offset": 0,
  "rowCount": 1,
  "rows": [
    {
      "id": "uuid",
      "starts_at": "2026-06-01T23:00:00.000Z",
      "ends_at": "2026-06-02T00:00:00.000Z",
      "session_label": "Class 1",
      "schedule_template_id": null,
      "class_id": "uuid",
      "notes": null,
      "cancelled_at": null,
      "created_at": "2026-05-01T00:00:00.000Z",
      "updated_at": "2026-05-01T00:00:00.000Z",
      "capacity": 16,
      "booked_count": 10,
      "occupied_count": 12,
      "open_count": 4,
      "waitlist_count": 3
    }
  ]
}
```

`capacity` is `sessions.capacity` or, if that is null, `classes.capacity`. `occupied_count` is `booked` + `attended` + `no_show`. `booked_count` is status `booked` only. `open_count` is `max(0, capacity - occupied_count)` or `null` when capacity is unset.

**Errors:** `400` — `invalid_pagination`, `invalid_start`, `invalid_end`, `end_must_be_on_or_after_start`

#### `GET /api/admin/scheduling-v2/sessions/:sessionId`

**Response:** `{ "ok": true, "session": { ... } }` (same session object as the list row)

**Errors:** `400` — `invalid_session_id`; `404` — `session_not_found`

#### `POST /api/admin/scheduling-v2/sessions/:sessionId/cancel`

Soft-cancel via RPC `cancel_session`. Repeat cancel is a no-op (`already_cancelled: true`, original `cancelled_at`). Finance is forbidden.

**Response:** `{ "ok": true, "already_cancelled": false, "session": { ... } }`

**Errors:** `400` — `invalid_session_id`; `404` — `session_not_found`; `403` — `forbidden`

`POST /api/admin/scheduling-v2/sessions` and `PATCH /api/admin/scheduling-v2/sessions/:sessionId` stay `501 not_implemented`. Create/patch remain on v1 `/api/admin/scheduling/sessions`.

#### `GET /api/admin/scheduling-v2/session-content`

List session content. Staff see every visibility, including `members`.

**Query:** `visibility` (`staff` | `members` | `public`), `session_id` (uuid), `limit` (default 50, max 200, clamped), `offset` (default 0)

Rows are ordered by `created_at`, then `id`.

**Response:** `{ "ok": true, "limit", "offset", "rowCount", "rows": [ { "id", "session_id", "notes", "video_url", "visibility", "created_at", "updated_at" } ] }`

**Errors:** `400` — `invalid_pagination`, `invalid_visibility`, `invalid_session_id`

#### `GET /api/admin/scheduling-v2/sessions/:sessionId/content`

**Response:** `{ "ok": true, "content": { "id", "session_id", "notes", "video_url", "visibility", "created_at", "updated_at" } }`

**Errors:** `400` — `invalid_session_id`; `404` — `session_not_found`, `content_not_found`

#### `POST /api/admin/scheduling-v2/sessions/:sessionId/content`

Creates the one content row for a session. `visibility` defaults to `staff`. `notes` and `video_url` are optional; blank strings are stored as null. `notes` is trimmed and limited to 8000 characters. `video_url` must be an absolute `https` URL (max 2048 characters, no userinfo). A leading `HTTPS://` is stored as `https://`.

```json
{
  "notes": "Bring a towel",
  "video_url": "https://videos.example.com/class-1",
  "visibility": "staff"
}
```

**Response:** `{ "ok": true, "content": { ... } }`

**Errors:** `400` — `invalid_session_id`, `invalid_notes`, `invalid_video_url`, `invalid_visibility`; `404` — `session_not_found`; `409` — `already_exists`

#### `PATCH /api/admin/scheduling-v2/sessions/:sessionId/content`

Partial update. Send `null` to clear `notes` or `video_url`. `visibility` accepts `staff`, `members`, or `public` (case-insensitive).

**Response:** `{ "ok": true, "content": { ... } }`

**Errors:** `400` — `no_updates`, `invalid_notes`, `invalid_video_url`, `invalid_visibility`; `404` — `session_not_found`, `content_not_found`

#### `DELETE /api/admin/scheduling-v2/sessions/:sessionId/content`

Hard-deletes the content row. The session remains.

**Response:** `{ "ok": true, "content": { ... } }` (deleted row)

**Errors:** `400` — `invalid_session_id`; `404` — `session_not_found`, `content_not_found`

`members` is stored and visible on these staff routes. No member API serves it until lane A4.

Booking RPCs (`book_session`, `cancel_booking`, `check_in_booking`, `mark_booking_no_show`) are `service_role` execute-only. They lock the session row. Limited `booked` rows hold a class credit; check-in consumes it; early cancel releases it. Waitlist does not hold until promoted. Staff-key callers also pass `p_staff_user_id` (`staff_users.id`) so `booked_by` / `cancelled_by` / `checked_in_by` / `no_show_by` store the UUID. Optional `p_override` / JSON `override` books without a hold. Shared `ADMIN_API_KEY` and cookie sessions leave UUID actor columns null. JSON `created_by` / `cancelled_by` / `checked_in_by` / `no_show_by` stay text actor labels; JSON `booked_by` is the staff UUID or `null`; JSON `credit_state` is `none` / `held` / `consumed` / `released`. Migration `20261215150000_booking_credit_holds.sql` needs owner OK before production apply.

#### `GET /api/admin/scheduling-v2/sessions/:sessionId/bookings`

Roster for one session. Requires a `sessions` row. Rows are ordered booked, waitlisted, attended, no_show, cancelled, late_cancelled, then `created_at`, then `id`. Participant objects are `id`, `full_name`, `email`, `is_placeholder` only (no address, phone, or date of birth). Placeholders may book and check in before signing a waiver; `book_session` / `check_in_booking` do not inspect waiver rows.

**Query:** `limit` (default 50, max 200, clamped), `offset` (default 0)

**Response:**

```json
{
  "ok": true,
  "session_id": "uuid",
  "capacity": 16,
  "occupied_count": 12,
  "booked_count": 10,
  "waitlist_count": 3,
  "limit": 50,
  "offset": 0,
  "rowCount": 13,
  "rows": [
    {
      "id": "uuid",
      "session_id": "uuid",
      "participant_id": "uuid",
      "status": "booked",
      "credit_state": "held",
      "created_at": "2026-05-01T12:00:00.000Z",
      "updated_at": "2026-05-01T12:00:00.000Z",
      "cancelled_at": null,
      "checked_in_at": null,
      "no_show_at": null,
      "promoted_at": null,
      "created_by": "staff:uuid",
      "booked_by": "uuid-or-null",
      "cancelled_by": null,
      "checked_in_by": null,
      "no_show_by": null,
      "participant": { "id": "uuid", "full_name": "Pat One", "email": "pat@example.com", "is_placeholder": false }
    }
  ]
}
```

`capacity` is `sessions.capacity` or, if that is null, `classes.capacity` (or `null` when neither is set). `occupied_count` is `booked` + `attended` + `no_show`. `booked_count` is status `booked` only.

**Errors:** `400` — `invalid_session_id`, `invalid_pagination`; `404` — `session_not_found`

#### `POST /api/admin/scheduling-v2/sessions/:sessionId/bookings`

Create a booking for a participant. Full sessions waitlist in FIFO order (HTTP 200, `status: "waitlisted"`). Duplicate active bookings return `already_booked`. Cancelled sessions return `booking_closed`. Limited plans **hold** one class credit when the row is `booked`. Waitlisted rows do not hold until promoted. Unlimited plans, access overrides, and staff `override: true` do not hold. A limited participant with no remaining credit is `409 no_credit` unless `override` is true. Auto-promotion skips waitlisted people who cannot hold a credit.

**Body:** `{ "participant_id": "uuid", "override": false }`

**Response:** `{ "ok": true, "booking": { ... } }` (same booking fields as the roster row, without `participant`)

**Errors:** `400` — `invalid_session_id`, `invalid_participant_id`, `capacity_not_configured`; `404` — `session_not_found`, `participant_not_found`; `409` — `already_booked`, `booking_closed`, `no_credit`

#### `POST /api/admin/scheduling-v2/bookings/:bookingId/cancel`

Cancel a booked or waitlisted row via `cancel_booking`. More than 3 elapsed hours before `starts_at` → `cancelled` and a held credit is **released**. At or inside 3 hours (including exactly 3h) → `late_cancelled` and a held credit is **consumed**. Both free the spot. A booked cancel auto-promotes the oldest waitlisted row that can hold a credit (people with none left stay waitlisted). A waitlist cancel does not. Repeat cancel is a no-op (`200` with the existing row, `promoted: null`). Attended and no-show rows return `not_booked`. Auto-promotion posts a first-name-only notice to `DISCORD_WEBHOOK_URL` (same helper as the daily digest). Missing webhook or Discord errors are fail-soft and do not change the HTTP result.

**Response:** `{ "ok": true, "booking": { ... }, "promoted": { ... } | null }`

**Errors:** `400` — `invalid_booking_id`; `404` — `booking_not_found`; `409` — `not_booked`

#### `POST /api/admin/scheduling-v2/bookings/:bookingId/check-in`

Marks a booked row `attended` and **consumes** a held class credit (`credit_state: "consumed"`). Repeat check-in is a no-op. Waitlisted, cancelled, and no-show rows return `not_booked`. When the participant has no `waivers` row, the response includes `waiver_warning: true` but check-in still succeeds. A valid waiver is any `waivers` row for that participant.

**Response:** `{ "ok": true, "booking": { ... }, "waiver_warning": false }`

**Errors:** `400` — `invalid_booking_id`; `404` — `booking_not_found`; `409` — `not_booked`

#### `POST /api/admin/scheduling-v2/bookings/:bookingId/no-show`

Marks a booked row `no_show` at or after `starts_at` and **consumes** a held class credit. Does not promote the waitlist. Repeat no-show is a no-op. Before start → `booking_closed`.

**Response:** `{ "ok": true, "booking": { ... } }`

**Errors:** `400` — `invalid_booking_id`; `404` — `booking_not_found`; `409` — `not_booked`, `booking_closed`

#### `GET /api/admin/scheduling-v2/participants/:participantId/credits`

Current class-credit snapshot for one participant. 1 credit = 1 class. Unlimited matching group entitlements never use credits (`mode: "unlimited"`, `remaining: null`). Limited weekly quantity comes from `plan_entitlements` (`calendar_week`, Monday). The gym week is the America/New_York Monday, not UTC `date_trunc('week')`.

**Query:** optional `session_id` (uuid) to pick weekday vs open-mat kind from that session; optional `week_start` (`YYYY-MM-DD`, Eastern Monday, noon Eastern used as `p_at`). Default is the current gym week and weekday kind.

**Response:**
```json
{
  "ok": true,
  "credits": {
    "participant_id": "uuid",
    "week_start": "2026-12-14",
    "kind": "weekday",
    "mode": "limited",
    "weekly_limit": 1,
    "adjustments": 0,
    "held": 0,
    "consumed": 0,
    "spent": 0,
    "remaining": 1,
    "entitlement_id": "uuid",
    "applies_to": "weekday",
    "access_override": false
  }
}
```

`mode` is `limited`, `unlimited`, or `none`. `held` / `consumed` count booking credit states for this gym week and kind. `access_override` is true when an `access_overrides` row is still in force; those participants book without holding a credit. Affiliate money RPCs (`apply_credits_to_account`, `get_referrer_credit_balance`) are unrelated.

**Errors:** `400` — `invalid_participant_id`, `invalid_session_id`, `invalid_week_start`; `404` — `participant_not_found`, `session_not_found`

#### `POST /api/admin/scheduling-v2/participants/:participantId/credits/adjust`

Staff grant or deduction on the existing `entitlement_credits` ledger. Quantity is a non-zero signed integer. Reason is required (trimmed, 1–500). Week-scoped adjustments reset the following Eastern Monday. Omit `week_start` to use the current gym week. A null `week_start` is not accepted on HTTP (always week-scoped); rolling bonuses stay a database-only option.

**Body:** `{ "quantity": 1, "reason": "makeup class", "week_start": "2026-12-14" }`

**Response:** `{ "ok": true, "adjustment": { "id", "participant_id", "quantity", "reason", "week_start", "issued_at", "issued_by" }, "credits": { ...same as GET... } }`

`issued_by` is `staff_users.id` when a staff key called (AUTH-2). Shared `ADMIN_API_KEY` and cookie sessions leave it null. Finance is read-only (`403 forbidden`).

**Errors:** `400` — `invalid_participant_id`, `invalid_quantity`, `invalid_reason`, `invalid_week_start`; `404` — `participant_not_found`; `403` — `forbidden`

Needs owner OK before production apply of migration `20261215140000_class_credits.sql`.

#### `GET /api/admin/scheduling-v2/reports/attendance`

Read-only per-session attendance counts for a date range. Counts bookings whose session `starts_at` falls in the inclusive UTC day window (same bounds as `GET /sessions`). Default window is the last **14** gym-local days when `from` / `to` are omitted. Both must be sent together. Max range **92** days.

**Query:** `from`, `to` (`YYYY-MM-DD`)

**Response:**
```json
{
  "ok": true,
  "from": "2026-12-15",
  "to": "2026-12-16",
  "rowCount": 1,
  "rows": [
    {
      "session_id": "uuid",
      "starts_at": "2026-12-15T00:00:00.000Z",
      "ends_at": "2026-12-15T01:00:00.000Z",
      "session_label": "Gi Fundamentals",
      "class_id": "uuid",
      "cancelled_at": null,
      "booked": 2,
      "checked_in": 1,
      "no_shows": 0,
      "late_cancels": 1
    }
  ]
}
```

`booked` is status `booked` only. Finance may read.

**Errors:** `400` — `invalid_from`, `invalid_to`, `end_must_be_on_or_after_start`, `range_too_long`

#### `GET /api/admin/scheduling-v2/reports/participants`

Read-only per-participant totals for the same date range: `classes_attended` (status `attended`) and `credits_used` (`credit_state` `consumed`).

**Query:** `from`, `to` (`YYYY-MM-DD`)

**Response:** `{ "ok": true, "from", "to", "rowCount", "rows": [ { "participant_id", "full_name", "email", "classes_attended", "credits_used" } ] }`

**Errors:** same as the session report.

#### `GET /api/calendar/occurrences` (public)

Read-only list of upcoming occurrences for the next **14** gym-local calendar days (`America/New_York`). No admin key. Inactive classes are omitted. Occurrences whose `ends_at` is already in the past are omitted. Spring-forward nonexistent wall times are skipped; fall-back repeats use the earlier (DST) instant.

Per-IP rate limit (default **60 / 15 minutes**, env `CALENDAR_OCCURRENCES_RATE_LIMIT_MAX` /
`CALENDAR_OCCURRENCES_RATE_LIMIT_WINDOW_MS`). Over-limit requests return
`429 { "ok": false, "error": "rate_limited" }`.

Optional `Authorization: Bearer …` is accepted and ignored. It does not reveal `members` or `staff` session content.

Each occurrence includes `session_id` and `open_spots` when a unique non-cancelled `sessions` row matches `class_id` + `starts_at`. Unmaterialized (or ambiguous) occurrences have `session_id: null` and `open_spots` equal to class `capacity`. `open_spots` is `max(0, capacity - occupied)` for a matched session; waitlisted rows do not occupy a seat. Occupying statuses are `booked`, `attended`, and `no_show`.

When exactly one non-cancelled `sessions` row shares an occurrence's `starts_at` and its `session_label` equals the class `name`, and that session's `session_content.visibility` is `public`, the occurrence includes:

```json
"content": {
  "notes": "Bring a towel",
  "video_url": "https://videos.example.com/class-1",
  "visibility": "public"
}
```

Otherwise the occurrence has no `content` key. `staff` and `members` rows are not selected. A non-https `video_url` is not copied onto the public object. Two sessions matching the same occurrence omit `content`.

**Response:**

```json
{
  "ok": true,
  "timezone": "America/New_York",
  "window": { "start_date": "2026-11-06", "end_date": "2026-11-19", "days": 14 },
  "occurrences": [
    {
      "class_id": "uuid",
      "name": "Class 1",
      "instructor": "Alex Rivera",
      "day_of_week": 1,
      "recurrence": "weekly",
      "start_time": "19:00:00",
      "duration_minutes": 90,
      "capacity": 16,
      "gym_date": "2026-11-09",
      "starts_at": "2026-11-10T00:00:00.000Z",
      "ends_at": "2026-11-10T01:30:00.000Z",
      "session_id": "uuid or null",
      "open_spots": 16
    }
  ]
}
```

There is no roster and no waitlist names. `starts_at` / `ends_at` are UTC instants.

**Errors:** `500` — `supabase_not_configured` / `server_error`; `429` — `rate_limited`

#### `GET /api/calendar/classes` (public)

Read-only list of **active** classes. No admin key. Inactive classes are omitted. There is no `include_inactive` switch on this route.

Optional `Authorization: Bearer …` is accepted and ignored.

The class object matches the admin class: `id`, `name`, `description`, `instructor`, `day_of_week`, `recurrence`, `start_time`, `duration_minutes` (default duration), `capacity`, `is_active`, `created_at`, `updated_at`. Rows are ordered by `day_of_week`, `start_time`, then `name`.

Per-IP rate limit uses the same default (**60 / 15 minutes**) and the same env knobs as occurrences (`CALENDAR_OCCURRENCES_RATE_LIMIT_MAX` / `CALENDAR_OCCURRENCES_RATE_LIMIT_WINDOW_MS`). The counters are separate, so reading occurrences does not consume the class-list budget. Over-limit requests return `429 { "ok": false, "error": "rate_limited" }`.

**Response:**

```json
{
  "ok": true,
  "classes": [
    {
      "id": "uuid",
      "name": "Class 1",
      "description": "Bring a towel",
      "instructor": "Alex Rivera",
      "day_of_week": 1,
      "recurrence": "weekly",
      "start_time": "19:00:00",
      "duration_minutes": 90,
      "capacity": 16,
      "is_active": true,
      "created_at": "2026-11-01T00:00:00.000Z",
      "updated_at": "2026-11-01T00:00:00.000Z"
    }
  ]
}
```

**Errors:** `500` — `supabase_not_configured` / `server_error`; `429` — `rate_limited`

---

### `POST /api/admin/notifications/discord/payment-reminders`

Reads **`view_payer_payment_reminders`** (one outstanding charge per row; overdue + due within 3 days) and posts a formatted message to **`DISCORD_WEBHOOK_URL`**. Charge lines use the obligation label when present. Monthly / subscription charges (`charge_kind = monthly_period` or linked to a subscription/plan) fall back to the plan name, then **Monthly charge** — never **One-off charge**. Genuine one-off charges still use their description or **One-off charge**.

**Auth:** `x-admin-key` (shared owner key or an `owner` staff key) **or** `x-cron-secret` (when `CRON_SECRET` is configured on the API).

**Response:** `{ "ok": true, "posted": true, "rowCount": N }`

**Errors:** `500` — `discord_webhook_not_configured`; `502` — Discord HTTP failure

---

### `POST /api/admin/notifications/discord/daily-digest`

Posts a **daily summary** to Discord: new **`marketing_leads`** in the last 24 hours, counts for payment reminders, plus the same overdue / due-soon list as the payment-reminders route. The header and `summary.date` use the **America/New_York** calendar date (not UTC). Charge labels follow the payment-reminders rules (plan name or **Monthly charge** for subscription / `monthly_period` rows).

**Auth:** `x-admin-key` (shared owner key or an `owner` staff key) **or** `x-cron-secret` (when `CRON_SECRET` is configured on the API).

**Response:** `{ "ok": true, "posted": true, "summary": { "date", "reminderTotal", "overdueCount", "dueSoonCount", "marketingLeads24h" } }`

---

### `POST /api/admin/participants/placeholders`

Create a name-only placeholder participant, bind an account, and optionally enroll in a plan **without** an initial charge. Calls RPC `create_placeholder_participant` (migration `20261124120000`, applied in production). The RPC is one transaction: participant + account + `account_members` + optional `create_subscription(..., create_initial_charge := false)`. Failure rolls back every row.

**Auth:** `requireAdmin`. Mutations: **owner** and **front_desk**. **finance** is `403 forbidden`.

Email and phone may be omitted. Stored canonical name is `participants.full_name` (`first_name` + space + `last_name`), matching waiver submit. Unknown date of birth: send `dob_is_placeholder: true` and `dob_placeholder_reason`. Omitted `date_of_birth` then stores the documented stand-in **`1900-01-01`**. Using `1900-01-01` without the flag is `400 dob_is_placeholder_required`.

**Duplicate names:** `409 duplicate_name` when an unmerged participant already has the same `full_name` (case-insensitive). Response includes `existing_participant_id` when the RPC detail is present. There is no force-create flag; enroll the existing person instead.

**Body (JSON):**

```json
{
  "first_name": "Casey",
  "last_name": "Placeholder",
  "email": "optional@example.invalid",
  "phone": "optional",
  "date_of_birth": "YYYY-MM-DD optional when dob_is_placeholder is true",
  "dob_is_placeholder": true,
  "dob_placeholder_reason": "DOB unknown at desk",
  "placeholder_reason": "name only; no waiver yet",
  "account_id": "uuid optional existing account",
  "account_name": "optional new account primary_contact_name",
  "plan_id": "uuid optional",
  "start_date": "YYYY-MM-DD optional; requires plan_id"
}
```

Send `account_id` **or** `account_name`, not both (`400 account_id_xor_account_name`). If neither is sent, a new active account is created named after the person.

**Response `201`:**

```json
{
  "ok": true,
  "participant": {
    "id": "uuid",
    "first_name": "Casey",
    "last_name": "Placeholder",
    "is_placeholder": true,
    "placeholder_reason": "name only; no waiver yet",
    "dob_is_placeholder": true
  },
  "account_id": "uuid",
  "subscription": {
    "id": "uuid",
    "plan_id": "uuid",
    "status": "active",
    "start_date": "2026-11-01"
  }
}
```

`subscription` is `null` when `plan_id` is omitted.

**Errors:** `400` — `invalid_first_name`, `invalid_last_name`, `placeholder_reason_required`, `date_of_birth_required`, `invalid_date_of_birth`, `dob_is_placeholder_required`, `dob_placeholder_reason_required`, `invalid_dob_is_placeholder`, `invalid_email`, `invalid_phone`, `invalid_account_id`, `invalid_account_name`, `account_id_xor_account_name`, `invalid_plan_id`, `plan_id_required`, `invalid_start_date`; `404` `account_not_found`; `409` `duplicate_name`, `overlapping_active_subscription`; `401` `unauthorized`; `403` `forbidden`; `500` `supabase_not_configured` / `internal_error`.

Placeholders **can** book and check in on scheduling-v2 before a new waiver is signed.

---

### `POST /api/admin/participants/merge`

Calls RPC `merge_participants`: repoints FKs from duplicate → canonical; sets `participants.merged_into_participant_id` and `merged_at` on the duplicate. Does **not** delete rows. If merging produces duplicate **active** `affiliate_referrals` rows for the same (referrer, referred), extras are ended (`status = ended`, `ended_at` set) so the partial unique index stays valid.

**Body (JSON):**

```json
{
  "canonical_participant_id": "uuid",
  "duplicate_participant_id": "uuid"
}
```

**Response:** `{ "ok": true }`

---

### `GET /api/admin/participants/search`

Participant-first lookup for finance and admin operator flows. Searches existing participants by name, email, or phone, then returns linked accounts and a preferred `account_id` when available.

**Query:**

- `q` — required string, minimum 2 characters, maximum 80 after trim. Matched **literally** against `full_name`, `email`, `cell_phone`, and `home_phone` (`ILIKE`). PostgREST reserved characters (commas, parentheses, dots, quotes) are quoted; LIKE wildcards `%` and `_` are escaped so they do not match any character.
- `limit` — optional, default `8`, min `1`, max `25` (clamped). Invalid `limit` → `400` `invalid_pagination`.

**Response:**

```json
{
  "ok": true,
  "rows": [
    {
      "participant_id": "uuid",
      "full_name": "Jane Doe",
      "email": "jane@example.com",
      "cell_phone": "555-111-2222",
      "home_phone": null,
      "account_count": 1,
      "preferred_account_id": "uuid",
      "accounts": [
        {
          "account_id": "uuid",
          "role": "payer",
          "account_status": "active",
          "account_primary_contact_name": "Jane Doe"
        }
      ]
    }
  ]
}
```

**Errors:** `400` — `query_min_length_2`, `query_too_long`, `invalid_pagination`

---

## Database reporting (authenticated admins)

- **`view_charge_net`:** `gross_cents`, `credit_applied_cents` (affiliate), `write_off_cents`, `net_due_cents`
- **`view_member_payment_board` / `view_member_payment_reminders`:** use `net_due_cents` automatically via `view_charge_net`
- **`participant_entitlement_status`:** for limited plans, `remaining` = `max(0, limit - usage - credits_available)` so it matches `has_availability` (migration `0007`)

### `GET /api/admin/reporting/views/:slug`

Read-only preview of a **whitelisted** reporting view. Uses the API’s **service role** client (bypasses RLS). Intended for trusted operators.

**Query:**

- `limit` — optional, default `200`, max `500`
- `offset` — optional, default `0`, max `100000`
- `sort` — optional, view-specific sortable column
- `order` — optional `asc|desc` (default `desc` when sort is used)
- `start` / `end` — optional `YYYY-MM-DD` date range for views that expose a date column
- `revenue-waterfall-monthly` view-specific filters:
  - `min_net_cash_cents` — optional non-negative integer
  - `min_collected_cents` — optional non-negative integer
  - `max_refunded_cents` — optional non-negative integer

**Slugs → Postgres objects:**

| Slug | View / relation |
|------|------------------|
| `primary-kpis` | `view_analytics_primary_kpis_monthly` |
| `payment-board` | `view_member_payment_board` |
| `payment-reminders` | `view_member_payment_reminders` |
| `orphan-waivers` | `view_orphan_waivers` |
| `orphan-waiver-summary` | `view_orphan_waiver_summary` |
| `charge-net` | `view_charge_net` |
| `waiver-documents` | `view_waiver_documents` |
| `participant-entitlements` | `participant_entitlement_status` |
| `today-sessions` | `view_ops_today_sessions` |
| `upcoming-access-issues` | `view_ops_upcoming_access_issues` |
| `waiver-compliance-gaps` | `view_ops_waiver_compliance_gaps` |
| `ar-aging` | `view_ops_ar_aging` |
| `payment-risk` | `view_ops_unallocated_or_partial_payment_risk` |
| `revenue-waterfall-monthly` | `view_analytics_revenue_waterfall_monthly` |
| `subscription-movement` | `view_analytics_subscription_movement` |
| `attendance-utilization-weekly` | `view_analytics_attendance_utilization_weekly` |
| `entitlement-burn` | `view_analytics_entitlement_burn` |
| `affiliate-performance` | `view_analytics_affiliate_program_performance` |
| `data-hygiene` | `view_analytics_data_hygiene` |

**Response:** `{ "ok": true, "slug", "view", "limit", "offset", "sort", "order", "start", "end", "filters", "rowCount", "rows": [ ... ] }`

**Errors:** `400` with `unknown_view` and `allowed: [...]` if slug is not whitelisted; `400` if PostgREST/DB rejects the select.

---

### `GET /api/admin/reporting/summary/primary-kpis`

Primary KPI summary for a month window used by dashboard cards.

**Query:**
- `month` — optional `YYYY-MM`; defaults to current UTC month

**KPI definitions:**
- `expected_revenue_open_due_cents` — open due for charges due in selected month
- `actual_revenue_net_cash_cents` — net cash (`collected - refunded`) in selected month
- `total_visitors_present_checkins` — count of `attendance_records.status = 'present'` in selected month
- `current_monthly_members_active_count` — active monthly subscriptions as of `current_date`

**Response:**

```json
{
  "ok": true,
  "kpis": {
    "month_start": "2026-03-01",
    "month_end": "2026-03-31",
    "expected_revenue_open_due_cents": 0,
    "actual_revenue_net_cash_cents": 0,
    "total_visitors_present_checkins": 0,
    "current_monthly_members_active_count": 0
  }
}
```

---

### `GET /api/admin/finance/monthly-summary`

Monthly finance summary contract for dashboard export and bookkeeping sustainability checks.

**Query:**
- `month` — optional `YYYY-MM`; defaults to current UTC month

**Response:**

```json
{
  "ok": true,
  "summary": {
    "month": "2026-04",
    "month_start": "2026-04-01",
    "month_end": "2026-04-30",
    "revenue_cents": 185000,
    "expenses_cents": 120000,
    "operating_delta_cents": 65000,
    "deficit_to_cover_cents": 0,
    "owner_subsidy_cents": 0
  }
}
```

**Field definitions:**
- `revenue_cents` — net member cash for month (from `view_analytics_revenue_waterfall_monthly.net_cash_collected_cents`)
- `expenses_cents` — sum of `operating_expenses.amount_cents` for `expense_date` in month
- `operating_delta_cents` — `revenue_cents - expenses_cents`
- `deficit_to_cover_cents` — `max(0, expenses_cents - revenue_cents)`
- `owner_subsidy_cents` — currently `0` placeholder until subsidy-specific storage is introduced

---

## Waiver PDF routes

### `GET /api/waivers/:id/pdf`

On-demand HTML → PDF render. Requires `x-admin-key` (shared or personal staff key). Does not persist a new PDF; streams a buffer.

**Response:** `200` `application/pdf` with `Content-Disposition: inline; filename="waiver-<id>.pdf"`, plus headers `X-Waiver-Locale` and `X-Waiver-Version`.

**Errors:** `400` `waiver_id_required`; `404` `waiver_not_found`; `500` `supabase_not_configured` / render failure.

The current dashboard opens the **stored** signed PDF from `GET /api/admin/waivers/:id` rather than this renderer. See [waiver-pdf-generation.md](./waiver-pdf-generation.md).

---

## Local operator UIs (sibling repos)

Dashboard and receipts live in the **`admin`** repo; marketing lives in **`marketing/TU-web`**.

- **Dashboard** (`admin/apps/dashboard`): Analysis views (KPIs, payment board, entitlements) and admin actions (merge, write-off, refund, upgrade, waiver URL lookup). Run `npm run dev:dashboard` from the `admin` repo.
- **Receipts** (`admin/apps/receipts`): Cash log, invoices, formal billing. Run `npm run dev:receipts` from the `admin` repo.
- **Marketing** (`marketing/TU-web`): Public site; dev server proxies `/api/*` to `http://localhost:3001` so `POST /api/lead` works when the API is running locally.

For all operator apps:

- Start the API first: `npm run dev:api` (this repo).
- Set `VITE_API_BASE_URL` if the API is not on `http://localhost:3001`.
- Paste **x-admin-key** (shared owner key or personal staff key) only in trusted sessions; do not commit keys.


## Payer reporting and covered entitlements (schema applied; UI rollout pending)

Migration `20261001080133_obligation_reporting_entitlements.sql` adds two read-only
slugs to `GET /api/admin/reporting/views/:slug`:

| Slug | Relation | Row meaning |
| --- | --- | --- |
| `payer-charge-board` | `view_payer_charge_board` | Exactly one row per charge, including legacy/manual and obligation charges |
| `payer-payment-reminders` | `view_payer_payment_reminders` | Outstanding issued charges due on/before New York today + 3 days |

Existing `payment-board` / `payment-reminders` slugs retain their participant row
contracts. Do not combine their monetary totals with the payer report. New slugs
use `due_at` for `start`/`end`, support standard pagination, and sort by `due_at`,
`payer_name`, `outstanding_cents`, or `charge_id`; board additionally supports
`billing_obligation_id`, reminders support `days_late` / `reminder_bucket`.

Fields: `charge_id`, `account_id`, `payer_name`, `billing_obligation_id`,
`obligation_label`, `obligation_status`, `agreed_amount_cents`, `anchor_date`,
`billing_starts_on`, `ends_before`, `subscription_id`, `charge_kind`, `currency`,
`charge_status`, `coverage_start`, `coverage_end`, `due_at`, `gross_cents`,
`credit_applied_cents`, `write_off_cents`, `net_due_cents`, `allocated_cents`,
`outstanding_cents`, and nested `covered_participants: [{participant_id,name}]`.
Obligation fields are null for legacy/manual debt. Covered participants are
informational; the report never multiplies debt by the participant count.

Net due comes from `view_charge_net` (including discounts); outstanding is
`max(0, net_due - allocations)`, or zero for voids. Refunds affect the remaining
allocations. Paused/ended obligations and inactive accounts retain their unpaid
charges. Reminders exclude fully settled/void charges, use `overdue` before New
York today and `due_soon` through today + 3, and add `days_late`.
They do not forecast charges that have not been issued. Read access remains
staff-authenticated through the API; new views and RPC have no anon/authenticated
database grants and views use invoker security.

Both Discord reminder handlers now consume `view_payer_payment_reminders`, show
payer, agreement or charge label and charge ID, and format outstanding cents as dollars.
Monthly / subscription charges without an obligation label use the plan name or
"Monthly charge"; one-off charges keep "One-off charge" (or an explicit description).
The daily digest header date is America/New_York.
Response envelopes are unchanged; counts now mean unpaid charges, not members.
No notification was sent or schedule enabled in this change. Deploy this migration
before the API: missing views fail closed without posting a partial reminder.

### `POST /api/admin/billing/obligations/:id/entitlements`

Owner/finance only. Explicit **no-charge** monthly enrollment or plan change for
an obligation-linked participant. Body:

```json
{
  "id": "stable client-generated subscription UUID",
  "participant_id": "uuid",
  "plan_definition_id": "uuid",
  "replaces_subscription_id": "optional existing subscription UUID"
}
```

Calls atomic `enroll_obligation_entitlement(uuid,uuid,uuid,uuid,uuid)`. Requires an
active, unexpired obligation on an active account, explicit participant coverage
and membership of that payer account, and an active monthly target plan.
Effective date is New York today. A replacement predecessor must be active for
the same participant and payer, started before today, and not already ended.
It retains its original plan/history and ends yesterday; new access begins today.
Any other active subscription with an open/current/future end rejects the operation,
including a future-start subscription. Failure rolls back predecessor changes.
No charge, proration, obligation activation, or term update occurs.

Success: `{ok:true, subscription_id, account_id, billing_obligation_id,
participant_id, plan_definition_id, starts_at, replaced_subscription_id,
initial_charge_id:null}`. New subscription `automatic_billing_starts_at` is null.
Retry the same UUID: `409 subscription_id_already_exists`; reconcile by subscription
ID instead of generating a new UUID. Legacy enrollment/paid-upgrade contracts remain
unchanged and intentionally requested one-off charges remain supported.

Validation errors are `400 invalid_<field>` / `unsupported_entitlement_field`.
Database errors include `participant_not_found`, `active_obligation_required`,
`active_payer_account_required`, `participant_not_covered_by_obligation`,
`participant_not_in_payer_account`, `active_monthly_plan_required`,
`invalid_entitlement_predecessor`, and `overlapping_active_subscription`.
Scheduled/backdated changes and replacing an enrollment created today are not
supported by this deliberately narrow path. Enrollment does not automatically
end when the billing obligation ends; access and billing lifecycle are separate.

Replacement activation additionally rejects
`replacement_precedes_previous_billing_start`: a descendant cannot cut over before
its predecessor begins, even when both anchor days align. The shared generator/
lifecycle advisory lock and existing unique index remain in place.
