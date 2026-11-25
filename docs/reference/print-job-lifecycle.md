# Session → job → queue → printer: the state machines

Four things move in parallel and are easy to conflate. The **job** (`print_jobs`) is the thing the customer pays for;
the others orbit it.

```
 print_sessions         draft ──(window passes, or cancelled)──► expired
 (the QR scan)          (a `complete` state is defined and checked, but nothing sets it today)

 print_jobs.status      pending ─► queued ─► printing ─► completed
 (the customer's job)      │         ▲  │        │
                           │         │  └────────┴──(failed attempt, retries left)──► queued
                           │         └──(lease expired)──┘
                           └─ failed (retries exhausted) · cancelled

 print_jobs.payment_status   unpaid ─► paid ─► refunded

 print_queue.status     queued ─► assigned ─► printing ─► completed | failed | cancelled
 (the printer's claim)
```

## Sessions

| State | Meaning |
|---|---|
| `draft` | created, within its window (`expires_at`, default 15 min) |
| `expired` | window passed, or the customer cancelled. **Every session ends here — including ones whose print succeeded.** |
| `complete` | defined, and tested for in several places, but **never written by any code path** ([known-issues.md](./known-issues.md) #2). Do not rely on it. |

- `expires_at` = creation + `SESSION_TIMEOUT_MINUTES`. Creating a payment order extends it by `SESSION_PAYMENT_GRACE_MINUTES`.
- An expired session is `410` **unless the customer has paid** — then it stays readable so they can watch the print or see a refund.
- Expiry cleanup (every minute) deletes the uploaded file and `documents` row and marks the session `expired`.
  **It skips any session with a paid, unfinished job** — deleting the file would make that job unprintable (the Pi downloads that exact object).
  Such a session is re-checked on the next sweep and cleaned once the job is terminal.

## Jobs

| `status` | Set by | Meaning |
|---|---|---|
| `pending` | job creation | priced, not yet paid. Settings editable until a payment order exists. |
| `queued` | payment capture | paid and waiting in `print_queue` for a printer |
| `printing` | the Pi (`printing`) | a printer has it and is working |
| `completed` | the Pi | done |
| `failed` | the Pi / the reaper | out of retries; **refundable** |
| `cancelled` | the Pi (`cancelled`) | stopped |

A printer **cannot** set `queued` or `assigned` — those belong to the server (rejected with `400`). A repeated terminal
update is answered `applied: false` and ignored (success, not an error). `printedPages` only moves forward and is clamped to
`totalPages × copies`.

### Price

`pricing.totalAmount` is computed server-side at job creation from the price list resolved **most-specific-wins**
(QR point → partner → platform; newest row whose `effective_from` has passed) and **snapshotted onto the job**
(`base_price_per_page`). Later price changes never touch an existing job or a quote the customer is looking at.
`totalPages` counts sheets for the selected range × copies; there is an optional `minCharge`.

### Payment status

`unpaid` → `paid` on capture → `refunded` on refund. A job that is `paid` is what the customer has been charged for.
Capture also queues the job in the same database transaction ([payments-and-refunds.md](./payments-and-refunds.md)).

## The queue

Pull model: printers claim their own work. `POST /queue/poll`:

1. finds the best `queued` row — highest `priority`, then oldest — for the printer's kiosk that is **paid**, has
   `retry_count < max_retries` (3), and that the printer's **stored** capabilities can serve (colour jobs need `supportsColor`,
   double-sided jobs need `supportsDoubleSided`; paper size is not matched), using `FOR UPDATE SKIP LOCKED`
   (two printers can never take the same job);
2. sets `assigned`, `printer_id`, `lease_expires_at = now + PRINTER_JOB_LEASE_SECONDS` (900 s), `lease_count + 1`;
3. returns the job with a pre-signed `documentUrl` and `attempt`.

If the Pi restarts mid-print, its next poll returns **the same job** again with a fresh URL (resume, not a new job).

### Failure handling

| What happened | Result |
|---|---|
| Pi reports `failed` with `errorCode` and retries remain | job back to `queued`, `retry_count + 1`; another printer (or the same) can take it |
| Pi reports `failed`, retries exhausted (3) | `failed` permanently → refund candidate |
| Pi goes silent; lease expires | the reaper (every 30 s) requeues it, or fails it once retries are used up |
| Printer stops heartbeating (180 s) | printer marked `offline`; it stops being offered jobs; recovers on its next heartbeat |
| No online printer at that kiosk can serve it (e.g. needs colour) | the job simply stays `queued` |

### Printer states

`online`, `busy`, `offline`, `error`, `maintenance` (set by heartbeat; `offline` also set by the reaper).

## Realtime to the customer

`websocketService.broadcastJobStatus(jobId, status, data)` pushes `{type:"job-status", jobId, status, data, timestamp}` to every
client subscribed to that job id. The WebSocket is a convenience; `GET /queue/jobs/:jobId` returns the same truth and is
what the app should fall back to.

## Where the code is

`src/services/sessionService.ts`, `printJobService.ts`, `paymentService.ts`, `queueService.ts` ·
`src/jobs/sessionExpiryJob.ts`, `printerReaperJob.ts` · `src/types/printJob.ts`, `queue.ts` ·
tests `tests/services/queueService.test.ts`, `tests/jobs/sessionExpiryJob.test.ts`.
