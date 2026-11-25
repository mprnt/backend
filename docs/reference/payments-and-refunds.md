# Payments and refunds

Customers pay through **Razorpay**. The backend creates the order, verifies the result, captures the payment and queues
the job — all inside one database transaction, so a job is never queued without a recorded payment or the reverse.

## Three modes, chosen by `RAZORPAY_KEY_ID`

| Key id starts with | Mode | Network | Use |
|---|---|---|---|
| anything **not** `rzp_` (e.g. the `.env.example` placeholder) | **Mock** | none — orders live in memory | local development and tests |
| `rzp_test_` | Razorpay sandbox | real API, fake money | staging; in production only with `ALLOW_TEST_PAYMENTS=true` |
| `rzp_live_` | Live | real API, real money | production |

The service throws `Razorpay API credentials not configured` if the key id **or** secret is empty, in any mode.
In production the boot check refuses a placeholder key outright, so mock mode can never serve real customers
(and `/payment/mock/*` returns `404` there). The key secret is also used to sign the mock signatures — never expose
those endpoints in production.

## The happy path

```
POST /print-jobs/:jobId/payment/order      → orderId, keyId, amount (₹), status "created"      [session extended +grace]
   (browser) Razorpay Checkout(keyId, orderId) → paymentId + signature
POST /payment/verify {orderId,paymentId,signature}  → captured, job `queued`
        ▲ and, independently ▲
POST /payment/webhook  (Razorpay → backend, event payment.captured / order.paid)
```

Both entry points call the same `captureOrder()` inside a transaction, so **whichever arrives first wins and the other
is a harmless no-op** (`alreadyCaptured`). The webhook is what saves a customer who pays and then closes the tab.

What a capture does, atomically:

1. lock the order and job rows;
2. check the amount Razorpay says was paid equals the order amount (paise) — else record it as `AMOUNT_MISMATCH` and **do not queue**;
3. insert the `payment_transactions` row, set the order `captured` and the job `payment_status = 'paid'`;
4. **split revenue** if the partner is on a revenue-share model (see [billing-and-revenue-share.md](./billing-and-revenue-share.md));
5. enqueue the job (`pending → queued`) and broadcast the status over WebSocket.

### Edge cases the code handles (and tests cover)

| Situation | Outcome |
|---|---|
| Verify called twice / webhook retried | idempotent — returns the stored result, never queues twice |
| Order amount ≠ job total | money taken, job **not** queued; `GET /payment/order/:orderId/status` reports `amountMismatch: true` → needs a refund, not a retry |
| Upload deleted before the money arrived (session expired) | payment recorded, job not queued (`documentMissing`) |
| Job already refunded when a late webhook arrives | recorded, not queued, no free print (`job_refunded`) |
| Webhook for an order this system never created (another integration on the account) | acknowledged `unknown_order` so Razorpay stops retrying |
| Signature wrong | `400 INVALID_SIGNATURE` |
| `RAZORPAY_WEBHOOK_SECRET` unset | webhook answers `503 WEBHOOK_NOT_CONFIGURED` |
| Client reports failure for an order that was already captured | `409 ORDER_NOT_FAILABLE` |
| Gateway error | surfaced with detail to help debugging (receipt text is trimmed to Razorpay's character limit) |

**Settings lock:** once any non-failed order exists for a job, its settings cannot change (`409 JOB_SETTINGS_LOCKED`),
because the order amount is fixed at Razorpay. Only a failed order releases the lock; a new order is then priced afresh.

## Webhook setup (Razorpay dashboard)

URL: `https://<api-domain>/api/v1/payment/webhook` · Secret: the same value as `RAZORPAY_WEBHOOK_SECRET` ·
Events: `payment.captured` (and/or `order.paid`). The backend verifies `X-Razorpay-Signature` as an HMAC-SHA256 of the
**raw request body** — which is why `app.ts` keeps the raw bytes for exactly this path.

## Refunds

`POST /admin/print-jobs/:jobId/refund {"reason": "…"}` — permission `refunds:issue` (shop **owners**; super admins for any shop).

- **Full refund only**, one per job. A repeat call returns the stored refund without calling Razorpay again
  (`payment_refunds.job_id` is UNIQUE).
- Allowed for a **paid** job that has not started printing. Refused with `409 NOT_REFUNDABLE` for a job that is
  not paid, has no captured payment, or is `printing`/`completed` (queue statuses `assigned`, `printing`, `completed` too).
- The job row is **locked** for the whole operation, so a printer cannot be handed the job mid-refund.
- Gateway refusal → `502 REFUND_FAILED`. In mock mode a mock refund is recorded with no network call.
- A shop admin refunding another shop's job gets `404`.
- After a refund, `payment_status = 'refunded'`, and a late webhook for that order will not re-queue it.

**When to refund:** the *Needs attention* list shows paid jobs unprinted for `REFUND_CANDIDATE_MINUTES` (60); jobs that
`failed` after exhausting retries; and `amountMismatch` payments.

Not automated: there is no automatic refund on failure, and no partial refund. An operator decides.

## Where the code is

`src/services/paymentService.ts` (capture, webhook, failure) · `razorpayService.ts` (REST client + mock) ·
`refundService.ts` · `src/routes/payment.ts` · `src/validators/paymentValidator.ts` ·
tests `tests/services/paymentService.test.ts`, `refundService.test.ts`, `tests/routes/paymentsAndDocuments.test.ts`,
`leadsAndRefunds.test.ts`, `paidStateRecovery.test.ts`.
