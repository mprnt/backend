# Contributing

Short rules, so reviews stay about the code. New to the project? Do [docs/onboarding/START_HERE.md](./docs/onboarding/START_HERE.md) first.

## Workflow

1. **Branch from `main`** — never commit to `main` directly. Name it `<type>/<short-description>`:
   `feat/…`, `fix/…`, `chore/…`, `docs/…`, `hotfix/…` (this is what the existing branches use).
2. **Keep it small** — one idea per pull request.
3. Make the change **with tests** (see [docs/guides/testing.md](./docs/guides/testing.md)).
4. Before pushing: `npm test && npm run typecheck`, and lint the files you changed: `npx eslint <files>`.
5. **Open a pull request** into `main`. Say *what* and *why*, how you tested it, and flag anything that touches **money, permissions or migrations**.
6. Address review comments by pushing more commits; the reviewer merges.

## Commit messages

Conventional commits, lower-case, imperative, as in the history:

```
feat: add print window expiration handling and related validation
fix: refuse a refund for a job that is already printing
docs: explain the two migration systems
chore: remove dead scripts
```

Scope is optional (`feat(onboarding): …`). Explain *why* in the body when it isn't obvious.

## Checks that run on your machine

The pre-commit hook (husky) runs `eslint --fix` and `prettier --write` on **staged `.ts` files only**. The repository is not yet lint-clean
([known issues #13](./docs/reference/known-issues.md)), so a commit that touches an affected file is blocked until *that file* is clean. Fix the file —
usually by giving `db.query<Row>(…)` a row type — rather than bypassing the hook (`--no-verify`). There is **no CI yet**: you are the check.

## Rules that protect money and data

- **Migrations:** a new numbered file in `migrations/`, additive and idempotent, never an edit to one that has run — [docs/reference/database.md](./docs/reference/database.md#changing-the-schema-the-procedure).
- **Money paths** (`paymentService`, `refundService`, billing, revenue split): add the failure cases (double submit, wrong amount, already refunded). These get a second reviewer.
- **Permissions:** a new admin route declares its guard explicitly; a new permission is added to `types/admin.ts` with a test — [docs/reference/roles-and-permissions.md](./docs/reference/roles-and-permissions.md).
- **Tenant isolation:** shop-facing queries take the organization as a required parameter; never read it from a request field.
- **Secrets:** never commit keys, tokens, `.env` or customer data — not even test keys. Don't log tokens, keys, pre-signed URLs or filenames.
- **Production:** don't point scripts at it from a feature branch. Scripts marked *local only* refuse remote databases; leave that guard alone.
- **Docs travel with code:** changed an endpoint, env var or migration? Update the matching file in `docs/` in the same PR ([docs/README.md](./docs/README.md#keeping-docs-honest)).

## Style

TypeScript strict mode, Prettier formatting (`npm run format`), ESLint. Prefer explicit row types over `any`. Throw `AppError(message, status, 'CODE')` for expected failures.
Compare and format timestamps in SQL, not JavaScript. Write comments that explain **why** — most of this codebase's best documentation is the comment at the top of a service or migration.

## Getting help

Read [docs/guides/troubleshooting.md](./docs/guides/troubleshooting.md) and [docs/reference/known-issues.md](./docs/reference/known-issues.md) first; then ask, with the request, the response and the relevant log lines (no secrets).
