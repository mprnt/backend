# API endpoints

Base URL: `http://localhost:3000/api/v1` locally. Also `GET /health`, `GET /health/ready` (no `/api/v1`) and Swagger UI
at `/api-docs` (JSON: `/api-docs.json`).

This table is derived from `src/routes/*.ts` and was checked against the running API. **Swagger is the live source of
truth for request/response bodies**; this file is the map — who may call what — so keep both in step when you
add a route.

Responses: `{ "status": "success", "data": … }` or `{ "status": "error", "message": …, "code"?: …, "details"?: … }`.

## How the "Auth" column reads

| Value | Meaning |
|---|---|
| — | no credential (rate limited) |
| **Session token** | header `X-Session-Token` from `POST /sessions`; must belong to the session that owns the resource |
| **Printer key** | headers `X-Printer-Id` + `X-Printer-Key` |
| **Provisioning token** | header `X-Provisioning-Token` (= `PRINTER_PROVISIONING_TOKEN`) |
| **Admin** | `Authorization: Bearer <JWT>`, password already changed; then the listed permission |
| **Super admin** | Admin whose role is `super_admin` (platform-wide) |
| **Razorpay signature** | `X-Razorpay-Signature` HMAC over the raw body |
| **Dev only** | `404` when `NODE_ENV=production` |

---

## Customer flow (QR app)

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/public/pricing?kioskId=` | — | Per-page rates for a QR point (platform default if unknown) |
| POST | `/sessions` | — (10/min/IP) | Start a session → `sessionId`, `sessionToken` (shown once) |
| GET | `/sessions/:sessionId` | Session token | Session + document + job + payment (stays readable after expiry if paid) |
| DELETE | `/sessions/:sessionId` | Session token | Cancel (`409 SESSION_PAID` if a paid job is in progress) |
| POST | `/sessions/:sessionId/documents` | Session token | Upload (multipart field `document`; PDF/PNG/JPEG ≤ 10 MB; one per session) |
| GET | `/sessions/:sessionId/documents` | Session token | The session's document |
| GET | `/documents/:documentId` | Session token | Document details |
| GET | `/documents/:documentId/preview` | Session token | Thumbnail (cached in-process a few minutes) |
| GET | `/documents/:documentId/download` | Session token | Short-lived download URL |
| DELETE | `/documents/:documentId` | Session token | Remove the upload (then you may upload another) |
| POST | `/sessions/:sessionId/print-jobs` | Session token | Create the job; response carries the authoritative price |
| GET | `/sessions/:sessionId/print-jobs` | Session token | Jobs of the session |
| GET | `/print-jobs/:jobId` | Session token | One job |
| PATCH | `/print-jobs/:jobId/settings` | Session token | Change settings / re-price (`409 JOB_SETTINGS_LOCKED` once an order exists) |
| POST | `/print-jobs/:jobId/payment/order` | Session token | Create a Razorpay order; extends the session by the grace period |
| GET | `/print-jobs/:jobId/payment` | Session token | The job's payment order |
| POST | `/payment/verify` | Session token | Verify Razorpay's signature, capture, queue the job |
| GET | `/payment/order/:orderId` | Session token | Order details |
| GET | `/payment/order/:orderId/status` | Session token | Captured? queued? `amountMismatch`? — use after a reload |
| POST | `/payment/failure` | Session token | Client reports a failed attempt |
| GET | `/queue/jobs/:jobId` | Session token | Live job status (poll fallback to the WebSocket) |
| WS | `/api/v1/ws` (`WS_PATH`) | — | Send `{"type":"subscribe","jobId"}`; receive `job-status` events |

## Payments — server to server

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/payment/webhook` | Razorpay signature | `payment.captured` / `order.paid` → capture + queue (idempotent with `/verify`). `503` if the webhook secret is unset. |
| POST | `/payment/mock/simulate-success` | Session token · **Dev only** | Returns a fake `paymentId` + valid `signature` |
| POST | `/payment/mock/simulate-failure` | Session token · **Dev only** | Marks the mock order failed |

## Printers (Raspberry Pi)

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/queue/printers/enroll` | Provisioning token (5/15 min/IP) | One-time enrollment → API key (shown once). `409` if already enrolled |
| POST | `/queue/printers/register` | Printer key | Update capabilities / IP |
| POST | `/queue/heartbeat` | Printer key | Liveness (every 30 s) |
| POST | `/queue/poll` | Printer key | Claim the next job (lease + pre-signed URL) or `data: null` |
| POST | `/queue/jobs/:jobId/status` | Printer key | `printing` / `completed` / `failed` (+`errorCode`) / `cancelled`. A job at or past its print deadline is failed first and the report is not applied; a former holder gets an idempotent answer with `printerReleased: true`; an old attempt gets `STALE_ATTEMPT` |
| POST | `/queue/jobs/:jobId/evidence` | Printer key | Attach what CUPS reported for one attempt. Append-only; **never changes the outcome** |

Printer routes: 120 requests/min keyed on IP + `X-Printer-Id`. Full protocol:
[../platforms/raspberry-pi/INTEGRATION_CONTRACT.md](../platforms/raspberry-pi/INTEGRATION_CONTRACT.md).

## Marketing website

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/public/leads` | — (5 / 15 min / IP) | Contact form → `leads` table. Honeypot field `website` |
| GET | `/public/pricing` | — | (see above) |

## Admin — all under `/admin`

"Any admin" means any signed-in admin with password changed. Shop admins are always limited to their own organization.

### Authentication

| Method | Path | Auth |
|---|---|---|
| POST | `/auth/login` | — (`ADMIN_LOGIN_RATE_LIMIT_MAX`, default 10 per 15 min; the account also locks after 5 wrong passwords) |
| POST | `/auth/refresh` | refresh token in body |
| POST | `/auth/logout` | refresh token in body |
| GET | `/auth/me` | Admin (even before password change) |
| POST | `/auth/change-password` | Admin (even before password change) |

### Organizations (partners)

| Method | Path | Auth |
|---|---|---|
| POST · GET | `/organizations` | Super admin |
| GET · PATCH · DELETE | `/organizations/:id` | Super admin (DELETE = soft; `409` while kiosks attached) |
| POST | `/organizations/:id/status` | Super admin (`active` / `suspended`) |
| POST | `/organizations/:id/kiosks` | Super admin (attach a kiosk) |
| GET | `/organizations/:id/documents` · `/organizations/:id/documents/:docId/download` | Super admin + `orgs:read` |
| GET | `/shop` | `reports:read` — the caller's own shop |
| PUT | `/shop/contact` | `shop:profile:write` (owner) — the shop's own contact details |
| PUT | `/shop/payout` | `shop:profile:write` (owner) — the shop's own bank account and UPI ID |
| PUT | `/shop/pricing` | `shop:pricing:write` (owner, manager) — the shop's own per-page rates |
| PATCH | `/organizations/:id/payout` | Super admin + `orgs:write` — set a shop's bank/UPI on its behalf |

### Onboarding wizard — Super admin + `orgs:write` (reads: `orgs:read`)

| Method | Path |
|---|---|
| GET · POST | `/onboarding/drafts` (GET lists drafts; drafts opened but never filled in are excluded) |
| GET · PUT | `/onboarding/drafts/:draftId` |
| POST | `/onboarding/drafts/:draftId/documents` |
| DELETE | `/onboarding/drafts/:draftId/documents/:docId` |
| POST | `/onboarding/drafts/:draftId/complete` |

### Staff & permissions

| Method | Path | Permission |
|---|---|---|
| POST | `/users` | Super admin only |
| GET | `/users`, `/users/:id`, `/users/:id/permissions` | `staff:read` |
| PATCH · DELETE | `/users/:id` | `staff:write` |
| POST | `/users/:id/reset-password`, `/users/:id/unlock` | `staff:write` |
| PUT | `/users/:id/permissions` | `staff:write` |
| GET | `/permissions` | Any admin (the catalogue, for rendering a grid) |

### Reports & operations

| Method | Path | Permission |
|---|---|---|
| GET | `/reports/summary`, `/reports/series`, `/reports/kiosks` | `reports:read` |
| GET | `/reports/sessions` | `sessions:read` |
| GET | `/reports/sessions/export` (CSV) | `export:data` |
| GET | `/attention` | `reports:read` |
| GET | `/reports/organizations` | Super admin |
| GET | `/queue/status` | Super admin |
| GET | `/audit`, `/audit/actions` | `audit:read` (shop: own org; super admin: `audit:read_all`) |
| GET | `/leads` | Super admin |

### Fleet (QR points & printers)

| Method | Path | Permission |
|---|---|---|
| GET | `/kiosks`, `/printers` | `printers:read` |
| POST | `/kiosks` | Super admin |
| PATCH | `/kiosks/:id` | `printers:manage` |
| POST | `/printers/enroll`, `/printers/:printerId/rotate-key` | Super admin |
| PATCH · POST | `/printers/:printerId`, `/printers/:printerId/revoke` | `printers:manage` |

### Money

| Method | Path | Auth |
|---|---|---|
| GET | `/pricing`, `/pricing/lists` | `pricing:read` |
| POST | `/pricing/lists` | Super admin + `pricing:write` |
| GET | `/revenue-split`, `/revenue-split/summary` | `split:read` |
| POST | `/revenue-split` | Super admin + `split:write` |
| GET | `/billing/contract` | `billing:read` (the caller's own) |
| GET | `/billing/plans`, `/billing/contracts` | Super admin |
| POST | `/billing/plans`, `/billing/contract`, `/billing/contract/go-live`, `/billing/charges/:chargeId/settle` | Super admin + `billing:write` |
| POST | `/print-jobs/:jobId/refund` | `refunds:issue` (shop: own jobs; super admin: any) |
| GET · POST | `/print-jobs/:jobId/physical-outcome` | Super admin — read the printer's CUPS evidence, and record what physically came out (see [print-job-lifecycle.md](./print-job-lifecycle.md#physical-outcome-what-actually-came-out)) |

### Platform-wide session list

| Method | Path | Auth |
|---|---|---|
| GET | `/sessions` (not under `/admin`) | Super admin — lists every session; it used to be public |

## Dev-only

| Method | Path | Notes |
|---|---|---|
| POST · GET | `/setup/kiosks` | Create / list kiosks without the dashboard. `404` in production — use `POST /admin/kiosks` instead. |

## Status codes you will meet

`400` validation · `401` missing/invalid credential · `403` permission, revoked printer, `PASSWORD_CHANGE_REQUIRED`,
`SESSION_TOKEN_INVALID` · `404` not found (also: another tenant's resource) · `409` state conflict
(`JOB_SETTINGS_LOCKED`, `SESSION_PAID`, `NOT_REFUNDABLE`, printer already enrolled) · `410` session expired ·
`413` body too large · `423` account locked · `429` rate limited · `502` payment gateway refused (`REFUND_FAILED`) ·
`503` not configured (`WEBHOOK_NOT_CONFIGURED`) / database down on `/health/ready`.
