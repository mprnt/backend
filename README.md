# MPrnt Backend

The backend API for **MPrnt**, a QR-based print kiosk system: a customer scans a QR code, uploads a document from their
phone, pays, and a Raspberry Pi connected to a printer prints it. Partners (shops, campuses) run their kiosks from an admin
dashboard; MPrnt staff run the platform from a super-admin view.

This repository is the API every other part talks to — the customer QR app, the admin dashboard, the marketing website and the
Raspberry Pi client are separate codebases.

**📚 Documentation lives in [`docs/`](./docs/README.md). New developer? Open [docs/onboarding/START_HERE.md](./docs/onboarding/START_HERE.md).**

## Run it in five minutes

Requires Node 22 (`nvm use`), Docker, npm 10+.

```bash
npm install
cp .env.example .env                    # defaults match docker-compose.yml
# add any value for PRINTER_PROVISIONING_TOKEN in .env, e.g. local-dev-token
docker compose up -d postgres minio minio-init
npm run migrate:sql -- --all            # build the schema on the new local database
npm run dev                             # http://localhost:3000   ·   Swagger: /api-docs
```

Then, in another terminal, prove the whole system works (session → payment → printer → done):

```bash
scripts/qa/smoke-flow.sh
```

Step-by-step with explanations and common snags: [docs/onboarding/LOCAL_SETUP.md](./docs/onboarding/LOCAL_SETUP.md).

## Where things are

```
src/            the API — routes → controllers → services → PostgreSQL     (docs/platforms/backend-api.md)
tests/          Jest + supertest; a fake database, so no services needed  (docs/guides/testing.md)
migrations/     numbered SQL schema history                                (docs/reference/database.md)
scripts/        operational + QA scripts, by purpose                       (scripts/README.md)
postman/        Postman collection for the customer flow + fixtures
docs/           everything else
```

## Commands

| | |
|---|---|
| `npm run dev` | API with hot reload |
| `npm test` | all tests with coverage (no database needed) |
| `npm run typecheck` · `npm run lint` · `npm run format` | static checks (lint is not yet clean on `main` — see [known issues](./docs/reference/known-issues.md)) |
| `npm run migrate:sql -- <file.sql>` | apply one numbered migration (`--all` for a new local DB) |
| `npm run create-super-admin -- <email> "<name>"` | create a platform super admin |
| `npm run build` · `npm start` | production build / run |

## The system at a glance

| Part | Guide |
|---|---|
| Backend API (this repo) | [docs/platforms/backend-api.md](./docs/platforms/backend-api.md) |
| Customer QR app | [docs/platforms/customer-qr-app.md](./docs/platforms/customer-qr-app.md) |
| QR codes & printed cards | [docs/platforms/qr-codes.md](./docs/platforms/qr-codes.md) |
| Shop admin dashboard | [docs/platforms/admin-dashboard.md](./docs/platforms/admin-dashboard.md) |
| Super admin dashboard | [docs/platforms/super-admin.md](./docs/platforms/super-admin.md) |
| Marketing website | [docs/platforms/marketing-site.md](./docs/platforms/marketing-site.md) |
| Raspberry Pi printer client | [docs/platforms/raspberry-pi/README.md](./docs/platforms/raspberry-pi/README.md) |
| How they fit together | [docs/platforms/README.md](./docs/platforms/README.md) |

## Technology

Node.js 22 · TypeScript · Express · PostgreSQL 16 (raw SQL, no ORM) · S3 / MinIO · Razorpay · `ws` WebSocket · Joi · Jest.
No Redis and no separate worker: background jobs are in-process timers coordinated by Postgres advisory locks
([docs/reference/background-jobs.md](./docs/reference/background-jobs.md)).

## Contributing

Branch → pull request → review; never push straight to `main`. See [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

MIT
