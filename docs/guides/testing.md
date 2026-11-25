# Testing

```bash
npm test                              # all suites, with coverage (jest --coverage)
npx jest tests/services/queueService.test.ts      # one file
npx jest -t "refund"                  # tests whose name matches
npm run test:watch
npm run typecheck                     # tsc --noEmit (src only)
```

**Baseline on `main`: 32 suites, 403 tests pass (24 more are skipped — the real-database suite below) — and none needs Postgres, MinIO or Razorpay.**
**You do need a `.env`**: `cp .env.example .env` first, or `razorpayOrderTags.test.ts` fails with "Razorpay API credentials not configured" (it builds a real Razorpay client from the placeholder keys). Any other red on a clean checkout is a bug in the repo.

## How tests are built here

Jest + `ts-jest` + `supertest`, `roots: [src, tests]`, files named `*.test.ts` under `tests/`:

```
tests/
├── routes/      HTTP-level: supertest against the real Express `app`; checks status codes, auth, validation, response shape
├── services/    unit-level: one service class with a faked database
├── jobs/        background-job logic (sessionExpiryJob)
├── config/      environment parsing and the production boot checks
├── helpers/     fakeDb.ts and http.ts — read these first
└── setup.ts     (empty global hooks)
```

### The fake database (`tests/helpers/fakeDb.ts`)

Tests do `jest.mock('../../src/config/database')` and script the answers. A **rule** is `[sqlFragment, rows | (params) => rows]`;
the first rule whose fragment appears in the executed SQL answers, unmatched statements return no rows, and **every statement and its
parameters are recorded** so you can assert on what was written.

```ts
const db = useScriptedDb([
  ['INSERT INTO leads', [{ id: 'lead-1', created_at: new Date() }]],
]);
const res = await request(app).post('/api/v1/public/leads').send({ name, email, message });
expect(res.status).toBe(201);
expect(db.sqlFor('INSERT INTO leads')[0].params[0]).toBe(name);   // what was actually stored
```

Helpers in `tests/helpers/http.ts`: `useScriptedDb(rules)`, `sessionRule(token)` (makes a session token valid), `adminToken({role, org, perms})`
(a signed admin JWT), `sha256`. For a customer route, supply `sessionRule(token)` and send `X-Session-Token`; for an admin route send
`Authorization: Bearer ${adminToken(...)}`.

**Mock the edges, not the logic:** Razorpay, S3 storage and the WebSocket are `jest.mock`ed in the suites that touch them
(`razorpayService`, `storageService`, `websocketService`). Services accept their collaborators in the constructor
(`new RefundService(db, gateway)`, `new OnboardingService(db, store)`) precisely so tests can inject fakes.

### What good tests look like in this repo

- **Name the rule, not the function:** `'409 ORDER_NOT_FAILABLE for a captured order'`, `'refuses a file over 5 MB and an empty file'`. The names read as a spec.
- **Assert the SQL was *not* run** when a request is rejected (auth, validation, tenant) — that is the point of recording statements.
- **Time:** services that depend on dates take an explicit `now`; tests pass fixed dates (billing runs a whole year this way).
- **Rate limiters share state** across tests in one file (one IP): e.g. the lead tests rely on the 5-per-15-minutes limit and their order is part of what they check. Keep that in mind when adding to a route test.
- Don't hide a failing test with `.skip`. Fix it, or delete it and say why in the PR.

## Real-database integration tests (opt-in)

`tests/integration/printDeadline.integration.test.ts` exercises the print deadline, printer release, physical outcome and evidence against a real Postgres. It is **skipped unless `TEST_DATABASE_URL` is set**, and refuses any database whose name does not contain `test`:

```bash
# schema must be migrated first: a baseline (init-db.sql or migrations/*.ts) then the numbered .sql files
TEST_DATABASE_URL=postgresql://mprnt_user:mprnt_password@localhost:5432/mprnt_test npx jest tests/integration --coverage=false
```

## What the unit tests cannot prove

The fake never executes SQL, so it cannot catch a typo in a query, a bad cast, or a migration that doesn't apply. Two real-database aids exist.
**Run them only against a local database** (they refuse otherwise):

| What | Command | Proves |
|---|---|---|
| Database guards (triggers/constraints) | `docker exec -i mprnt-postgres psql -U mprnt_user -d mprnt < scripts/db/billing-db-guards.sql` (and `audit-db-guards.sql`) | every line prints `PASS` (33 billing, 4 audit); the database itself refuses frozen-amount edits, double payments, audit rewrites. Runs inside a rolled-back transaction. **Billing guards need a super admin `qa-super@mprnt.test` to exist** (`npm run create-super-admin -- qa-super@mprnt.test "QA Super"`) — without it three checks fail for the wrong reason. |
| Billing, a simulated year | `npx ts-node --transpile-only scripts/qa/billing-scenarios.ts` | go-live, free months, catch-up after downtime, overdue, settle/waive against the real schema |
| Onboarding, end to end | `npx ts-node --transpile-only scripts/qa/onboarding-scenarios.ts` | the wizard, completion transaction, sweep, with real Postgres + MinIO |
| Whole print flow over HTTP | `scripts/qa/smoke-flow.sh` | API + DB + storage + queue protocol |
| Permission matrix over HTTP | `scripts/qa/billing-smoke.py` (needs `SMOKE_SUPER_PW`, `SMOKE_SHOP_PW`; records a sale for Shop 1) | real sign-in as super admin and shop owner |

When you change a **migration**, rebuild a database from scratch (`docker compose down -v`, up, `npm run migrate:sql -- --all`) and also apply your
new file to a database already at the previous number.

## Before you open a pull request

```bash
npm test && npm run typecheck
npx eslint <the files you changed>      # the repo-wide lint is not clean yet (known-issues #13); your files should be
```

New endpoint? Route test (401/403 without credentials, 400 on bad input, 200 happy path) + a service test for any logic.
Touched money? Add the failure cases (double submit, wrong amount, already refunded) — those are the ones that cost real rupees.
