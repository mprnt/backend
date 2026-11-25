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

### The print window (deadline)

At payment capture the job gets a **fixed deadline**, `print_deadline_at = paid_at + PRINT_WINDOW_MINUTES` (default 15). Nothing renews it. Retries are allowed *within* the window; **at or after the deadline the job fails for good** — it is never requeued or handed to a printer again, and it stays `paid` so it shows in *Needs attention* for a one-click refund. A printer reporting on a job past its deadline gets the job failed first and its report is not applied; an expiry report *before* the deadline is refused without changing the job. The reaper also expires overdue jobs, and the customer's screen is told over WebSocket.

To avoid taking money for something that cannot print, **`POST /sessions` is refused with `503 PRINTER_OFFLINE`** when no printer at that kiosk has sent a heartbeat within `PRINTER_HEARTBEAT_TIMEOUT_SECONDS` (`PRINTER_HEARTBEAT_REQUIRED`, on by default). The customer never reaches payment.

### Attempts, holders and stale reports

Every claim is recorded in `print_attempts` (one row per attempt). A printer may only update a job **it currently holds**. A *former* holder of a finished job gets the same idempotent answer every time, with `printerReleased: true`. A report for an **earlier attempt** is refused with `STALE_ATTEMPT` so it can never change the current one. `printedPages` only moves forward; `null` means unknown. Repeated identical failure reports are handled idempotently.

### Failure handling

| What happened | Result |
|---|---|
| Pi reports `failed` with `errorCode`, retries remain **and the print window is still open** | job back to `queued`, `retry_count + 1`; another printer (or the same) can take it |
| Pi reports `failed`, retries exhausted (3) | `failed` permanently → refund candidate |
| Pi goes silent; lease expires | the reaper (every 30 s) requeues it, or fails it once retries are used up |
| Printer stops heartbeating (180 s) | printer marked `offline`; it stops being offered jobs; recovers on its next heartbeat |
| No online printer at that kiosk can serve it (e.g. needs colour) | the job simply stays `queued` |

### Printer states

`online`, `busy`, `offline`, `error`, `maintenance` (set by heartbeat; `offline` also set by the reaper).

## Physical outcome: what actually came out

The job's `status` records what the *system* believes. What physically came out of the printer is kept **separately** (migration 026) because CUPS cannot prove it: a CUPS success does not prove output, and a CUPS failure does not prove none came out.

- The **printer** may only attach *evidence* for an attempt — `POST /queue/jobs/:jobId/evidence` — which is append-only and never changes the outcome.
- Only an **operator** (super admin) can record the outcome, **once**, after the job is final: `POST /admin/print-jobs/:jobId/physical-outcome` with `outcome` (`printed` | `partial` | `blank` | `not_printed`), `verifiedPages` (pages counted across all copies, or 0 — always a fact, never inferred), `method` (e.g. "physical inspection"), `reason` (≥ 10 characters), and `attemptFindings` — one entry per attempt (`never_submitted`, `cups_completed_printed`, `cups_completed_partial`, `cups_completed_blank`, `cups_failed`, `unknown`). The operator must account for every attempt.
- Until recorded the outcome is `unknown`. Use it to decide a refund: a job the system calls `completed` that printed blank is a refund; one the system called `failed` that actually printed is not.

## Realtime to the customer

`websocketService.broadcastJobStatus(jobId, status, data)` pushes `{type:"job-status", jobId, status, data, timestamp}` to every
client subscribed to that job id. The WebSocket is a convenience; `GET /queue/jobs/:jobId` returns the same truth and is
what the app should fall back to.

## Where the code is

`src/services/sessionService.ts`, `printJobService.ts`, `paymentService.ts`, `queueService.ts` ·
`src/jobs/sessionExpiryJob.ts`, `printerReaperJob.ts` · `src/types/printJob.ts`, `queue.ts` ·
tests `tests/services/queueService.test.ts`, `tests/jobs/sessionExpiryJob.test.ts`.
