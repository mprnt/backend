# Database

PostgreSQL 16, accessed with raw SQL through `pg` (`src/config/database.ts` → `db.query`, `db.transaction`). There is
no ORM. This page is the map; the schema itself is in `migrations/`.

## Read this first: two baselines, one live sequence

`migrations/` contains **two kinds of file**:

| Files | How they run | Role |
|---|---|---|
| `006_…sql` … `NNN_…sql` (numbered, plain SQL) | by hand, one at a time: `npm run migrate:sql -- <file>` | **The live sequence.** Every change since the first week is here. Add new ones here. |
| `1726999999001_…ts` … `…011_…ts` (TypeScript, `node-pg-migrate`: `npm run migrate:up`) | by the migrator | One of **two ways to create the original tables** (kiosks, sessions, documents, jobs, payments, analytics, daily_stats, admin_users, audit_logs); they also seed sample data. |

`scripts/db/init-db.sql` is the other way to create the same original tables, and is what `docker-compose.yml` runs on first start.
**A database comes from exactly one baseline** — `init-db.sql` *or* the TypeScript migrations — **and then the numbered SQL files, in order.**
(The real-database integration test in `tests/integration/` describes its schema as "migrations/*.ts, then *.sql in order".)
Do not run `npm run migrate:up` on a database built from `init-db.sql`: it tries to create tables that exist and fails.
Which baseline production used is not recorded in the repo — see [known-issues #10](./known-issues.md).

### Building a new local database (verified path)

```bash
docker compose up -d postgres           # first start runs scripts/db/init-db.sql (the baseline)
npm run migrate:sql -- --all            # applies 006 … 024 in order (refuses non-local DBs without --yes)
```

`scripts/db/init-db.sql` is the baseline for the original tables (kiosks, sessions, documents, jobs, payments, analytics,
daily_stats, admin_users, audit_logs). `006`–`026` then bring it to the current schema. `--all` is for **new** databases only:
most files are repeatable (`IF NOT EXISTS`) but not all (009 creates a trigger unguarded), so never use it to "catch up"
an existing database — apply just the new numbered file.

### Changing the schema (the procedure)

1. Create `migrations/025_<what_it_does>.sql` (next number; three digits; snake_case). Start it with a comment block:
   `-- Migration: …`, `-- Created: YYYY-MM-DD`, and **why** — the existing files are good models.
2. Make it **additive and idempotent** (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS`
   then `ADD CONSTRAINT`). The app is live while it runs, and the previous release of the code must keep working against it.
3. Never edit a migration that has run in production — write a new one. Never drop a column in the same release that stops using it.
4. Test it on a fresh database *and* on one already migrated to the previous number.
5. Update the table below, and the code that reads it.
6. Production: see [deployment.md](../guides/deployment.md#running-a-migration-on-production).

If a migration enforces a money or audit rule, add a check to a guard script in `scripts/db/` (e.g. `billing-db-guards.sql`)
so a future change cannot quietly loosen it.

## Migration history

| # | File | What it adds |
|---|---|---|
| — | `scripts/db/init-db.sql` | Baseline: `kiosks`, `print_sessions`, `documents`, `print_jobs`, `payments`, `analytics_events`, `daily_stats`, `admin_users`, `audit_logs` |
| 006 | `add_payment_tables` | `payment_orders`, `payment_transactions` |
| 007 | `fix_cascade_delete` | FK cascade fixes |
| 008 | `add_print_queue` | `printers`, `print_queue` |
| 009 | `create_kiosks_table` | kiosks table definition + development kiosks (`KIOSK001`, `M001`, `M002`) |
| 010 | `printer_auth_and_queue_hardening` | per-printer API keys, leases, retries |
| 011 | `admin_dashboard` | `organizations`, admin roles, `admin_refresh_tokens`, `admin_permission_overrides`, `price_lists` |
| 012 | `kiosks_name_column` | `kiosks.name` (the column the dashboards select) |
| 013 | `stop_financial_cascade_delete` | session cleanup no longer deletes financial rows |
| 014 | `super_admin_ops` | audit `actor_scope`, indexes |
| 015 | `print_jobs_organization` | `print_jobs.organization_id`, set by trigger on INSERT only (revenue stays with the shop that earned it) |
| 016 | `session_access_token` | `print_sessions.access_token_hash` (the `X-Session-Token` hash) |
| 017 | `leads` | marketing-site contact form |
| 018 | `payment_refunds` | one refund per job, unique-constrained |
| 019 | `organization_business_model` | `organizations.business_model` |
| 020 | `printer_station` | `printers.is_station`, `station_name` |
| 021 | `revenue_split` | `revenue_split_terms` + per-job split amounts |
| 022 | `model1_billing` | `billing_plan_terms`, `partner_contracts`, `billing_charges` (frozen by triggers) |
| 023 | `audit_append_only` | triggers refuse UPDATE / DELETE / TRUNCATE on `audit_logs` |
| 024 | `partner_onboarding` | business identity on `organizations`, `partner_onboarding_drafts`, `partner_documents` |
| 025 | `shop_payout_details` | bank/UPI columns on `organizations` (account number encrypted, last 4 in clear), and who last set contact/payout details (`platform` or `shop`) |
| 026 | `print_deadline_expiry` | `print_jobs.print_deadline_at` (fixed at payment), `print_attempts` (one row per claim), `print_physical_evidence`, and physical-outcome columns on `print_queue` |

## Tables, grouped

| Group | Table | Holds |
|---|---|---|
| **Customer flow** | `print_sessions` | one per QR scan; `session_id` (public, `S…`), `expires_at`, `access_token_hash`, `status` (`draft` → `expired`; a `complete` value exists but is never set — see [known-issues.md](./known-issues.md)) |
| | `documents` | the uploaded file's metadata and `s3_key`; one per session |
| | `print_jobs` | the unit of work and of money: settings, pages, price snapshot, `status`, `payment_status`, `organization_id`, revenue-split amounts |
| **Payments** | `payment_orders` | a Razorpay order per attempt (`order_id`, `amount`, `status`) |
| | `payment_transactions` | the captured payment (`payment_id`, `method`, `status`) |
| | `payment_refunds` | at most one per job |
| | `payments` | **legacy**; never written by current code (kept by migrations) |
| **Hardware** | `kiosks` | QR points (code `kiosk_id`, `name`, `location`, `status`, `capabilities`, `organization_id`) |
| | `printers` | enrolled Pis: key hash, capabilities, `status`, `last_heartbeat`, `revoked_at`, `is_station` |
| | `print_queue` | one row per queued job: status, lease, `retry_count`/`max_retries` (3) |
| | `printer_heartbeats` | heartbeat history incl. paper/ink levels |
| | `print_attempts`, `print_physical_evidence` | every assignment of a job to a printer, and the append-only CUPS evidence for each attempt |
| **Tenancy & admin** | `organizations` | partners (shops): name, slug, `timezone`, `status`, `business_model`, business identity |
| | `admin_users` | staff; `organization_id` is NULL for super admins; lockout and `must_change_password` |
| | `admin_refresh_tokens` | hashed, rotating refresh tokens |
| | `admin_permission_overrides` | per-user grant/deny on top of the role |
| | `audit_logs` | append-only record of who did what |
| **Money (platform)** | `price_lists` | append-only rates by platform / org / kiosk, with `effective_from` |
| | `revenue_split_terms` | append-only partner % (Model 2A) |
| | `billing_plan_terms`, `partner_contracts`, `billing_charges` | Model 1 hardware + subscription (frozen amounts) |
| **Onboarding & leads** | `partner_onboarding_drafts`, `partner_documents`, `leads` | wizard state, GST/agreement files, contact-form leads |
| **Reporting** | `daily_stats` | one row per kiosk per day, rolled up every 15 min |
| | `analytics_events` | created by the baseline, **not used** by current code |

## Rules the schema enforces for you

- **Append-only audit.** `audit_logs` refuses UPDATE/DELETE/TRUNCATE (023). The strongest control is running the app as a role with INSERT+SELECT only.
- **Frozen money.** A billing contract's prices and a charge's amount/period are frozen by trigger; a charge moves only `due → paid` or `due → waived`.
- **One refund per job** (UNIQUE) — makes the refund endpoint idempotent at the database level.
- **A job keeps the shop that earned it.** `print_jobs.organization_id` is set at INSERT by trigger and never re-attributed, so moving a kiosk between shops does not move history.
- **Financial rows are never cascaded away** when a session is cleaned up (013).
- **Overdue is derived, never stored.** It is computed from due date + grace + today so it cannot go stale.

## Conventions

- Primary keys are UUIDs (`uuid_generate_v4()`); the customer-visible session code is a separate `session_id` string.
- New tables use `timestamptz`. Older ones are `timestamp without time zone` — **compare and format those in SQL**, never in JS
  (Node reads them in the host timezone and silently shifts them). See [backend-api.md](../platforms/backend-api.md#conventions-worth-knowing-before-you-write-code).
- Money is `NUMERIC`; the API shows rupees (`INR`) with two decimals; Razorpay amounts are paise (`× 100`).
- Calendar dates for billing (`go_live_on`, due dates) are `DATE` and are **India** dates by definition.
- Business-rule constraints live in the database too (CHECKs, partial unique indexes such as live organization slugs).
