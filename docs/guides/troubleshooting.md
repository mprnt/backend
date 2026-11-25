# Troubleshooting

Find the symptom, read the **first** matching row, follow the check. Logs are JSON on stdout; search by `orderId`, `jobId` or `sessionId`.
Dev-time snags (Docker names, ports, `.env`) are in [LOCAL_SETUP.md](../onboarding/LOCAL_SETUP.md#common-first-day-snags).

## The API won't start

| Message / symptom | Cause | Fix |
|---|---|---|
| `Refusing to start in production without: …` | A required production variable is missing (the list names them) | Set them — [environment-variables.md](../reference/environment-variables.md#production-refuses-to-start-without) |
| `/health/ready` → `503`, `database: down` | Postgres unreachable or slower than 2 s | Check `DATABASE_URL`, the database host, connection limits (`DB_POOL_MAX`) |
| Port already in use | another process on `PORT` | stop it or change `PORT` |

## A customer's flow breaks

| Symptom | Cause | Check / fix |
|---|---|---|
| `401 SESSION_TOKEN_REQUIRED` | the app didn't send `X-Session-Token` | it must send the token returned by `POST /sessions` on **every** call |
| `403 SESSION_TOKEN_INVALID` | wrong token, or the id belongs to another session | token and id must come from the same `POST /sessions` response |
| `404 Kiosk not found` / `400 Kiosk is currently …` | the QR code's `kioskId` doesn't exist, or the kiosk isn't `active` | check the code on the card; kiosk status in the dashboard |
| `410 Session has expired` | > 15 min since scanning (and nothing was paid) | start again; this is by design |
| Upload fails with a **generic 500** | usually the file is over 10 MB ([known-issues #1](../reference/known-issues.md)) — or storage is down | look for `Failed to upload file to storage` in the logs → MinIO/S3 reachable? credentials? bucket exists? |
| `400` on upload | wrong type (only PDF/PNG/JPEG) or the session already has a document | delete the first document, or use the right type |
| `409 JOB_SETTINGS_LOCKED` | a payment order already exists for the job | by design; only a failed order releases the lock |
| `Razorpay API credentials not configured` | `RAZORPAY_KEY_ID` or `…_SECRET` empty | restore the `.env.example` placeholders locally; real keys in production |
| Browser console: CORS error | the frontend's origin isn't in `CORS_ORIGIN` | add it (exact scheme+host+port, no trailing slash) and restart |
| `429` | rate limit | session creation is 10/min/IP; leads 5/15 min; global 100/min |

## "The customer paid but nothing printed"  (the most important one)

Walk it in order:

1. **Was it captured?** `GET /payment/order/:orderId/status` (with the session token). Is `isPaid` `true` (order `status: "captured"`)?
   - **No** → money wasn't taken (or the webhook never arrived and the customer never reached `verify`). Check Razorpay's dashboard for the payment; check the webhook is configured and `RAZORPAY_WEBHOOK_SECRET` matches (a `503 WEBHOOK_NOT_CONFIGURED` or `400 INVALID_SIGNATURE` in the logs means it doesn't).
2. **Was the job queued?** Same endpoint: `amountMismatch: true` means money was taken but the amounts differed so the job was deliberately **not queued** (`/payment/verify` answers `409 AMOUNT_MISMATCH`) → refund it. `documentMissing`/`job_refunded` in the logs are the other deliberate non-queue cases.
3. **Is it waiting for a printer?** `SELECT status, retry_count FROM print_queue WHERE job_id = '<job>';` — `queued` for a long time usually means **no online printer at that QR point can serve it**: a colour/duplex job with no capable printer, all printers `offline`, or none enrolled. Check *Printers* in the dashboard and `printers.status`, `last_heartbeat`.
4. **Did it fail?** `failed` after 3 attempts is a refund candidate; the printer's `errorCode` is in the job's error fields.
5. **Is it stuck `printing`?** The lease (15 min) expires and the reaper (30 s sweep) requeues it — wait, or check why the Pi went quiet.
6. Decide: wait, retry by fixing the printer, or **refund** (`POST /admin/print-jobs/:jobId/refund`, owner or super admin). A job already `printing`/`completed` can't be refunded.

## A printer (Raspberry Pi) problem

| Symptom | Cause | Fix |
|---|---|---|
| `401` on every call | wrong or missing key | re-check `/etc/mprnt/printer.env`, or rotate the key and update the Pi |
| `403` | key revoked, or reporting on a job it doesn't hold | `printers.revoked_at`; the job may have been reassigned after a lease expiry |
| Enrollment `409` | already enrolled | rotate instead (dashboard or `POST /admin/printers/:printerId/rotate-key`) |
| Enrollment `401/403` | wrong `X-Provisioning-Token` | must equal the backend's `PRINTER_PROVISIONING_TOKEN` |
| Printer shows **offline** | no heartbeat for 180 s | is the Pi running and online? Heartbeat must run independent of printing |
| Jobs stay `queued`, never claimed | no online printer at that QR point matches the job's colour/duplex | check capabilities stored at enrollment (the server uses *those*, not what the Pi sends at poll) and `status` |
| Job keeps coming back | each failure requeues it up to 3 attempts | read the `errorCode`s the Pi reports |
| Pi gets `429` | polling too fast | poll every 5 s idle; 120 requests/min/printer |

More in [ENROLLMENT_AND_CUTOVER.md](../platforms/raspberry-pi/ENROLLMENT_AND_CUTOVER.md#if-something-goes-wrong).

## Admin dashboard problems

| Symptom | Cause | Fix |
|---|---|---|
| `403 PASSWORD_CHANGE_REQUIRED` | first login with a temporary password | `POST /admin/auth/change-password`, then sign in again |
| `423` on login with the right password | account locked (5 wrong attempts, 15 min) | wait, or a super admin `POST /admin/users/:id/unlock` |
| Refresh suddenly signs the user out everywhere | a spent refresh token was replayed (treated as theft) | sign in again; look for two tabs refreshing with the same token |
| Staff can't see a screen | missing permission | `GET /admin/auth/me` shows theirs; see [roles-and-permissions.md](../reference/roles-and-permissions.md) |
| A shop sees `404` for an id that exists | it belongs to another shop (tenant isolation) | expected |
| Today's numbers look off by hours | reports bucket days in the shop's timezone | check `organizations.timezone` (default `Asia/Kolkata`) |
| Every admin shows the same IP in the audit log | `ADMIN_PROXY_SECRET` unset or different from the dashboard's `MPRNT_PROXY_SECRET` | set the same value on both |

## Database and migrations

| Symptom | Cause | Fix |
|---|---|---|
| `column "name" of relation "kiosks" does not exist` (SQLSTATE 42703) | migration 012 not applied | `npm run migrate:sql -- 012_kiosks_name_column.sql` |
| `relation "x" already exists` from `npm run migrate:up` | that's the TypeScript baseline migrator run on a database built from `init-db.sql` | don't use it — [database.md](../reference/database.md#read-this-first-two-baselines-one-live-sequence) |
| `Refusing to migrate a remote database without confirmation` | working as intended | confirm the printed target, then add `--yes` |
| "✓ Migration completed" but nothing changed | it ran against a different database than you meant (e.g. local) | read the `Target database:` line it prints; verify with a `SELECT` |
| Postgres container exits during first start | an old broken volume or a changed `init-db.sql` | `docker compose down -v` and start again |

## Still stuck

Reproduce with `scripts/qa/smoke-flow.sh` on your machine; if that passes locally, the problem is configuration or data in the other environment. Collect: the request (without secrets), the response body, the `jobId`/`sessionId`/`orderId`, and the matching log lines. Then ask.
