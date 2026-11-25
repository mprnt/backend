# Known issues and loose ends

Everything here was **found by reading and running `main` on 2026-11-25** while preparing it for a new developer. Each item
says where it lives and how to confirm it. None is a launch blocker on its own; several are good first pull requests
(marked 🟢). When you fix one, delete its entry in the same PR.

## Bugs

| # | Issue | Evidence | Suggested fix |
|---|---|---|---|
| 1 🟢 | **A customer upload over 10 MB returns `500 Internal server error`** instead of `413`. The customer route uses raw multer; its `MulterError` is not an `AppError`, so it falls through to the generic handler. | `src/routes/documents.ts` uses `uploadSingle` from `middleware/upload.ts`. The safe wrapper `uploadDocument.ts` exists but is only used by admin onboarding, and its message is hard-coded "5 MB" (correct for onboarding documents, wrong for customers). | Make the wrapper take the limit/message, or map `MulterError` in `errorHandler.ts`. Add a route test. |
| 2 | **Sessions never reach `complete`.** The value is checked in ~8 places but written nowhere; every session ends `expired`, including successful ones. | `git grep "'complete'" src` — no `UPDATE … 'complete'` | Set it when the job completes, or drop the state. Check reports that count "expired" sessions first. |
| 3 | **`jobs:cancel` permission is granted to managers/owners but no route checks it** — there is no way to cancel a job from the dashboard. | `src/types/admin.ts`; no `JOBS_CANCEL` in `routes/admin.ts` | Build the endpoint or remove the permission. |
| 4 | `sessionOperationRateLimiter` is dead code (never attached). | `git grep sessionOperationRateLimiter` | Attach it to session-scoped routes or delete it. |
| 5 | `scripts/` is not covered by `npm run typecheck` (it checks `src/` only), so scripts can rot unnoticed. Found and fixed while writing these docs: `generate-qr-codes.ts` failed under `ts-node` with `TS7016` (missing `qrcode` types — now fixed with a `/// <reference>`), and `billing-scenarios.ts` had a possibly-undefined access (fixed; the script also needs `--transpile-only`, like `onboarding-scenarios.ts`). | `npx tsc --noEmit -p tsconfig.eslint.json` now passes | Add that command to CI once it exists (#14). |
| 16 | `scripts/seed/seed-test-partners.ts` cannot re-run on a database that holds payments: its cleanup does `DELETE FROM payment_orders …` but `payment_transactions` references them with no cascade (deliberately, migration 013). It also needs a clean slate for the default dev kiosks. | run on a fresh DB, or `docker compose down -v` first | Make the seed prune `payment_transactions` / `payment_refunds` first, or refuse early with a clear message. |

## Configuration and environment

| # | Issue | Detail |
|---|---|---|
| 6 | Several env vars are parsed but ignored | `MAX_FILE_SIZE_MB`, `ALLOWED_FILE_TYPES`, `UPLOAD_PATH`, `STORAGE_TYPE`, `PAYMENT_GATEWAY`, `WS_PORT`, `JWT_ACCESS_TOKEN_EXPIRY`, `JWT_REFRESH_TOKEN_EXPIRY` — see [environment-variables.md](./environment-variables.md#parsed-but-currently-ignored). Either wire them up or delete them from `environment.ts`. |
| 7 | Production `JWT_SECRET` guard rejects only the exact string `change_this_secret` | see [security.md](./security.md#known-gaps-read-before-trusting-this-page). Add a minimum length. |
| 8 | `.railwayignore` contains `migrations/ (use deployed DB)` — not a valid pattern, so it matches nothing. Separately, the `Dockerfile` copies only `src/` and `.dockerignore` excludes `scripts`, so neither migrations nor operational scripts exist inside the deployed image | Run them from a developer machine pointed at the target database ([deployment.md](../guides/deployment.md)); remove or fix the bogus `.railwayignore` line. |
| 9 | `docker-compose.yml` uses fixed `container_name`s (`mprnt-postgres`, `mprnt-minio`, …) | A second checkout (or git worktree) of this repo cannot start its own stack while the first exists. Use `docker compose -p <name>` plus removing `container_name`, or stop the other stack. |

## Database

| # | Issue | Detail |
|---|---|---|
| 10 | Two migration systems side by side | Numbered SQL (live) and legacy `node-pg-migrate` TypeScript files. `npm run migrate:up` fails on a normally-built database. See [database.md](./database.md#read-this-first-two-migration-systems). **Confirm with the maintainer which one production's `pgmigrations` table, if any, recorded** before ever moving or deleting the legacy files. |
| 11 | Unused tables: `analytics_events`, legacy `payments` | Created by the baseline, never read or written by the code. |
| 12 | Migration `009` is not repeatable (unguarded `CREATE TRIGGER`) | Re-running `--all` on an existing database fails at 009. |

## Quality gates

| # | Issue | Detail |
|---|---|---|
| 13 🟢 | **`npm run lint` reports 143 errors** (plus 77 warnings) on `main`: ~104 in `src/` (mostly `@typescript-eslint/no-unsafe-assignment` / `no-unsafe-member-access` from untyped `pg` results), 18 in `scripts/`, 11 in `migrations/`, 10 in `tests/`. | The pre-commit hook runs `eslint --fix` on **staged files only**, so a commit that touches an affected file is blocked until that file is clean. Fix a file at a time (add row types to `db.query<Row>(…)`), or decide as a team to downgrade the `no-unsafe-*` rules to warnings for `src/` the way `tests/` already does. `npm run typecheck` and all 366 tests pass. |
| 14 🟢 | **No CI.** There is no `.github/` on `main`, so nothing runs typecheck, lint, tests or `npm audit` on a pull request. | A workflow running `npm ci && npm run typecheck && npm test` needs no database (tests use a fake). |
| 15 | No integration tests against a real Postgres (the `scripts/qa/*` scenario runners and `scripts/db/*-guards.sql` exist and pass — billing 55/55, onboarding 35/35, guards 33+4 on 2026-11-25 — but are run by hand) | All route/service tests use the scripted fake in `tests/helpers/fakeDb.ts`. Money and migration behaviour is covered by `scripts/db/*-guards.sql` and `scripts/qa/*` run by hand against a local database. |

## Product gaps (not bugs)

- Leads are stored but **nobody is notified** (no email/Slack on a new lead).
- No payouts: revenue split is *recorded*; settling with partners happens outside the system.
- No automatic refund when a job fails permanently, and no partial refunds.
- No MFA for super admins; no impersonation ("view as shop"); no retention policy for session/job rows.
- Business models 2B and 3 are recorded but have no automation and cannot be onboarded yet.
- The admin dashboard cannot cancel a job (see #3).

## Documentation debt

- The customer app, admin dashboard, marketing site and Pi client live in other repositories; their repo URLs, hosting and owners are not
  recorded here. Fill in [../onboarding/ACCESS_CHECKLIST.md](../onboarding/ACCESS_CHECKLIST.md).
- Branches not yet merged to `main` (check `git branch -r --no-merged origin/main`) may add features and docs this repository's `main` does not describe.
