# The system on one page

MPrnt is five things that all meet at one backend. Only the backend lives in this repository; the others are
separate codebases that call it over HTTP.

```mermaid
flowchart LR
  C["Customer's phone"] -->|scans QR| QR["Customer QR app"]
  QR -->|"REST + X-Session-Token<br/>WebSocket job updates"| API
  A["Shop / super admin"] --> D["Admin dashboard (mprnt-admin)"]
  D -->|"server-side relay<br/>Bearer JWT"| API
  W["Marketing website"] -->|"POST /public/leads<br/>GET /public/pricing"| API
  P["Raspberry Pi + printer"] -->|"X-Printer-Id / X-Printer-Key<br/>poll, heartbeat, status"| API
  API[("MPrnt Backend API<br/>this repo")] --> PG[("PostgreSQL")]
  API --> S3[("S3 / MinIO<br/>uploaded documents")]
  API <-->|"orders, refunds<br/>webhook"| RZP["Razorpay"]
```

## The parts

| Part | Lives in | Talks to the API as | Detailed guide |
|---|---|---|---|
| Backend API | **this repo** | — | [backend-api.md](./backend-api.md) |
| Customer QR app | its own repo (`mprnt-qr` — ask for access) | an anonymous customer holding a per-session secret | [customer-qr-app.md](./customer-qr-app.md) |
| Admin dashboard (shop **and** super admin) | its own repo (`mprnt-admin`) | a signed-in admin with a JWT | [admin-dashboard.md](./admin-dashboard.md), [super-admin.md](./super-admin.md) |
| Marketing website | its own repo (the site's `/for-businesses` page lives there) | an anonymous visitor | [marketing-site.md](./marketing-site.md) |
| Raspberry Pi client | its own repo / device image (`pi_client`) | a enrolled printer with its own API key | [raspberry-pi/README.md](./raspberry-pi/README.md) |

> **What this repo can and cannot tell you.** These guides document the *contract* each platform has with the
> backend — endpoints, headers, rules, what the backend guarantees — because that is in this code and was tested.
> How each frontend renders it lives in that frontend's repo. Where a fact is not provable from this repository
> (repo URLs, hosting, owners), the guide says so and points to
> [../onboarding/ACCESS_CHECKLIST.md](../onboarding/ACCESS_CHECKLIST.md).

## Three different kinds of caller, three different credentials

| Caller | Credential | Where it is checked | If it is wrong |
|---|---|---|---|
| Customer (QR app) | `X-Session-Token` — random secret returned **once** when the session is created; only its SHA-256 is stored | `middleware/sessionAuth.ts` | `401 SESSION_TOKEN_REQUIRED` / `403 SESSION_TOKEN_INVALID` |
| Admin (dashboard) | `Authorization: Bearer <JWT>`, 15-minute access token + revocable 7-day refresh token | `middleware/adminAuth.ts` | `401`, or `403` for a missing permission |
| Printer (Raspberry Pi) | `X-Printer-Id` + `X-Printer-Key` (per-device key shown once at enrollment) | `middleware/printerAuth.ts` | `401` bad key, `403` revoked |
| Anonymous (website) | none — rate limited, honeypot field | `middleware/rateLimiter.ts` | `429` |
| Razorpay | HMAC signature over the raw body | `PaymentService.handleWebhook` | `400` / `503` |

## One print, end to end

This is the whole product. Every flow in every guide is a part of this sequence.

1. A QR code on the kiosk encodes `<customer-app-url>/?kioskId=<code>` (e.g. `…/?kioskId=M001`).
2. The **QR app** opens, calls `GET /public/pricing?kioskId=M001` to show a price estimate, then
   `POST /sessions {kioskId}` → gets `sessionId` + `sessionToken` (15-minute window).
3. It uploads the file: `POST /sessions/:sessionId/documents` (multipart field `document`; PDF/PNG/JPEG, ≤ 10 MB).
   The backend stores it in S3/MinIO and counts the pages.
4. The customer picks settings; the app calls `POST /sessions/:sessionId/print-jobs` → a job in status `pending`
   with a **server-computed price**. (`PATCH /print-jobs/:jobId/settings` re-prices it while the job is still `pending`; once a payment order exists, settings are locked — `409 JOB_SETTINGS_LOCKED` — because the order's amount is fixed at Razorpay. Only a failed order releases the lock.)
5. `POST /print-jobs/:jobId/payment/order` creates a Razorpay order (and extends the session by the grace period).
   The app opens Razorpay Checkout using the returned `keyId` + `orderId`.
6. After payment the app calls `POST /payment/verify` with Razorpay's signature. Independently, Razorpay calls
   `POST /payment/webhook` — whichever arrives first captures the payment; the other is a harmless no-op.
7. Capture is one database transaction: record the payment, split revenue if the partner is on a revenue-share
   model, and **enqueue** the job (`pending → queued`). The app is told over WebSocket and by polling.
8. The **Pi** polls `POST /queue/poll`. The backend atomically claims the oldest matching job
   (`FOR UPDATE SKIP LOCKED`), stamps a 15-minute lease and returns a short-lived pre-signed `documentUrl`.
9. The Pi downloads the file, prints it with CUPS, and reports `POST /queue/jobs/:jobId/status`
   (`printing` → `completed`, or `failed` with an `errorCode`).
10. The customer's app shows *completed*. If it failed after payment, the job is retried up to its limit, then
    marked failed; an admin can issue a **refund** (`POST /admin/print-jobs/:jobId/refund`).
11. A timer deletes the uploaded file when the session ends (never while a paid job is still unprinted).
12. The shop owner sees the sale in the **admin dashboard** reports; the super admin sees it platform-wide.

Details of each state and transition: [../reference/print-job-lifecycle.md](../reference/print-job-lifecycle.md).

## Who owns what data

| Data | Written by | Read by |
|---|---|---|
| Sessions, documents, jobs, payments | customer flow + Pi + Razorpay | admins (never document contents — see [admin-dashboard.md](./admin-dashboard.md)) |
| Organizations (partners), kiosks (QR points), printers | super admin | the shop sees only its own |
| Price lists, revenue-split terms, billing plans | super admin only | shops read what applies to them |
| Leads | marketing website | super admin |
| Audit log | every admin action, automatically | admins (append-only; the database refuses edits) |
