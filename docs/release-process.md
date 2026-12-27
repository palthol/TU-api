# Stacked release process

How features land on `develop` and then on production `main`. Production schema
writes still need an explicit owner OK. Agents never merge and never push to
`main` or `develop`.

## Roles

- **Owner** picks the release features, the stack order, and when to merge.
- **Agent / author** implements one feature per PR, stacked on the previous
  branch, and leaves CI green.

## Flow

1. **Owner picks features** for the release and the merge order. Keep each
   feature small enough to review on its own.
2. **One PR per feature, stacked.** PR 1 branches from `develop` and targets
   `develop`. Each later PR branches from the previous PR's branch and targets
   that branch so GitHub shows only that feature's diff. Fill the **Stack**
   section in `.github/pull_request_template.md` (position, base branch,
   depends-on PR, release name, DB migration yes/no, test notes).
3. **Owner merges in order.** Merge PR 1 into `develop`, then retarget or
   merge each child after its parent is on `develop`. Do not merge a later PR
   first.
4. **Release PR `develop` → `main`.** Production Render deploys `main`. Open
   that PR only after the stacked features are on `develop` and CI is green.
5. **Production migrations only with owner OK.** A "DB migration: Yes" PR is
   not permission to `supabase db push` or apply SQL on the hosted project.
   The owner applies (or explicitly authorizes) production schema changes.
6. **Verify the Render deploy.** After `main` updates, check
   `https://api.templeunderground.com/health` and `/health/deep`, and spot-check
   the admin reads that the release touches.

## Rules

- Never push to `main` or `develop` from an agent run.
- Never apply migrations to production without owner OK.
- Do not invent extra scope beyond the feature assigned to that PR.
- Use fake names only in seeds and tests (`[TU-TEST]`, `@tu-test.invalid`).

See [validation-environment.md](./validation-environment.md) for local seed and
smoke procedure. See [deployment.md](./deployment.md) for the production host.
