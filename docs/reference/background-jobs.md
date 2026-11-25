# Background jobs

There is **no queue server and no separate worker**. Six `setInterval` timers run inside the API process
(`src/index.ts` starts them after the server is listening and stops them on shutdown). History: these used to be Bull jobs on
Redis; Redis was removed because its idle polling exhausted a hosted free tier and the resulting quota error crashed the API and
took payments offline (branch `hotfix/remove-redis`).

## Running more than one instance

Every sweep takes a **Postgres advisory lock** first (`src/utils/advisoryLock.ts`, `withAdvisoryLock(LOCKS.X, fn)`): if another
instance holds the key, this one skips that run. So you may scale the API horizontally without double-processing.
Each job is also **idempotent** — safe if it runs twice or a run is missed (the next one heals it).

| Job | File | Every | Does | Lock |
|---|---|---|---|---|
| Session expiry | `jobs/sessionExpiryJob.ts` | 60 s | Marks expired sessions, deletes their uploaded files (and thumbnails) from storage and their `documents` rows. **Skips any session with a paid, unfinished job** — the file is the job's input. | `SESSION_EXPIRY` |
| Printer reaper | `jobs/printerReaperJob.ts` | 30 s | Marks printers with no heartbeat for 180 s `offline`; returns jobs whose lease expired to the queue (or fails them once retries are used up) | — (single statements) |
| Document sweep | `jobs/documentJobs.ts` | 5 min | Finds uploads with `processed = false` (older than 2 min, newer than 30 min) and runs page-count / thumbnail processing with exponential backoff. Non-critical: upload already counts pages inline. | `DOCUMENT_SWEEP` |
| Daily stats rollup | `jobs/dailyStatsRollupJob.ts` | 15 min | Recomputes a rolling 3-day window of `daily_stats` per kiosk, bucketed in each organization's timezone, and upserts | — |
| Billing | `jobs/billingJob.ts` | 1 h (first run 20 s after boot) | Raises Model 1 monthly charges as months begin; catches up missed months | `BILLING_CHARGES` |
| Onboarding sweep | `jobs/onboardingJob.ts` | 1 h (first run 30 s after boot) | Expires abandoned onboarding drafts (> 7 days) and deletes their staged files | `ONBOARDING_SWEEP` |

Document processing that is triggered by an upload runs in-process too (`workers/documentProcessor.ts`); `index.ts` waits up to 5 s
on shutdown for `documentsInFlight()` to drain. Anything lost is still `processed = false` in Postgres and the next sweep picks it up.

## Why in-process is acceptable here

What a queue gave us was retries and durability across restarts. Both come from the data we already have: retries are exponential
backoff inside the job, and durability is "the backlog is a column in Postgres". If volume ever outgrows one process, the advisory
locks already make a second instance safe; a real queue is then a separate decision.

## Writing a new job

1. Put the work in a function that is **idempotent** and takes an explicit `now` (tests then run a whole year by moving the clock).
2. Wrap it in `withAdvisoryLock` with a new key in `LOCKS`.
3. Export `scheduleX()` / `stopX()`; call them from `index.ts` (start) and `gracefulShutdown` (stop).
4. Log what it did (counts), and never let an exception escape the timer callback — an unhandled rejection is logged, not fatal,
   but a thrown error inside `setInterval` code that is not awaited should be caught and logged.
5. Test it with the fake DB (see `tests/jobs/sessionExpiryJob.test.ts`).
