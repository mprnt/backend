# Environment variables

All variables are read **once**, in `src/config/environment.ts`. The template is [`.env.example`](../../.env.example):
`cp .env.example .env` and the API runs against the local Docker stack with no edits.

## Production refuses to start without…

When `NODE_ENV=production`, `environment.ts` throws at boot unless **all** of these hold (the error names what is missing):

| Requirement | Why |
|---|---|
| `JWT_SECRET` set to something other than the literal `change_this_secret` | signs admin tokens |
| `PRINTER_PROVISIONING_TOKEN` non-empty | guards printer enrollment |
| `RAZORPAY_KEY_ID` starts with `rzp_live_` — **or** `rzp_test_` together with `ALLOW_TEST_PAYMENTS=true` | a missing/placeholder key would silently select mock payments |
| `RAZORPAY_KEY_SECRET` non-empty | |
| `RAZORPAY_WEBHOOK_SECRET` non-empty | without it the webhook answers `503`, and a customer who closes the tab after paying is charged but never queued |

> The `JWT_SECRET` check rejects only that one literal. A short or guessable secret passes. Generate a real one
> (`openssl rand -base64 48`) — see [known-issues.md](./known-issues.md).

## Reference

### Application & database

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` | `development` | `production` enables the boot checks above and disables `/setup/*` and the mock-payment endpoints |
| `PORT` | `3000` | HTTP **and** WebSocket |
| `API_VERSION` | `v1` | the `/api/<version>` prefix |
| `DATABASE_URL` | — | wins when set. Local: `postgresql://mprnt_user:mprnt_password@localhost:5432/mprnt` |
| `DB_HOST` `DB_PORT` `DB_NAME` `DB_USER` `DB_PASSWORD` | localhost / 5432 / mprnt / mprnt_user / — | fallback when `DATABASE_URL` is empty |
| `DB_POOL_MIN` `DB_POOL_MAX` | 2 / 20 | |

### Auth & security

| Variable | Default | Notes |
|---|---|---|
| `JWT_SECRET` | `change_this_secret` | admin access-token signing key |
| `BCRYPT_ROUNDS` | 12 | passwords (admin, temporary, onboarding owner) |
| `ADMIN_ACCESS_TOKEN_TTL` / `…_SECONDS` | `15m` / 900 | keep the two in agreement |
| `ADMIN_REFRESH_TOKEN_TTL_SECONDS` | 604800 (7 d) | refresh tokens are revocable and rotate on use |
| `ADMIN_LOGIN_RATE_LIMIT_MAX` | 10 | per 15 min, keyed on IP + email |
| `ADMIN_PROXY_SECRET` | empty | shared with the admin dashboard (`MPRNT_PROXY_SECRET`). Empty ⇒ the dashboard's own IP is recorded for every admin |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX_REQUESTS` | 60000 / 100 | global per-IP limiter |
| `CORS_ORIGIN` | `http://localhost:3000` | comma-separated list of browser origins: QR app, admin dashboard, marketing site |
| `CORS_CREDENTIALS` | `false` | set `true` if a frontend sends cookies directly to the API |

### Sessions

| Variable | Default | Notes |
|---|---|---|
| `SESSION_TIMEOUT_MINUTES` | 15 | scan → pay window |
| `SESSION_PAYMENT_GRACE_MINUTES` | 15 | added once a payment order exists, so slow UPI keeps the upload |

### Storage

| Variable | Default | Notes |
|---|---|---|
| `AWS_REGION` | `us-east-1` | |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | — | local MinIO: `minio_admin` / `minio_password` |
| `S3_BUCKET_NAME` | `mprnt-documents` | the compose file creates it for MinIO |
| `S3_ENDPOINT` | empty | set (e.g. `http://localhost:9000`) ⇒ MinIO mode with path-style URLs; empty ⇒ real AWS S3 |

### Payments

| Variable | Default | Notes |
|---|---|---|
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | — | **Not starting with `rzp_` ⇒ mock mode** (no network). `rzp_test_…` ⇒ Razorpay sandbox. `rzp_live_…` ⇒ real money. Both must be non-empty or the first payment throws `Razorpay API credentials not configured`. |
| `RAZORPAY_WEBHOOK_SECRET` | empty | required in production |
| `ALLOW_TEST_PAYMENTS` | `false` | lets production run on an `rzp_test_` key; remove at launch (a boot warning is printed while it is on) |

### Printers

| Variable | Default | Notes |
|---|---|---|
| `PRINTER_PROVISIONING_TOKEN` | empty | the shared secret a Pi uses **once** to enroll |
| `PRINTER_JOB_LEASE_SECONDS` | 900 | how long a printer may hold a claimed job |
| `PRINTER_DOCUMENT_URL_TTL_SECONDS` | 900 | lifetime of the pre-signed download URL |
| `PRINTER_HEARTBEAT_TIMEOUT_SECONDS` | 180 | silent this long ⇒ offline |

### Print window and payout encryption

| Variable | Default | Notes |
|---|---|---|
| `PRINT_WINDOW_MINUTES` | 15 | A paid job must be **printed within this many minutes of payment**; the deadline is fixed on the job at capture. After it, the job fails for good and is flagged for a one-click refund. |
| `PRINTER_HEARTBEAT_REQUIRED` | `true` | When `true`, `POST /sessions` returns `503 PRINTER_OFFLINE` for a kiosk with no recently-heartbeating printer, so nobody pays for a kiosk that cannot print. `false` is **for testing only** — production must leave it on. |
| `PAYOUT_ENCRYPTION_KEY` | empty | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts shops' bank account numbers at rest. AES-256-GCM. Unset ⇒ saving a bank account number fails with `503 PAYOUT_KEY_MISSING`. Back it up: losing it makes stored numbers unreadable. |

### Dashboard thresholds

| Variable | Default | Meaning |
|---|---|---|
| `INACTIVE_SHOP_DAYS` | 3 | a shop with no paid job for this long is flagged inactive |
| `REFUND_CANDIDATE_MINUTES` | 60 | a paid job unprinted this long is a refund candidate ("needs attention") |
| `PRINTER_OFFLINE_WARN_MINUTES` | 15 | a silent printer is highlighted in the fleet view |

### WebSocket & logging

| Variable | Default | Notes |
|---|---|---|
| `WS_PATH` | `/api/v1/ws` | the WebSocket shares the HTTP port |
| `LOG_LEVEL` | `info` | Winston level |
| `LOG_FILE_PATH` | `logs/app.log` | file transport |
| `PRETTY_LOGS` | `false` | `true` ⇒ human-readable console output (the example sets it for dev) |

### Scripts only

| Variable | Used by |
|---|---|
| `QR_BASE_URL` | `scripts/qr/generate-qr-codes.ts` (or pass `--base`) |
| `SMOKE_SUPER_PW`, `SMOKE_SHOP_PW` | `scripts/qa/billing-smoke.py` |

## Parsed but currently ignored

These are read by `environment.ts` but **nothing uses them**. They were removed from `.env.example` so nobody tunes a
setting that does nothing. Setting them has no effect today.

| Variable | What actually happens |
|---|---|
| `MAX_FILE_SIZE_MB`, `ALLOWED_FILE_TYPES` | Upload limits are hard-coded in `src/middleware/upload.ts`: **10 MB**, PDF / PNG / JPEG |
| `UPLOAD_PATH` | uploads use memory storage, then go to S3/MinIO |
| `STORAGE_TYPE`, `PAYMENT_GATEWAY` | only S3-style storage and Razorpay exist |
| `WS_PORT` | the WebSocket attaches to the HTTP server on `PORT` |
| `JWT_ACCESS_TOKEN_EXPIRY`, `JWT_REFRESH_TOKEN_EXPIRY` | superseded by the `ADMIN_*` TTL variables |

The old `.env.example` also listed `SENTRY_DSN`, `NEW_RELIC_*`, `DOCUMENT_RETENTION_DAYS`, `ENABLE_*` flags,
`PI_*` intervals, `ANALYTICS_*`, `HEALTH_CHECK_*`, `THUMBNAIL_QUALITY`, `GENERATE_THUMBNAILS`, `SESSION_RATE_LIMIT_*`,
`ADMIN_EMAIL`, `ADMIN_DEFAULT_PASSWORD`, `LOG_MAX_*` and `DEBUG` — **none were ever read by the code**, so they were
deleted. (Session rate limits are hard-coded in `src/middleware/rateLimiter.ts`.)

## Production deployment checklist

Set in the hosting dashboard (Railway), never committed: `NODE_ENV=production`, `DATABASE_URL`, `JWT_SECRET`,
`PRINTER_PROVISIONING_TOKEN`, `ADMIN_PROXY_SECRET` (and the same value as `MPRNT_PROXY_SECRET` in the dashboard),
`CORS_ORIGIN` (exact origins of the QR app, dashboard and marketing site — no trailing slash), `AWS_*` / `S3_BUCKET_NAME`
(leave `S3_ENDPOINT` empty for AWS), `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`.
Details: [deployment.md](../guides/deployment.md).
