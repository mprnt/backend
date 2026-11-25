# MPrnt documentation

MPrnt is a QR-based print kiosk system: a customer scans a QR code, uploads a document from their phone,
pays, and a Raspberry Pi attached to a printer prints it. This repository is the **backend API** that every
other part of the system talks to.

> Everything here describes the `main` branch and was checked against the running code
> (last verified 2026-11-25). If a document and the code disagree, the code wins — fix the document.
> The live API reference is Swagger: run the API and open `http://localhost:3000/api-docs`.

## New here? Read in this order

| # | Read | Time | You will know |
|---|---|---|---|
| 1 | [onboarding/START_HERE.md](./onboarding/START_HERE.md) | 15 min | The 5-day plan and what "done" looks like each day |
| 2 | [onboarding/GLOSSARY.md](./onboarding/GLOSSARY.md) | 10 min | What *partner*, *kiosk*, *QR point*, *station*, *session*, *job* mean |
| 3 | [onboarding/LOCAL_SETUP.md](./onboarding/LOCAL_SETUP.md) | 30 min | A working local API + database + storage, and one real print run through it |
| 4 | [platforms/README.md](./platforms/README.md) | 15 min | The whole system on one page and how the parts talk |
| 5 | The platform guide for the area you are working on (below) | 20 min each | Where things live and why |

## Platforms — one guide per part of the system

| Platform | Who uses it | Guide |
|---|---|---|
| **Backend API** (this repo) | everything below | [platforms/backend-api.md](./platforms/backend-api.md) |
| **Customer QR app** (scan, upload, pay) | a customer at a kiosk | [platforms/customer-qr-app.md](./platforms/customer-qr-app.md) |
| **QR codes & stands** (generating the printed codes) | MPrnt staff, partners | [platforms/qr-codes.md](./platforms/qr-codes.md) |
| **Shop admin dashboard** | a partner's owner / manager / viewer | [platforms/admin-dashboard.md](./platforms/admin-dashboard.md) |
| **Super admin dashboard** | MPrnt staff running the platform | [platforms/super-admin.md](./platforms/super-admin.md) |
| **Marketing website** | prospective partners | [platforms/marketing-site.md](./platforms/marketing-site.md) |
| **Raspberry Pi printer client** | the device at the kiosk | [platforms/raspberry-pi/README.md](./platforms/raspberry-pi/README.md) |

## Reference — look things up

| Topic | File |
|---|---|
| Every HTTP endpoint, who may call it | [reference/api-endpoints.md](./reference/api-endpoints.md) |
| Tables, the two baselines + numbered migrations, how to change the schema | [reference/database.md](./reference/database.md) |
| Every environment variable | [reference/environment-variables.md](./reference/environment-variables.md) |
| Session → job → queue → printer state machines | [reference/print-job-lifecycle.md](./reference/print-job-lifecycle.md) |
| Razorpay, mock payments, webhooks, refunds | [reference/payments-and-refunds.md](./reference/payments-and-refunds.md) |
| Business models, Model 1 billing, revenue share | [reference/billing-and-revenue-share.md](./reference/billing-and-revenue-share.md) |
| The partner onboarding wizard | [reference/partner-onboarding.md](./reference/partner-onboarding.md) |
| Roles, permissions, tenant isolation | [reference/roles-and-permissions.md](./reference/roles-and-permissions.md) |
| Timers that run inside the API | [reference/background-jobs.md](./reference/background-jobs.md) |
| Auth, secrets, rate limits, known gaps | [reference/security.md](./reference/security.md) |
| Threat model, attack surface, secrets handling, security checklist | [security/](./security/threat-model.md) — [attack-surface](./security/attack-surface.md) · [secrets](./security/secrets.md) · [checklist](./security/security-checklist.md) |
| Everything not yet resolved (read before picking a task) | [reference/known-issues.md](./reference/known-issues.md) |
| Admin API detail (staff, reports, pricing, audit) | [reference/admin-api.md](./reference/admin-api.md) |

## Guides — how to do things

| Task | File |
|---|---|
| Run and write tests | [guides/testing.md](./guides/testing.md) |
| Deploy, migrate production, roll back | [guides/deployment.md](./guides/deployment.md) |
| Something is broken | [guides/troubleshooting.md](./guides/troubleshooting.md) |
| Branches, commits, pull requests | [../CONTRIBUTING.md](../CONTRIBUTING.md) |

## Repository map

```
mprnt-backend/
├── src/            the API (see platforms/backend-api.md)
├── tests/          Jest tests — routes/, services/, jobs/, config/ (no real database needed)
├── migrations/     SQL schema history: numbered .sql files (+ TypeScript baseline files, see reference/database.md)
├── scripts/        operational scripts, grouped by purpose (scripts/README.md); scripts/ops = one-off prod cleanups, do not run
├── postman/        Postman collection for the customer flow, plus upload fixtures
├── docs/           you are here
├── Dockerfile · docker-compose.yml · docker-compose.minimal.yml
└── .env.example    copy to .env
```

`docs/archive/` holds superseded design documents. **Do not learn the system from them.**

## Keeping docs honest

- Changed an endpoint? Update `reference/api-endpoints.md` in the same pull request (and the Swagger comment above the route).
- Added an env var? Add it to `.env.example` **and** `reference/environment-variables.md`.
- Added a migration? Add it to the table in `reference/database.md`.
- A doc you read was wrong? Fixing it counts as real work — it is a good first pull request.
