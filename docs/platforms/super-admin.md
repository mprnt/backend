# Super admin dashboard

The view MPrnt's own staff use to run the **whole platform**: onboard partners, set prices, manage hardware, watch
revenue across every shop, handle billing. Same web app (`mprnt-admin`) and same API as the
[shop dashboard](./admin-dashboard.md); a super admin is just an account with no organization and the
`super_admin` role.

> **Why this account is special.** It can change every shop's pricing and read every shop's revenue. So it is the
> one account that **cannot be created over HTTP**.

## Creating the first super admin

There is no bootstrap endpoint and no default account. Someone with access to the database creates it:

```bash
npm run create-super-admin -- you@example.com "Your Name"
```

It generates a password, prints it **once**, and forces a change at first sign-in. Re-running for an existing address
resets that account's password instead of creating a duplicate. The script uses whatever database `DATABASE_URL`
points at — check it first when you mean production. (`scripts/` is excluded from the Docker/Railway image, so this
runs from a developer machine pointed at the target database.) Source: `scripts/admin/create-super-admin.ts`.

## What a super admin can do that a shop cannot

| Area | What | Endpoints (all `/admin/…`) |
|---|---|---|
| **Partners** | create, edit, suspend/reactivate, soft-delete a partner (organization) | `POST/GET/PATCH/DELETE /organizations…`, `POST /organizations/:id/status` |
| **Onboarding wizard** | list and resume drafts, save a draft as they go, upload GST/agreement documents, complete into a real partner in one transaction | `/onboarding/drafts…`, `/organizations/:id/documents…` — [partner-onboarding.md](../reference/partner-onboarding.md) |
| **Staff** | create shop staff (the only role that can), set role, grant/deny single permissions | `POST /users`, `PUT /users/:id/permissions` |
| **QR points** | create a kiosk, attach it to a partner | `POST /kiosks`, `POST /organizations/:id/kiosks` |
| **Printers** | enroll a Pi without curl, rotate its key, revoke it, mark it as an MPrnt station | `POST /printers/enroll`, `…/rotate-key`, `…/revoke`, `PATCH /printers/:printerId` |
| **Pricing** | publish rates for the platform, a partner, or one QR point (append-only; newest effective row wins). A shop's owner/manager can also set that shop's own rates | `GET/POST /pricing/lists` |
| **Payout details** | set a shop's bank/UPI on its behalf when the shop has not | `PATCH /organizations/:id/payout` |
| **Physical outcome** | after a job is final, inspect the printed output and record what actually came out (separate from the job's status) | `GET/POST /print-jobs/:jobId/physical-outcome` |
| **Revenue share** | set the partner's % (Model 2 · Option A), platform default or per QR point | `GET/POST /revenue-split` |
| **Billing (Model 1)** | list plans, set a plan, record a hardware sale, mark go-live, mark a charge paid or waived | `/billing/plans`, `/billing/contract(s)`, `/billing/contract/go-live`, `/billing/charges/:id/settle` |
| **Platform reports** | per-partner comparison, like-for-like period-over-period | `GET /reports/organizations`; the shop endpoints accept `?organizationId=` |
| **Leads** | contact-form submissions from the marketing site | `GET /leads` — [marketing-site.md](./marketing-site.md) |
| **Queue health** | queue depth and printer states across all shops | `GET /queue/status` |
| **Audit** | everything, including platform-scope entries (`audit:read_all`) | `GET /audit` |
| **Refunds** | any job in any shop | `POST /print-jobs/:jobId/refund` |

Every one of these writes an audit row. Entries record `actor_scope` (`platform` or `shop`) *at write time*, so a
super admin publishing a price for a shop does not show up — with their email and IP — in that shop's own log.

## A partner's life, from the super admin's chair

1. **Onboard**: fill the wizard → completing it creates the partner, its commercial terms, its first QR point,
   its owner login (temporary password, shown once) and its documents, atomically.
2. **Hardware**: create more QR points if needed; enroll each Pi ([ENROLLMENT_AND_CUTOVER.md](./raspberry-pi/ENROLLMENT_AND_CUTOVER.md))
   and attach it to a QR point.
3. **Price**: publish a price list (or let the platform default apply).
4. **Go live**: print the QR cards ([qr-codes.md](./qr-codes.md)); for Model 1 mark go-live, which starts the
   subscription clock.
5. **Run**: watch *Needs attention*, printers, per-partner revenue; settle charges; issue refunds.
6. **Off-board**: suspend (staff are signed out immediately and cannot sign in) or soft-delete (refused with `409`
   while kiosks are still attached).

## Safety rails worth knowing

- Platform-scope permissions (`orgs:*`, `pricing:write`, `split:write`, `billing:write`, `platform:reports`,
  `audit:read_all`) can never be granted to shop staff, even by a per-user override.
- `audit_logs` is **append-only at the database level** (migration 023): UPDATE, DELETE and TRUNCATE are refused.
- Money rules are enforced by database triggers as well as code (billing contracts and charges freeze after creation).
- MFA is **not** implemented for super admins — recommended before this account holds real revenue
  ([known-issues.md](../reference/known-issues.md)).

## Where the code is

`src/routes/admin.ts` · `src/services/organizationService.ts`, `fleetService.ts`, `platformService.ts`,
`billingService.ts`, `revenueSplitService.ts`, `onboardingService.ts`, `leadService.ts`, `auditService.ts` ·
`scripts/admin/create-super-admin.ts` · tests `tests/routes/billing.test.ts`, `revenueSplit.test.ts`,
`onboarding.test.ts`, `leadsAndRefunds.test.ts`.
