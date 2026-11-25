# scripts/

Operational and QA scripts, grouped by purpose. Run from the repository root. Anything marked **local only** refuses to run against
a database that is not on this machine — that guard is deliberate, do not remove it.

| Folder | Script | Run with | Purpose |
|---|---|---|---|
| `db/` | `init-db.sql` | mounted automatically by `docker-compose.yml` | Baseline schema + sample kiosk `M001` for a **new local** database |
| | `run-migration.ts` | `npm run migrate:sql -- <file.sql> [--yes]` · `npm run migrate:sql -- --all` | Apply one numbered migration, or all of them (new databases only). Prints the target; refuses a remote DB without `--yes`. |
| | `billing-db-guards.sql`, `audit-db-guards.sql` | `docker exec -i mprnt-postgres psql -U mprnt_user -d mprnt < scripts/db/<file>.sql` | Prove the database itself refuses forbidden money/audit changes. Every line must say `PASS`; rolled back after. **`billing-db-guards.sql` needs a super admin `qa-super@mprnt.test`** — create it first with `npm run create-super-admin -- qa-super@mprnt.test "QA Super"`, or three checks fail for the wrong reason (expect 33 PASS, audit: 4 PASS). |
| `admin/` | `create-super-admin.ts` | `npm run create-super-admin -- you@example.com "Name"` | Create (or reset the password of) a super admin. Prints a one-time password. **Uses whatever `DATABASE_URL` points at.** |
| `qr/` | `generate-qr-codes.ts` | `npx ts-node scripts/qr/generate-qr-codes.ts --base <customer-app-url> [--out dir]` or with `--code … --name … --partner … --location …` | Printable QR **stands** (SVG + 8×12 in PNG at 300 dpi) — [docs/platforms/qr-codes.md](../docs/platforms/qr-codes.md) |
| | `qr-stand/` (`qr-stand.ts`, `mprnt-logo.ts`) | imported by the generator | The MPRNT stand artwork + QR (a copy of the super-admin onboarding design) |
| | `qrcode.d.ts` | — | type declarations for the `qrcode` package; `ts-node` needs the `/// <reference>` directive in the importing file |
| `seed/` | `seed-test-partners.ts` | `npx ts-node scripts/seed/seed-test-partners.ts` | **Local only.** Four test partners covering every model/hardware mix (6 QR points, 9 printers, 125 paid jobs) to click through the dashboards. It **removes the default dev kiosks** `M001`, `M002`, `KIOSK001` and replaces them with `S1-DESK`, `S2-DESK`, `S3-LIB`, `S3-BACK`, `S4-GND`, `S4-FL1` — so afterwards run the smoke test with `KIOSK=S1-DESK`. Run it on a database **without real payments**: once payments exist it stops with a foreign-key error ([known-issues #16](../docs/reference/known-issues.md)). |
| | `insert-test-kiosks.ts` | `npx ts-node scripts/seed/insert-test-kiosks.ts` | Insert a few test kiosks for manual API testing |
| `qa/` | `smoke-flow.sh` | `scripts/qa/smoke-flow.sh` (after seeding: `KIOSK=S1-DESK scripts/qa/smoke-flow.sh`) | **Local only.** Whole print flow over HTTP: session → pay → printer → completed. Start here. |
| | `billing-scenarios.ts` | `npx ts-node --transpile-only scripts/qa/billing-scenarios.ts` | **Local only.** A simulated year of Model 1 billing against the real schema |
| | `onboarding-scenarios.ts` | `npx ts-node --transpile-only scripts/qa/onboarding-scenarios.ts` | **Local only.** The onboarding wizard end to end (needs local Postgres + MinIO) |
| | `billing-smoke.py` | `SMOKE_SUPER_PW=… SMOKE_SHOP_PW=… python3 scripts/qa/billing-smoke.py` | **Local only.** Permission matrix over HTTP as super admin and shop owner |

| `ops/` | `delete-unpaid-shop-1-sessions.sql`, `erase-shops-2-3.sql`, `trim-shop-1-sessions.sql` | `psql -1 -v ON_ERROR_STOP=1 -f …` | **One-off production cleanups. Destructive; do not run** without the maintainer — see `scripts/ops/README.md`. |

## Rules

- Scripts import from `../../src/…` (two levels up now that they live in subfolders).
- New script? Put it in the folder that matches its purpose, give it a header comment (what, how to run, whether it is local-only), add a row above,
  and make it **read-only or local-only by default**. If it can write, it must print the database it is about to change.
- Scripts are not part of the deployed image (see [docs/guides/deployment.md](../docs/guides/deployment.md)). Production work is done from a developer machine with `DATABASE_URL` set deliberately.

## Removed in the repository tidy-up (2026-11)

`insert-test-kiosks.js` (broken ESM duplicate of the `.ts`), `insert-test-kiosks.sql` (duplicate seed), `setup-kiosks.js` (created tables the migrations own),
`setup-db.sh` (an unfinished stub), `migrate-documents-table.sql` (one-off column renames, already in the schema), and the root-level `generate-qr.js`
(superseded by `qr/generate-qr-codes.ts`). All remain in git history.
