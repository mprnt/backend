# Shop admin dashboard

The dashboard a **partner's own staff** use to run their shop: see sales, check printers, manage their team.
It is the same web app and the same API as the [super admin dashboard](./super-admin.md); which one a person
gets is decided entirely by their account, never by a setting. The app is a separate codebase (`mprnt-admin` —
see [ACCESS_CHECKLIST](../onboarding/ACCESS_CHECKLIST.md)); this guide is the backend's side of the contract.

## Who is a shop admin

An `admin_users` row with an `organization_id` (their shop) and one of three roles. **Only a super admin can create
staff accounts** (`POST /admin/users`); an owner can edit, deactivate, unlock and reset passwords for their own
shop's staff but cannot add a new person.

| Role | Can do | Cannot do |
|---|---|---|
| **viewer** | read reports, sessions, pricing, revenue share, printers | change anything |
| **manager** | everything a viewer can + manage printers, **set the shop's own rates**, see staff, export CSV, read billing (also holds `jobs:cancel`, which no endpoint uses yet) | edit staff, issue refunds, read the audit log |
| **owner** | everything a manager can + edit staff, **issue refunds**, edit the shop's **contact, bank and UPI details**, read their own audit log | change the platform default price, revenue split or billing (platform only) |

Roles are presets. A super admin can grant or deny a single permission to one person on top of the role
(`PUT /admin/users/:id/permissions`); **deny always wins**, and platform-only permissions can never be granted
to shop staff. Full matrix: [roles-and-permissions.md](../reference/roles-and-permissions.md).

## Signing in

1. `POST /admin/auth/login {email, password}` → `accessToken` (15 min), `refreshToken` (7 days), `mustChangePassword`.
2. First sign-in uses a **temporary password** set by a super admin. While `mustChangePassword` is true every route
   except `/auth/*` answers `403 PASSWORD_CHANGE_REQUIRED`. Call `POST /admin/auth/change-password`, then log in again.
3. Send `Authorization: Bearer <accessToken>`. When it expires, `POST /admin/auth/refresh {refreshToken}` — the refresh
   token is **rotated on every use**; replaying a spent one revokes all of that account's sessions.
4. 5 failed sign-ins lock the account for 15 minutes (`423`, even for the right password). A super admin can
   `POST /admin/users/:id/unlock`.

The dashboard calls the API from **its own server**, not the browser, so tokens stay out of client JavaScript. That makes
every admin appear to come from one IP — which is why the backend has the `X-MPrnt-Proxy-Secret` / `X-MPrnt-Client-IP`
relay (`middleware/trustedProxy.ts`, `ADMIN_PROXY_SECRET`) so rate limits and the audit log still see the real admin.
Keep the refresh token in an `httpOnly` cookie, not `localStorage`.

## What a shop sees (and never sees)

Tenant scope comes from the token on every request; a shop admin who passes another organization's id gets `404`.

| Screen | Endpoints | Permission |
|---|---|---|
| Shop profile | `GET /admin/shop` | `reports:read` |
| Overview, charts | `GET /admin/reports/summary`, `/series`, `/kiosks` (`?period=day\|week\|month\|year` or `?from&to`, `?kioskId`) | `reports:read` |
| Needs attention | `GET /admin/attention` — paid jobs unprinted for `REFUND_CANDIDATE_MINUTES` etc. | `reports:read` |
| Sessions / jobs | `GET /admin/reports/sessions`, CSV at `/reports/sessions/export` | `sessions:read` / `export:data` |
| QR points & printers | `GET /admin/kiosks`, `GET /admin/printers`; `PATCH /admin/kiosks/:id`, `PATCH /admin/printers/:printerId`, `POST …/revoke` | `printers:read` / `printers:manage` |
| Prices that apply | `GET /admin/pricing`, `/pricing/lists`; **set the shop's own rates** with `PUT /admin/shop/pricing` | `pricing:read` / `shop:pricing:write` |
| Contact & payout details | `PUT /admin/shop/contact`, `PUT /admin/shop/payout` (bank account holder, bank, IFSC, account number, UPI ID) | `shop:profile:write` (owner) |
| Revenue share | `GET /admin/revenue-split`, `/revenue-split/summary` (only for revenue-share partners) | `split:read` |
| Invoices (Model 1) | `GET /admin/billing/contract` | `billing:read` |
| Staff | `GET/PATCH/DELETE /admin/users…`, reset password, unlock, permissions | `staff:read` / `staff:write` |
| Refund a job | `POST /admin/print-jobs/:jobId/refund {reason}` | `refunds:issue` (owner) |
| Audit log | `GET /admin/audit`, `/audit/actions` (own shop only) | `audit:read` |

**Privacy boundary.** Shop staff handle strangers' documents, so the *query layer never selects* document contents,
thumbnails, original filenames, storage keys, download URLs, customer IPs or user agents. They see job id, session
code, timestamps, kiosk, printer, page count, copies, colour/duplex, amount, payment status, outcome, error message
and duration. Super admins get no more. A new endpoint cannot leak these by forgetting a filter, because the columns
are simply not in the SQL.

### Payout details

Model 1 shops are paid into their own bank account or UPI ID, so the platform keeps them on file. A shop can be onboarded without them and add them later — the shop itself, or a super admin on its behalf (`PATCH /admin/organizations/:id/payout`). Every field is optional; a field left out is untouched, a field sent as `null` or empty is cleared. The **full account number is stored encrypted** (`PAYOUT_ENCRYPTION_KEY`) and never returned — the API shows only the last four digits, plus who last set it (`platform` or `shop`) and when. Without the key configured, saving an account number fails with `503 PAYOUT_KEY_MISSING`.

## Things shop staff ask about

- **"Today's numbers look wrong."** Days are bucketed in the shop's own timezone (`organizations.timezone`, default
  `Asia/Kolkata`). Reports read live from `print_jobs`; long ranges use `daily_stats`, rolled up every 15 minutes.
- **"A customer paid but nothing printed."** Show up under *Needs attention* once unprinted for 60 minutes (configurable).
  An owner can refund the job in full — see [payments-and-refunds.md](../reference/payments-and-refunds.md).
  A job already `printing` or `completed` cannot be refunded.
- **"A printer shows offline."** No heartbeat for `PRINTER_HEARTBEAT_TIMEOUT_SECONDS` (180 s) marks it offline; the
  fleet view highlights it after `PRINTER_OFFLINE_WARN_MINUTES` (15). See the [Pi guide](./raspberry-pi/README.md).
- **"What are we charged?"** Model 1 partners see their hardware invoice and monthly software charges; Model 2A
  partners see their revenue share. See [billing-and-revenue-share.md](../reference/billing-and-revenue-share.md).

## Where the code is

`src/routes/admin.ts` (routes and guards) · `src/services/dashboardService.ts` (reports) ·
`src/services/organizationService.ts` (what a shop may know about itself) · `src/services/adminAuthService.ts`,
`adminUserService.ts` · `src/middleware/adminAuth.ts` · `src/types/admin.ts` (permissions) ·
tests `tests/routes/shopAndPricing.test.ts`, `mustChangePassword.test.ts`, `tests/services/adminPermissions.test.ts`.
