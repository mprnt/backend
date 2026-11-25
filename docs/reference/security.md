# Security model

What protects what, as implemented on `main`. Open weaknesses are listed at the bottom and tracked in
[known-issues.md](./known-issues.md).

## Three credentials, three threat models

| Who | Credential | Storage | Lifetime |
|---|---|---|---|
| **Customer** | `X-Session-Token`: 32 random bytes (hex), returned once at session creation | only **SHA-256** stored (`print_sessions.access_token_hash`); compared in constant time | the session (15 min + grace) |
| **Admin** | JWT access token (15 min) + opaque refresh token (7 days) | refresh token stored as SHA-256, **rotated on every use**; reuse of a spent token revokes all that user's sessions | short access, revocable refresh |
| **Printer** | `X-Printer-Id` + `X-Printer-Key` (`mprnt_pk_` + 43 chars of CSPRNG) | SHA-256 only; shown **once** at enrollment/rotation | until rotated or revoked |
| **Provisioning** | `X-Provisioning-Token` (a deployment secret) | env var | rotate by redeploying |
| **Razorpay → us** | HMAC-SHA256 of the raw body with the webhook secret | env var | — |

Why customer routes need a token: they used to rely on the session/job/document id alone, and `GET /sessions` listed every id —
so any listed id unlocked someone's documents and payments. Now every customer route requires the token for the session that
**owns** the resource (`sessionTokenForSession|Job|Order|Document`), and the platform-wide session list is super-admin only.

## Admin accounts

- Passwords: bcrypt (`BCRYPT_ROUNDS`, 12). Temporary passwords are generated, shown once, never stored or logged; `must_change_password` blocks everything except `/auth/*` until changed.
- Unknown email and wrong password return the **identical** `401` (no account enumeration).
- 5 wrong passwords lock the account for 15 minutes — **the correct password is also refused during a lock** (`423`). The lock is evaluated in SQL, not JS (a JS comparison once let a locked account in on a non-UTC host).
- Deactivate, delete, role change, permission change and suspend all revoke refresh tokens immediately. The *current* access token lives out its ≤ 15 min — the deliberate cost of stateless verification.
- Super admins can only be created from the CLI. No default account exists.
- Frontend guidance: keep the refresh token in an `httpOnly` cookie; call the API from the dashboard's server, not the browser.

## Network edge

| Control | Where | Detail |
|---|---|---|
| Security headers | `helmet()` in `app.ts` | defaults |
| CORS | `app.ts` | only origins in `CORS_ORIGIN`; others get **no** CORS headers |
| Global rate limit | `rateLimiter.ts` | `RATE_LIMIT_MAX_REQUESTS` (100) per `RATE_LIMIT_WINDOW_MS` (60 s) per IP |
| Session creation | | 10 / min / IP |
| Admin login | `routes/admin.ts` | `ADMIN_LOGIN_RATE_LIMIT_MAX` (10) / 15 min, keyed IP+email, successes not counted |
| Printer calls | | 120 / min keyed IP + printer id |
| Printer enrollment | | 5 / 15 min / IP |
| Lead form | | 5 / 15 min / IP + honeypot field |
| Real client IP | `trustedProxy.ts` | `trust proxy` is `1` (one hop: the platform edge). The admin dashboard proves itself with `X-MPrnt-Proxy-Secret` before its `X-MPrnt-Client-IP` is believed; a wrong secret is logged and ignored. Never trust `X-Forwarded-For` from arbitrary callers. |
| Body size | `app.ts` | JSON/urlencoded 10 MB; uploads 10 MB |

## Data handling

- **Documents are customer data.** Stored in S3/MinIO; downloaded by the Pi through a **pre-signed URL valid 15 minutes**; deleted when the session ends (after a paid job completes). Shop and super admins never receive document contents, thumbnails, filenames, keys or URLs — the columns are never selected.
- Payment card data never touches the backend: Razorpay Checkout runs in the customer's browser; the backend sees order/payment ids and signatures.
- Webhook, verify and refund paths are **idempotent**; refunds lock the job row; revenue is split and the job queued in the same transaction as the capture.
- **Audit log**: every admin mutation (logins, partner/staff/permission changes, pricing, billing, exports, refunds) is recorded with actor, scope, organization, IP and a JSON detail. Passwords never appear (tested). The table is **append-only at the database level** (migration 023).
- Money and history tables are protected by constraints/triggers as well as code (frozen billing rows, one refund per job, append-only price and split terms).
- Logging: Winston; request bodies are not logged. Don't add logging of tokens, keys, presigned URLs or document names.

## Secrets and the security review

Detailed threat modelling lives in [../security/](../security/): [attack-surface.md](../security/attack-surface.md), [threat-model.md](../security/threat-model.md), [security-checklist.md](../security/security-checklist.md) and [secrets.md](../security/secrets.md). Read them before changing anything on the auth, payment or storage path.

Shop **bank account numbers** are encrypted at rest with `PAYOUT_ENCRYPTION_KEY` (AES-256-GCM, `src/utils/payoutCrypto.ts`); only the last four digits are returned by the API. Back the key up and never log it.

Never commit real secrets. `.env` is git-ignored; `.env.example` holds placeholders only. Generate real values with `openssl rand -base64 48`.
In production they live in the hosting dashboard. The Pi stores its key in `/etc/mprnt/printer.env` (mode 0640) — see the
[integration contract](../platforms/raspberry-pi/INTEGRATION_CONTRACT.md#9-security-requirements-on-the-pi).
If a secret leaks: `JWT_SECRET` → rotate (signs everyone out); a printer key → `POST /admin/printers/:id/rotate-key`;
`PRINTER_PROVISIONING_TOKEN` → redeploy with a new value; Razorpay keys → rotate in Razorpay and redeploy.

## Known gaps (read before trusting this page)

1. **WebSocket subscriptions are unauthenticated.** Anyone who knows a job's UUID (random v4, shared only with that customer) can subscribe and receive its status events. Low impact — status only, no personal data — but a token check on `subscribe` would close it.
2. **The production `JWT_SECRET` guard is weak.** Only the exact string `change_this_secret` is rejected; a short or guessable secret boots fine.
3. **No MFA** for super admins.
4. **No automated dependency or secret scanning** and **no CI** on `main` — nothing runs tests or `npm audit` on a pull request.
5. The audit table's owner can still drop the protective trigger; running the app as a role with INSERT+SELECT only on `audit_logs` is the stronger control and is not set up here.

(`sessionOperationRateLimiter` — 30/min per session — exists in `rateLimiter.ts` but is not attached to any route.)
