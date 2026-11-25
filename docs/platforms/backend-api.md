# Backend API (this repository)

A single Node.js / TypeScript / Express service. One process serves the REST API, the WebSocket, and all
background timers. State lives in **PostgreSQL** (data) and **S3 / MinIO** (uploaded documents). There is no
Redis, no queue server and no separate worker — see [background jobs](../reference/background-jobs.md).

| | |
|---|---|
| Runtime | Node 22 (`.nvmrc`; `engines` allows ≥ 20), TypeScript 5, Express 4 |
| Data | PostgreSQL 16 via `pg` (raw SQL, no ORM) |
| Files | AWS S3 or MinIO via `@aws-sdk/client-s3` |
| Payments | Razorpay REST API (no SDK), with a built-in mock for local dev |
| Realtime | `ws` WebSocket on the same HTTP port |
| Validation | Joi |
| Tests | Jest + supertest, database faked — no Postgres needed to run them |
| Docs | Swagger UI at `/api-docs`, JSON at `/api-docs.json` |
| Hosting | Docker image (`Dockerfile`); production is deployed on Railway — see [deployment](../guides/deployment.md) |

## Folder map

```
src/
├── index.ts          starts the server, WebSocket, background timers; graceful shutdown
├── app.ts            builds the Express app: middleware order, route mounting, /health
├── config/
│   ├── environment.ts   ALL env vars are read here, once. Production start-up checks live here.
│   ├── database.ts      the pg pool (`db.query`, `db.transaction`)
│   └── swagger.ts       OpenAPI setup; scans the @swagger comments above each route
├── routes/           URL → middleware → controller. Also the Swagger comments.
├── controllers/      read the request, call a service, shape the response. No SQL.
├── services/         business logic and SQL. This is where almost every change happens.
├── validators/       Joi schemas, one file per area
├── middleware/       auth (admin / printer / session), rate limits, validation, upload, errors
├── jobs/             timers: session expiry, printer reaper, billing, onboarding sweep, …
├── workers/          documentProcessor — page counts / thumbnails for uploaded files
├── types/            shared TypeScript types (admin roles & permissions live in types/admin.ts)
└── utils/            logger, AppError, crypto helpers, advisory locks, temp-password generator
```

The layering rule: **routes → controllers → services → database**. A route never touches SQL; a service never
touches `req`/`res`. Keep it that way and the tests stay easy to write.

## What happens to a request

`app.ts` applies middleware in this order — the order matters:

1. `helmet` — security headers
2. `cors` — only origins in `CORS_ORIGIN` get CORS headers
3. `trustedProxy` — if the admin dashboard presents the shared secret, believe its relayed client IP
4. `globalRateLimiter` — per-IP limit (needs step 3 first so limits key on the real admin, not the dashboard server)
5. `express.json` (10 MB) — keeps the **raw bytes** of `/payment/webhook`, because Razorpay signs them
6. `compression`, request logging (`morgan` → Winston)
7. the route's own middleware → controller → service
8. `notFoundHandler`, then `errorHandler` — turns `AppError` into `{ "status": "error", "message", "code?" }`

Responses are `{ "status": "success", "message?", "data": … }` or `{ "status": "error", "message": …, "code?": … }`.
Throw `new AppError(message, httpStatus, 'MACHINE_CODE')` from a service; never build error responses by hand.

## Route files that are easy to confuse

| You want… | Look in | Mounted at |
|---|---|---|
| Create / read / cancel a **session** | `routes/sessions.ts` | `/sessions` |
| **Upload** a document into a session | `routes/documents.ts` | `/sessions/:sessionId/documents` |
| **Read / preview / download / delete** one document by its id | `routes/documentRoutes.ts` | `/documents/:documentId` |
| Create a **print job** for a session | `routes/printJobs.ts` → `sessionPrintJobRoutes` | `/sessions/:sessionId/print-jobs` |
| Read a job / change its settings | `routes/printJobs.ts` → `router` | `/print-jobs/:jobId` |
| **Payments** | `routes/payment.ts` | `/print-jobs/:jobId/payment…`, `/payment/…` |
| The Pi's endpoints, and the customer's job-status poll | `routes/queue.ts` | `/queue` |
| Everything an admin does | `routes/admin.ts` (the biggest file) | `/admin` |
| Website forms and public pricing | `routes/public.ts` | `/public` |
| Dev-only helpers (blocked in production) | `routes/setup.ts` | `/setup` |

Same trap in middleware: `middleware/upload.ts` is the multer instance (10 MB, PDF/PNG/JPEG, memory storage);
`middleware/uploadDocument.ts` wraps it to turn multer errors into clean 4xx (used by admin onboarding uploads);
`middleware/validate.ts` is the generic Joi validator used by routes; `middleware/validation.ts` holds older
document-specific validators.

## Services, grouped

| Area | Services |
|---|---|
| Customer flow | `sessionService`, `sessionAccessService`, `documentService`, `storageService`, `printJobService`, `pricingService`, `paymentService`, `razorpayService`, `refundService` |
| Printers / queue | `queueService`, `printerAuthService`, `fleetService` (kiosk & printer management from the dashboard) |
| Admin & tenancy | `adminAuthService`, `adminUserService`, `organizationService` (what a *shop* may see of itself), `auditService` |
| Reporting | `dashboardService` (shop & platform dashboards), `platformService` (period-over-period, per-shop) |
| Money (platform) | `billingService` + `billingSchedule` (Model 1), `revenueSplitService` (Model 2A) |
| Onboarding | `onboardingService` (draft → partner) + `onboardingRules` (pure validation) |
| Misc | `leadService` (website leads), `cacheService` (in-process, document previews), `websocketService` |

## Conventions worth knowing before you write code

- **Tenant scope is a parameter, not a filter you can forget.** Dashboard queries take the caller's organization
  and apply it in SQL. A shop admin asking for another shop's id gets `404` (and the attempt is logged).
- **Timestamps are compared and formatted in SQL, not JavaScript.** Node reads `timestamp without time zone` in
  the host's zone, which silently shifts values. Three production-class bugs came from this; the rule is in
  [admin-api.md §7](../reference/admin-api.md).
- **Money is `NUMERIC` in Postgres, and splits are computed there** (partner share + MPrnt share must re-add to the sale).
- **Secrets are never stored in plaintext** — passwords (bcrypt), refresh tokens, session tokens and printer keys
  are stored as hashes; the plaintext is shown once.
- **Anything that moves money or changes access writes an audit row** (`auditService`). The table is append-only.
- Prefer a database constraint **and** a service check for money rules; the database is the last line of defence.

## Recipe: add an endpoint

1. **Validator** — add a Joi schema in `src/validators/`.
2. **Service** — add a method with the logic and SQL. Throw `AppError` for expected failures.
3. **Controller** — a thin method that calls the service and returns `{ status: 'success', data }`.
4. **Route** — wire it in `src/routes/<area>.ts` with the right guard
   (`sessionTokenFor…`, `authenticatePrinter`, or `authenticateAdmin` + `requirePasswordChanged` +
   `requirePermission(...)`), and add a `@swagger` comment.
5. **Test** — a route test in `tests/routes/` (auth + validation + happy path) and a service test if there is logic.
6. **Docs** — add it to [api-endpoints.md](../reference/api-endpoints.md).
7. **Schema change?** Add the next numbered file in `migrations/` — see [database.md](../reference/database.md).

Admin endpoints additionally need a permission name in `src/types/admin.ts` and a decision about which roles get it
([roles-and-permissions.md](../reference/roles-and-permissions.md)).

## Start-up and shutdown

`index.ts` listens on `0.0.0.0:$PORT`, attaches the WebSocket at `WS_PATH`, then starts six timers
(session expiry, document sweep, printer reaper, daily stats, billing, onboarding sweep). In production
`config/environment.ts` **refuses to boot** without `JWT_SECRET`, `PRINTER_PROVISIONING_TOKEN`, a live Razorpay key
(or a test key with `ALLOW_TEST_PAYMENTS=true`), `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET`.
On `SIGTERM`/`SIGINT` it stops the timers, finishes in-flight requests, lets running document jobs drain
(≤ 5 s), closes the database pool, and hard-exits after 10 s if anything hangs.

Health: `GET /health` (process up) and `GET /health/ready` (database answers within 2 s — use this for uptime monitoring).
