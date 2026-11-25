# Deployment

> **What is verified and what is not.** The `Dockerfile`, health checks, start-up rules, environment requirements and migration
> tooling below are read from this repository. Production runs on **Railway** (named in the cutover notes and deploy ignore file); the
> exact Railway project settings (build command, service config, domains) are not in the repo — the maintainer should confirm
> the points marked ⚠️ and record them in [ACCESS_CHECKLIST.md](../onboarding/ACCESS_CHECKLIST.md).

## What gets deployed

A single container/process from the `Dockerfile` (multi-stage, Node 22 Alpine):

1. **build** stage: `npm ci`, `tsc` → `dist/`
2. **runtime** stage: production dependencies only, `dist/` copied in, non-root user, `dumb-init` for signal handling,
   `HEALTHCHECK` hitting `GET /health`, `CMD node dist/index.js`, port 3000.

Only `src/` is built into the image — **`migrations/`, `scripts/` and `docs/` are not in it** (see [known-issues #8](../reference/known-issues.md)).
That is why migrations and operational scripts run from a developer machine, below.

`package.json` also has a `build` script (`npm install && tsc && npm prune --production`) for platforms that build from source (Nixpacks-style) ⚠️ confirm which path Railway uses.

## Required configuration

The API **refuses to boot in production** without the settings in
[environment-variables.md](../reference/environment-variables.md#production-refuses-to-start-without): `JWT_SECRET`,
`PRINTER_PROVISIONING_TOKEN`, a live Razorpay key (or `rzp_test_` + `ALLOW_TEST_PAYMENTS=true`), `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`.
Also set: `NODE_ENV=production`, `DATABASE_URL`, `CORS_ORIGIN` (exact origins of QR app, dashboard, marketing site),
`AWS_*` + `S3_BUCKET_NAME` (leave `S3_ENDPOINT` empty for AWS), `ADMIN_PROXY_SECRET` (and the same value as `MPRNT_PROXY_SECRET` in the dashboard).

External wiring to keep in step with the deployment:

| Where | Setting |
|---|---|
| Razorpay dashboard | webhook URL `https://<api>/api/v1/payment/webhook`, secret = `RAZORPAY_WEBHOOK_SECRET`, event `payment.captured` |
| Customer QR app | its API base URL → this deployment |
| Admin dashboard | API base URL, `MPRNT_PROXY_SECRET` |
| Marketing site | `POST /api/v1/public/leads` base URL; its origin in `CORS_ORIGIN` |
| Each Raspberry Pi | base URL, and an API key enrolled against **this** deployment |

## Health and monitoring

- `GET /health` — process is up (what the container healthcheck uses).
- `GET /health/ready` — **use this for uptime monitoring**: it also checks the database answers within 2 s and returns `503` otherwise. `/health` stays green while every real request is failing on a dead database.
- Logs: Winston JSON to stdout (and `logs/app.log`). Search by `orderId`, `jobId`, `sessionId`.

## Releasing

1. Branch → PR → review → merge to `main` (never push straight to `main`).
2. `npm test && npm run typecheck` green.
3. If the PR contains a migration: **run it first** (below), because the old code must keep working against the new schema.
4. Deploy. The platform replaces the container; on `SIGTERM` the API stops accepting work, finishes in-flight requests and document jobs (≤ 10 s hard limit) and closes the pool, so deploys don't cut off customers.
5. Smoke-check `/health/ready`, then watch one real or test job reach `completed`.

## Running a migration on production

Migrations are **additive and idempotent** by convention, so the currently deployed code keeps working while you run them. From your machine:

```bash
# 1. Be certain which database you are pointing at.
export DATABASE_URL='postgresql://…production…'        # from the hosting dashboard; never commit it
# 2. Run ONE numbered file. The script prints the target and refuses a non-local host without --yes.
npm run migrate:sql -- 025_something.sql                 # first run prints the target and stops
npm run migrate:sql -- 025_something.sql --yes           # run again with --yes once the target is what you expected
```

> **Why `--yes`?** An earlier migration was run with the default `.env` and silently went to a developer's *local* database; it printed
> "✓ Migration completed", production was untouched, and the deploy that depended on it broke. The script now states exactly which
> database it will change and demands confirmation for anything remote. **Read that line every time.**

Never use `--all` against production; it exists to build new databases.
After applying, verify with a `SELECT` (e.g. the new column exists) — not just the script's ✓.

## Rolling back

- **Code:** redeploy the previous image/commit. Because migrations are additive, the older code works against the newer schema; new columns simply sit unused.
- **Schema:** do **not** drop columns to roll back. Fix forward with a new numbered migration. The cutover notes make the same point: a forward fix is cheaper than a schema rollback.
- **Bad config:** the boot checks make most misconfiguration fail immediately with a message naming the missing variable — read the first log lines.

## One-off operations

| Task | How |
|---|---|
| First super admin | from your machine with `DATABASE_URL` set to the target: `npm run create-super-admin -- you@example.com "Name"` (prints a one-time password; forces change) |
| Enroll a Pi | dashboard (super admin → Printers) or curl with `X-Provisioning-Token` — [ENROLLMENT_AND_CUTOVER.md](../platforms/raspberry-pi/ENROLLMENT_AND_CUTOVER.md) |
| Rotate a leaked printer key | `POST /admin/printers/:printerId/rotate-key`, update `/etc/mprnt/printer.env` on the Pi |
| Printed QR cards for production | `scripts/qr/generate-qr-codes.ts` in explicit `--code` mode (needs no database) — [qr-codes.md](../platforms/qr-codes.md) |
| Go live on real money | set `RAZORPAY_KEY_ID` to `rzp_live_…`, **remove** `ALLOW_TEST_PAYMENTS`, confirm the webhook is configured for live mode, make one real ₹ payment and refund it |

## Local container build

```bash
docker build -t mprnt-backend .
docker run --rm -p 3000:3000 --env-file .env \
  -e DATABASE_URL=postgresql://mprnt_user:mprnt_password@host.docker.internal:5432/mprnt \
  -e S3_ENDPOINT=http://host.docker.internal:9000 mprnt-backend
```
(`localhost` inside a container is the container itself, so the database and MinIO are reached through `host.docker.internal` on Docker Desktop.)

`docker-compose.yml` runs Postgres, MinIO (+ bucket init) and Adminer; the API service in it is commented out — run the API with `npm run dev`.
`docker-compose.minimal.yml` is Postgres + Adminer only.
