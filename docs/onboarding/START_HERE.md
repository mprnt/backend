# Start here — your first week

Welcome. This is a small, real, revenue-handling backend. The goal of week one is **not** to learn every file — it is to
be able to run the whole system on your laptop, explain a print job from QR scan to paper, and ship one small, reviewed pull request.

**Ground rules**

- Read the doc for a day *before* you touch code that day. They are short on purpose.
- If a doc is wrong or confusing, that is a finding, not your fault — fix it (a docs PR is a perfectly good first PR).
- Ask early. A question that saves you an hour is cheap; a guess that touches money is not.
- Work on a branch, open a pull request, never push straight to `main` — see [CONTRIBUTING.md](../../CONTRIBUTING.md).
- **Never** point scripts at production. Anything that says "local only" refuses non-local databases for a reason.

## The map

You are working on the **backend API**. Five other things talk to it; you do not need their code this week, only the contract.

```
customer phone → [QR app] ─┐
shop / super admin → [admin dashboard] ─┤
website visitor → [marketing site] ─┼──►  BACKEND (this repo)  ──► PostgreSQL · S3/MinIO · Razorpay
Raspberry Pi + printer ────┘
```

Full picture: [platforms/README.md](../platforms/README.md).

## Day 1 — run it, see it work

**Read** (45 min): [../README.md](../README.md) → [GLOSSARY.md](./GLOSSARY.md) → [../platforms/README.md](../platforms/README.md).
**Do** (2–3 h): follow [LOCAL_SETUP.md](./LOCAL_SETUP.md) to the end, including `scripts/qa/smoke-flow.sh`.
**Done when** you can run one print job through your own machine and point at each step in the smoke-test output.
**Check yourself:** What is the `X-Session-Token` for? Why does the Pi *poll* instead of the backend calling it?

## Day 2 — the customer flow

**Read:** [../platforms/customer-qr-app.md](../platforms/customer-qr-app.md), [../reference/print-job-lifecycle.md](../reference/print-job-lifecycle.md),
[../reference/payments-and-refunds.md](../reference/payments-and-refunds.md), [../platforms/qr-codes.md](../platforms/qr-codes.md).
**Do:** read the code in this order — `src/routes/sessions.ts` → `src/services/sessionService.ts` → `src/routes/printJobs.ts` →
`src/services/printJobService.ts` → `src/services/paymentService.ts` (`captureOrder`). Run `npx jest tests/services/paymentService.test.ts` and read the test names as a spec.
Generate a QR card with `scripts/qr/generate-qr-codes.ts` and open the SVG.
**Done when** you can explain what happens when Razorpay's webhook and the customer's `verify` call arrive at the same time, and why that is safe.

## Day 3 — the admin side

**Read:** [../platforms/admin-dashboard.md](../platforms/admin-dashboard.md), [../platforms/super-admin.md](../platforms/super-admin.md),
[../reference/roles-and-permissions.md](../reference/roles-and-permissions.md), [../reference/security.md](../reference/security.md) and the deeper [../security/](../security/threat-model.md) set.
**Do:** create a super admin locally, sign in with curl (it forces a password change — see what `403 PASSWORD_CHANGE_REQUIRED` looks like), seed the four test
partners (`scripts/seed/seed-test-partners.ts`) and hit `/admin/reports/summary`, `/admin/attention`, `/admin/printers` as the super admin. Open Swagger at `/api-docs`.
Read `src/routes/admin.ts` top to bottom — notice how every route declares its guard.
**Done when** you can say, for any admin endpoint, who may call it and how a shop is kept from seeing another shop's data.

## Day 4 — printers, queue, and the money rules

**Read:** [../platforms/raspberry-pi/README.md](../platforms/raspberry-pi/README.md) and its [INTEGRATION_CONTRACT.md](../platforms/raspberry-pi/INTEGRATION_CONTRACT.md),
[../reference/background-jobs.md](../reference/background-jobs.md), [../reference/billing-and-revenue-share.md](../reference/billing-and-revenue-share.md),
[../reference/partner-onboarding.md](../reference/partner-onboarding.md), [../reference/database.md](../reference/database.md).
**Do:** read `src/services/queueService.ts` (`pollQueue`, `updateJobStatus`, `reclaimExpiredLeases`) and its tests. In the smoke flow, make a printer report `failed`
instead of `completed` and watch the job return to `queued`. Skim two or three numbered migrations in `migrations/` — they explain *why*, not just *what*.
**Done when** you can explain leases, retries and what happens when a Pi dies mid-print.

## Day 5 — your first pull request

**Read:** [../../CONTRIBUTING.md](../../CONTRIBUTING.md), [../guides/testing.md](../guides/testing.md), [../reference/known-issues.md](../reference/known-issues.md).
**Do:** pick **one** starter task below with your reviewer, branch, change, add a test, open the PR, and respond to review.
**Done when** the PR is merged — or you have a reviewed PR you understand every line of.

### Starter tasks (all verified real, ordered easiest → hardest)

| Task | Where | Why it's a good first change |
|---|---|---|
| **A. Fix a doc** you found wrong or unclear this week | `docs/` | zero risk; the best way to prove you understood it |
| **B. Customer upload > 10 MB returns 500, should be 413** ([known-issues #1](../reference/known-issues.md)) | `src/routes/documents.ts`, `src/middleware/upload*.ts`, `src/middleware/errorHandler.ts` | small, real bug, needs a route test |
| **C. Add a CI workflow** running `npm ci`, `npm run typecheck`, `npm test` ([#14](../reference/known-issues.md)) | `.github/workflows/` | no database needed; every future PR benefits |
| **D. Make one file lint-clean** by typing its `db.query<Row>(…)` results ([#13](../reference/known-issues.md)) | any file from `npx eslint src --ext .ts` | teaches the data layer; behaviour must not change |
| **E. Remove the dead code and env vars** ([#4](../reference/known-issues.md), [#6](../reference/known-issues.md)) | `src/middleware/rateLimiter.ts`, `src/config/environment.ts` | needs care; check nothing reads them |
| **F. Decide `jobs:cancel`** ([#3](../reference/known-issues.md)) — build the endpoint with a refund-aware rule, or remove the permission | `src/routes/admin.ts`, `src/types/admin.ts` | touches money rules — pair with your reviewer |

## Working agreement (so we are never surprised)

- **Money, permissions and migrations are reviewed twice.** If your change touches `paymentService`, `refundService`, billing, revenue split, `types/admin.ts`
  or anything in `migrations/`, say so in the PR title.
- **Tests with every behaviour change.** `npm test` must stay green (it needs no database).
- **Small PRs.** One idea per pull request.
- **No secrets in git, chat or logs.** Not even test keys. See [security.md](../reference/security.md#secrets-and-the-security-review).
- **Lint:** the pre-commit hook lints only the files you stage; many existing files have lint errors that will block a commit that touches them
  ([known-issues #13](../reference/known-issues.md)). Ask before disabling rules; fixing a file you touch is welcome.

## Where to look when you're stuck

| Symptom | Go to |
|---|---|
| Something doesn't start / a request fails | [../guides/troubleshooting.md](../guides/troubleshooting.md) |
| "What does this endpoint need?" | `http://localhost:3000/api-docs` or [../reference/api-endpoints.md](../reference/api-endpoints.md) |
| "Why is it built this way?" | the comments at the top of the service, and the header of the numbered migration — they were written to explain *why* |
| "Is this a known problem?" | [../reference/known-issues.md](../reference/known-issues.md) |
| "I need access to X" | [ACCESS_CHECKLIST.md](./ACCESS_CHECKLIST.md) |
