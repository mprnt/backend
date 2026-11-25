# Customer QR app

The web app a customer opens by scanning the QR code on a kiosk. It is the only part of the system the public
uses. It is a **separate codebase** (see [ACCESS_CHECKLIST](../onboarding/ACCESS_CHECKLIST.md)); this guide
documents the exact contract it has with the backend. The printed QR codes themselves are covered in
[qr-codes.md](./qr-codes.md).

## What the customer does

```
scan QR  →  upload file  →  choose settings  →  see price  →  pay  →  watch it print  →  collect pages
```

## How it identifies the kiosk

A QR code encodes `<customer-app-url>/?kioskId=<code>` where `<code>` is the **QR point's code** (e.g. `M001`) —
the `kiosk_id` column of the `kiosks` table. The app reads `kioskId` from the URL and uses it when it creates a
session. If the parameter is missing, `POST /sessions` with no `kioskId` auto-assigns an active, idle kiosk.

> **Naming trap:** the database calls the thing a customer scans a *kiosk*; the business and the dashboards call
> it a *QR point*. Same row. A kiosk can have several printers behind it — whichever is free takes the job.

## The contract, step by step

Base URL: `/api/v1`. Rate limits apply — see [security.md](../reference/security.md).

### 0. Price estimate (optional, before a session exists)

`GET /public/pricing?kioskId=M001` →
`{ "data": { "bwPerPage": 2, "colorPerPage": 5, "minCharge": 0, "currency": "INR" } }`
Pricing resolves most-specific-wins: kiosk override → partner default → platform default. The number the customer
sees here is the number they are charged, because the job re-resolves the same price list.

### 1. Create a session

`POST /sessions` `{ "kioskId": "M001" }` (limit: 10/min/IP)

```json
{ "status": "success",
  "data": { "sessionId": "S1795597713722376648",
            "sessionToken": "<64 hex chars — returned ONCE>",
            "expiresAt": "…", "status": "draft",
            "kioskInfo": { "kioskId": "M001", "location": "…", "capabilities": { }, "status": "active" } } }
```

**Keep `sessionToken`.** It is the customer's only credential. Every later call sends it as the header
`X-Session-Token`. The server stores only its SHA-256, so it cannot be recovered; lose it and the session is
unreachable. Errors: `404` unknown kiosk; `400` if the kiosk is not `active`; **`503 PRINTER_OFFLINE`** if no printer at that kiosk has sent a recent heartbeat — show the message and let the customer try another kiosk, because they would otherwise pay for something that cannot print.

### 2. Upload the document

`POST /sessions/:sessionId/documents` — `multipart/form-data`, field name **`document`**, header `X-Session-Token`.
PDF, PNG or JPEG, **≤ 10 MB**, one file. The page count is read immediately (`pageCount` in the response).
`400` for a wrong file type or a second upload (**one document per session** — delete the first with
`DELETE /documents/:documentId` to replace it). A file over 10 MB currently comes back as a generic `500` rather
than a `413` — a known bug ([known-issues.md](../reference/known-issues.md) #1); check the size in the app before uploading.

### 3. Create the print job

`POST /sessions/:sessionId/print-jobs`

```json
{ "colorMode": "bw", "copies": 2, "pageRange": "all", "printSides": "single", "paperSize": "a4", "orientation": "portrait" }
```

`colorMode` is required; the rest default as shown. `copies` 1–100. `pageRange: "custom"` requires `customRange` (e.g. `"1-3,5"`).
The response contains the **authoritative price** (`pricing.totalAmount`) and the job `jobId` (a UUID). Show that
number, not your own arithmetic. Status is `pending`.
`PATCH /print-jobs/:jobId/settings` changes settings and re-prices — only while the job is `pending` and no payment
order exists (`409 JOB_SETTINGS_LOCKED` otherwise).

### 4. Pay

1. `POST /print-jobs/:jobId/payment/order` `{}` → `{ keyId, orderId, amount, currency }`. This also extends the
   session by `SESSION_PAYMENT_GRACE_MINUTES` so a slow UPI payment does not lose the upload.
2. Open **Razorpay Checkout** with `keyId` + `orderId`.
3. On success, `POST /payment/verify` `{ orderId, paymentId, signature }` (the three values Checkout returns).
   Success means the payment is captured **and the job is queued**.
4. On a client-visible failure, `POST /payment/failure` `{ orderId, errorCode, errorDescription }`.

Do not assume `verify` is the only path: Razorpay also calls the backend's webhook, and whichever arrives first
wins. If the customer closes the tab after paying, the webhook still queues the job. So **after any reload, ask
the server what happened** — don't trust local state:

- `GET /payment/order/:orderId/status` — whether money was captured, and whether the job was actually queued
  (`amountMismatch`: money taken but the job was **not** queued because the amounts differ — needs a refund, not a retry).
- `GET /sessions/:sessionId` — session, document, job and payment together. An expired session stays readable if the
  customer has paid, so they can come back and watch the print or see a refund (`410` only if nothing was paid).

### 5. Watch it print

Two ways, use both:

- **WebSocket** at `WS_PATH` (default `/api/v1/ws`): send `{"type":"subscribe","jobId":"<uuid>"}`; receive
  `{"type":"job-status","jobId","status","data","timestamp"}` on each change. Send `{"type":"unsubscribe","jobId"}` to stop.
- **Polling** fallback: `GET /queue/jobs/:jobId` (needs `X-Session-Token`).

Job statuses the customer can see: `pending → queued → printing → completed`, or `failed` / `cancelled`. If a printer
reports `failed` the job goes back to `queued` and another attempt is made until retries run out; only then is it `failed`.

### 6. Cancel / leave

`DELETE /sessions/:sessionId` cancels the session (marks it `expired`). If the session has a **paid, unfinished** job it
is refused with `409 SESSION_PAID` — a paid job prints regardless, so cancelling would only hide it from the customer.

## Rules the app must respect

- **Print window:** once paid, the job must be printed within **15 minutes of payment** (`PRINT_WINDOW_MINUTES`). If it is not, it fails for good and is flagged for a refund — tell the customer to expect a refund rather than a retry. Job `status: failed` after payment means exactly this or exhausted retries.
- **15 minutes** from scan to pay (`SESSION_TIMEOUT_MINUTES`), plus a 15-minute grace once an order exists.
  After expiry the uploaded file is deleted (unless a paid job is still unprinted).
- The server decides the price. The app must display `pricing.totalAmount` from the job response.
- Always send `X-Session-Token`. Without it: `401 SESSION_TOKEN_REQUIRED`. Wrong token or someone else's resource: `403 SESSION_TOKEN_INVALID`.
- CORS: the app's origin must be listed in `CORS_ORIGIN` on the backend, or the browser blocks every call.
- The app never talks to Razorpay's API directly with secrets — only Checkout in the browser, using `keyId`.

## Testing it without the app

Use curl or the [Postman collection](../../postman/README.md). With the local setup in
[LOCAL_SETUP.md](../onboarding/LOCAL_SETUP.md) and `RAZORPAY_KEY_ID` not starting with `rzp_`, payments are mocked:
`POST /payment/mock/simulate-success {orderId}` returns a `paymentId` and `signature` you feed to `/payment/verify`.
Those mock endpoints return `404` in production.

## Where the code is

| Concern | File |
|---|---|
| Session create / expiry / details | `src/services/sessionService.ts`, `src/jobs/sessionExpiryJob.ts` |
| Token check | `src/middleware/sessionAuth.ts`, `src/services/sessionAccessService.ts` |
| Upload & storage | `src/routes/documents.ts`, `src/services/documentService.ts`, `src/services/storageService.ts` |
| Price & job | `src/services/printJobService.ts`, `src/services/pricingService.ts` |
| Payment | `src/services/paymentService.ts`, `src/services/razorpayService.ts` |
| WebSocket | `src/services/websocketService.ts` |
| Tests | `tests/routes/sessionAccess.test.ts`, `paymentsAndDocuments.test.ts`, `paidStateRecovery.test.ts`, `tests/services/printJobSettingsLock.test.ts` |
