# Cloudflare subscription-autocharge scheduler

Daily Worker `tu-billing-cron` POSTs the dedicated API route:

`POST /api/admin/billing/autocharge-subscriptions`

It holds only `CRON_SECRET` (and optional `API_BASE_URL`), never a Supabase
service-role key or `ADMIN_API_KEY`. The API authenticates `x-cron-secret` and
calls `generate_subscription_charges()` (anniversary `billing_day` /
`next_charge_date`, unique `(subscription_id, period_start)`).

**This PR does not deploy the Worker or create a Cloudflare resource.**
`wrangler.jsonc` records the intended cron `0 12 * * *` UTC. Until an owner
deploys the Worker, nothing ticks. After a deploy, the API still creates
**nothing** until `SUBSCRIPTION_AUTOCHARGE_ENABLED` is `true` on the Render API
service. A disabled tick is `{ ok: true, disabled: true, created: 0 }`.

The obligation-era route `POST /api/admin/billing/generate-monthly-charges`
is unchanged and is **not** what this Worker calls.

## Owner enablement (names only; do not paste values)

Do not turn this on from an agent run.

1. Confirm whether production already runs pg_cron job
   `generate_subscription_charges_daily` (installed by migration
   `20261201234420` only when the extension exists). Two schedulers are
   still idempotent; Discord summaries fire only on the HTTP path.
2. On the **Render API** web service, set (or confirm):
   - `CRON_SECRET`
   - `DISCORD_WEBHOOK_URL` (optional; missing webhook is fail-soft)
   - `SUBSCRIPTION_AUTOCHARGE_ENABLED` — leave unset/`false` until you want
     charges. Set to `true` (or `1` / `yes` / `on`) to allow writes.
3. In Cloudflare, create/deploy Worker `tu-billing-cron` from this directory:
   - Secret: `CRON_SECRET` (same value as the API)
   - Var: `API_BASE_URL` = `https://api.templeunderground.com` (already in
     `wrangler.jsonc`)
   - Cron trigger: `0 12 * * *` (already in `wrangler.jsonc`)
4. Optional canary: deploy the Worker **before** setting the flag. Logs should
   show `subscription_autocharge_disabled`. Then set the flag.
5. Optional preflight without the Worker: owner/finance
   `POST /api/admin/billing/generate-subscription-charges` with
   `{ "dry_run": true }`, or the dedicated route with `dry_run: true` after the
   flag is on.

To stop charges without undeploying: set `SUBSCRIPTION_AUTOCHARGE_ENABLED` to
`false` (or unset it) on the API. To stop ticks: remove the Cloudflare cron
or deploy with `"crons": []`.

## Semantics

Reuses `generate_subscription_charges(p_dry_run)`. Limited/monthly
subscriptions due on the America/New_York business date get one charge at the
plan price. Unlimited matching is not this RPC. Running twice the same day
returns `created: 0`. Dry-run does not write and does not post Discord.
Apply posts a first-name-free count + total to `DISCORD_WEBHOOK_URL`.
