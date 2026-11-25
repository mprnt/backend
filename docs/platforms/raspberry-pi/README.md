# Raspberry Pi printer client

A Raspberry Pi sits at each kiosk, connected to a physical printer through CUPS. It is the only part of the system
that actually puts ink on paper. The Pi client is **not in this repository** (the deploy config refers to it as
`pi_client/`, "separate deployment"); this folder holds the backend's side of the contract.

| Read | When |
|---|---|
| [INTEGRATION_CONTRACT.md](./INTEGRATION_CONTRACT.md) | You are building or debugging the Pi client. It is the **single source of truth** for the Pi ↔ backend protocol: auth, claiming a job, downloading, reporting status, heartbeat, error codes, a reference loop and Pi-side security rules. |
| [ENROLLMENT_AND_CUTOVER.md](./ENROLLMENT_AND_CUTOVER.md) | You are putting a new Pi into service, rotating a key, or migrating an old client from `/printer/*` to `/queue/*`. Contains the enrollment procedure and a symptom → cause table. |

## The model in five lines

1. **Pull, not push.** The backend never calls the Pi. The Pi polls `POST /queue/poll` every ~5 s.
2. **Claim with a lease.** A poll atomically claims the oldest matching job (`FOR UPDATE SKIP LOCKED`, so two Pis
   can never get the same job) and returns a 15-minute lease and a pre-signed `documentUrl`.
3. **Report as you go.** `printing` (repeat to extend the lease) → `completed`, or `failed` with an `errorCode`.
4. **Heartbeat.** `POST /queue/heartbeat` ~every 30 s. Silent for 180 s ⇒ the printer is marked `offline` and gets no jobs.
5. **Failure heals itself.** If a Pi dies mid-print, a timer returns the job to the queue when the lease expires;
   after 3 failed attempts it is failed for good and becomes refundable.

## Credentials

| Moment | Header(s) | Notes |
|---|---|---|
| Enroll **once**, by a human | `X-Provisioning-Token` (the deployment secret `PRINTER_PROVISIONING_TOKEN`) | Returns the printer's API key **once**. Rate limited: 5 / 15 min / IP. `409` if already enrolled. |
| Every call after | `X-Printer-Id` + `X-Printer-Key` | The key is stored as a SHA-256 hash; losing it means **rotate**, not recover. |

Super admins can also enroll, rotate and revoke from the dashboard (`POST /admin/printers/enroll`,
`…/rotate-key`, `…/revoke`) instead of curl.

## Endpoints the Pi uses

| Method & path | Purpose |
|---|---|
| `POST /queue/printers/enroll` | one-time enrollment (provisioning token) |
| `POST /queue/printers/register` | update capabilities / IP (printer key) |
| `POST /queue/heartbeat` | liveness; response includes `pendingJobs` and server time |
| `POST /queue/poll` | claim the next job, or `data: null` when idle |
| `POST /queue/jobs/:jobId/status` | report `printing` / `completed` / `failed` / `cancelled` |
| `POST /queue/jobs/:jobId/evidence` | attach what CUPS reported for one attempt (append-only; never decides the outcome) |

Rate limit for printer calls: 120 / minute, keyed on IP + printer id.

## The print deadline and reporting rules (added with the print window)

Every paid job has a **fixed deadline** (payment + `PRINT_WINDOW_MINUTES`, default 15). At or after it the backend fails the job itself — a report is not applied and the printer is released, so the Pi should stop and drop the job. A Pi may only report on a job **it currently holds**: a former holder gets an idempotent answer with `printerReleased: true`; a report about an *earlier attempt* gets `STALE_ATTEMPT`. The Pi must send **evidence** (`/evidence`) for what CUPS did, but evidence never decides what physically came out — an operator records that. Newer than [INTEGRATION_CONTRACT.md](./INTEGRATION_CONTRACT.md), which describes the original protocol: if they disagree, check `src/services/queueService.ts` and `src/validators/queueValidator.ts`.

## Which printer gets which job

Matching happens at `poll` time against the capabilities **stored at enrollment** (colour, duplex, paper size,
max copies) and the printer's QR point: a job for kiosk `M001` is only offered to printers attached to `M001`.
A job that needs colour sits in `queued` forever if no online colour printer exists at that kiosk — the commonest
"my job is stuck" cause. See [troubleshooting.md](../../guides/troubleshooting.md).

## Station vs printer

Commercially a partner may own a plain printer (Model 1) or an MPrnt **station** (the enclosed unit). Operationally
they are identical: a station contains exactly one printer, and that printer is what enrolls, heartbeats, holds the queue
and earns revenue. The database therefore has **no station table** — only `printers.is_station` and
`printers.station_name`, which are display labels (migration 020).

## Try it without a Pi

[LOCAL_SETUP.md](../../onboarding/LOCAL_SETUP.md) walks a complete job through enroll → poll → printing → completed
using only curl, which is also the quickest way to understand the protocol.

## Where the code is

`src/routes/queue.ts` · `src/services/queueService.ts` (claim, lease, retry, reaper helpers) ·
`src/services/printerAuthService.ts`, `src/middleware/printerAuth.ts` · `src/jobs/printerReaperJob.ts` ·
tests `tests/services/queueService.test.ts`, `printerAuthService.test.ts`.
