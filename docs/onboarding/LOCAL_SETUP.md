# Local setup

Goal: a working API, database and file storage on your laptop, and one real print job run through it.
Budget about **30 minutes**. Every command below was run from a clean checkout against a fresh database.

## Prerequisites

| Tool | Version | Check |
|---|---|---|
| Node.js | 22 (`.nvmrc`; ≥ 20 works) | `node -v` — use `nvm use` |
| npm | ≥ 10 | `npm -v` |
| Docker Desktop | any recent | `docker compose version` |
| `curl`, `python3` | any | used by the smoke test |

## 1. Install and configure

```bash
git clone <repo-url> mprnt-backend && cd mprnt-backend
nvm use                      # Node 22
npm install                  # also installs the git pre-commit hook (husky)
cp .env.example .env         # the defaults already match docker-compose.yml
```

Open `.env` and set **one** value so printers can enroll (any text works locally):

```bash
PRINTER_PROVISIONING_TOKEN=local-dev-token
```

Optionally set `PAYOUT_ENCRYPTION_KEY` (`openssl rand -base64 32`) if you want to try saving a shop's bank account number; everything else works without it.

Leave the Razorpay values as the placeholders: a key id that does not start with `rzp_` turns on **mock payments**.
Every other variable is explained in [../reference/environment-variables.md](../reference/environment-variables.md).

## 2. Start the database and file storage

```bash
docker compose up -d postgres minio minio-init
```

| Service | Port | Credentials | Notes |
|---|---|---|---|
| PostgreSQL 16 | 5432 | `mprnt_user` / `mprnt_password`, db `mprnt` | first start runs `scripts/db/init-db.sql` (the baseline schema + sample kiosk `M001`) |
| MinIO (S3-compatible) | 9000 (API), 9001 (console) | `minio_admin` / `minio_password` | `minio-init` creates the `mprnt-documents` bucket and exits |
| Adminer (optional DB UI) | 8080 | | `docker compose up -d adminer` |

Wait until `docker compose ps` shows postgres **healthy**.

## 3. Build the schema

```bash
npm run migrate:sql -- --all
```

This applies `migrations/006…024` in order. It refuses to touch a non-local database unless you add `--yes` — leave that flag alone.
It is for a **new** database only; to apply one new migration later, run `npm run migrate:sql -- 025_something.sql`.
Why there are two baselines: [../reference/database.md](../reference/database.md#read-this-first-two-baselines-one-live-sequence).

## 4. Run the API

```bash
npm run dev            # nodemon + ts-node, restarts on change
```

You should see `🚀 Server running on port 3000` and `⏰ Background jobs started`. Check it:

```bash
curl localhost:3000/health          # {"status":"ok",…}
curl localhost:3000/health/ready    # {"status":"ok","checks":{"database":{"status":"ok",…}}}
```

Swagger UI: **http://localhost:3000/api-docs**.

## 5. Run one print job end to end

```bash
scripts/qa/smoke-flow.sh
```

It plays all four roles — customer, payment, Raspberry Pi — against your local API and echoes each request. At the end you
should see `✓ Whole flow works`. Read its output top to bottom once; it is the best tour of the protocol there is. The steps:

1. create a session at QR point `M001` → get a `sessionToken`
2. upload `postman/fixtures/test-image.png`
3. create the job → the server prices it
4. pay (mock): create order → `simulate-success` → `verify` → job becomes `queued`
5. enroll a printer → get its one-time API key
6. heartbeat, then `poll` → the job is claimed with a lease and a pre-signed document URL
7. report `printing`, then `completed`
8. the customer's view shows `completed`

If step 0 or 5 fails, see [troubleshooting.md](../guides/troubleshooting.md).

## 6. Sign in as an admin

Super admins are created from the command line — there is no sign-up:

```bash
npm run create-super-admin -- you@example.com "Your Name"
# prints a one-time password
```

```bash
curl -s -X POST localhost:3000/api/v1/admin/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"<the printed password>"}'
```

The first sign-in has `mustChangePassword: true`; every route except `/admin/auth/*` answers `403 PASSWORD_CHANGE_REQUIRED` until you call
`POST /admin/auth/change-password` (`{currentPassword, newPassword}`) and sign in again. Then try, with `Authorization: Bearer <accessToken>`:
`/admin/reports/summary?period=week`, `/admin/attention`, `/admin/printers`, `/admin/organizations`.
(The admin dashboard app itself is a separate repo — see [ACCESS_CHECKLIST.md](./ACCESS_CHECKLIST.md).)

To fill the database with realistic partners to look at: `npx ts-node scripts/seed/seed-test-partners.ts` (local only). Heads-up: it replaces the default dev QR points
(`M001`, `M002`, `KIOSK001`) with `S1-DESK`, `S2-DESK`, `S3-LIB`, `S3-BACK`, `S4-GND`, `S4-FL1`, so run the smoke test **before** it, or afterwards as
`KIOSK=S1-DESK scripts/qa/smoke-flow.sh`; and it cannot re-run once a database holds payments ([known-issues #16](../reference/known-issues.md)) — if it stops with a foreign-key error, reset with `docker compose down -v`.

## 7. Tests, typecheck, lint

```bash
npm test               # 32 suites, 403 tests, no database needed (a fake stands in for Postgres) — needs the .env from step 1
npm run typecheck
npm run lint           # known to report errors on main — see known-issues #13
```

## Everyday commands

| Task | Command |
|---|---|
| Start / stop services | `docker compose up -d …` / `docker compose down` |
| **Wipe the local database** and start over | `docker compose down -v` then steps 2–3 |
| Open a SQL shell | `docker exec -it mprnt-postgres psql -U mprnt_user -d mprnt` |
| MinIO console | http://localhost:9001 |
| Generate printable QR cards | `npx ts-node scripts/qr/generate-qr-codes.ts --base http://localhost:3001` |
| Watch API logs | the `npm run dev` terminal (set `PRETTY_LOGS=true` in `.env` for readable output) |

## Common first-day snags

| Symptom | Fix |
|---|---|
| `container name "/mprnt-postgres" is already in use` | You have containers from an older checkout. `docker rm -f mprnt-postgres mprnt-minio mprnt-minio-init mprnt-adminer` (they only hold local dev data), then retry. |
| API starts but `/health/ready` says `down` | Postgres isn't up or `.env` points elsewhere. `docker compose ps`; check `DATABASE_URL`. |
| `Razorpay API credentials not configured` on the payment step | `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` are empty in `.env` — restore the placeholders from `.env.example`. |
| Upload returns `500` | MinIO isn't running or `S3_ENDPOINT` is wrong (`http://localhost:9000`). `docker compose ps minio`; the API log shows `Failed to upload file to storage`. |
| `PRINTER_PROVISIONING_TOKEN is empty` from the smoke test | Set it in `.env` and **restart** the API. |
| Browser calls blocked by CORS | Add your frontend's dev origin to `CORS_ORIGIN` in `.env` and restart. |
| Port 3000 / 5432 / 9000 already in use | Stop the other process, or change the port in `.env` / `docker-compose.yml` consistently. |
