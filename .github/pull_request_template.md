## Stack

Fill this in for every PR in a stacked release. Leave **Depends on** blank for the first PR (it targets `develop`).

- **Stack position:** _of_ (example: `2 of 5`)
- **Base branch:** (`develop` for PR 1; otherwise the previous PR's branch)
- **Depends on:** PR # (omit for the first PR in the stack)
- **Release name:** (example: `Release 1 (Clean base)`)
- **DB migration:** Yes / No
  - [ ] If **Yes**: owner OK is required before applying this migration to production (`supabase db push` / Dashboard). Do not apply from this PR.

## Summary

Describe the change in 1–2 sentences.

## Motivation

Why is this change needed? Link issues or task briefs.

## Scope

- Modules/files touched:
- Public contracts changed? (schema/SDK/API): yes/no

## Changes

- Key implementation notes and tradeoffs
- Migrations? If yes, include file and rollback plan

## UI

- N/A for API-only changes. If a sibling front-end must change, link that PR.

## Performance

- Impact on API latency, query cost, or migration safety

## i18n / Accessibility

- N/A unless this change affects waiver PDF copy or a sibling UI contract.

## Security & Privacy

- Any PII handling, new storage, or permission changes?

## Testing

What ran, and what CI will run for this PR.

- Unit/integration/e2e updates
- PDF hash snapshots (if applicable)
- Local-only scripts (if any) and whether they ran here

## Docs

- Updated `docs/` (and `work-queue/` if the task is queued) accordingly

## Checklist

- [ ] Small, reviewable commits
- [ ] Tests pass (`npm --workspace services/api run test`, waiver guard if schema-touched)
- [ ] No secrets committed
- [ ] Acceptance criteria met
- [ ] Stacked: this PR's base is the previous feature branch (or `develop` for PR 1)
