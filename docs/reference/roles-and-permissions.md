# Roles, permissions and tenant isolation

Source of truth: `src/types/admin.ts` (`PERMISSIONS`, `ROLE_PERMISSIONS`, `resolvePermissions`). Guards:
`src/middleware/adminAuth.ts` (`authenticateAdmin`, `requirePasswordChanged`, `requireSuperAdmin`, `requirePermission`).
This table is generated from that file — if they disagree, the file wins.

## Roles

| Role | Scope | Created by |
|---|---|---|
| `viewer` | one shop | super admin |
| `manager` | one shop | super admin |
| `owner` | one shop | super admin, or the onboarding wizard |
| `super_admin` | whole platform (`organization_id` is NULL) | **CLI only** (`npm run create-super-admin`) |

Assignable over HTTP: `owner`, `manager`, `viewer` (`ASSIGNABLE_ROLES`). Never `super_admin`.

## Permission matrix (role defaults)

| Permission | viewer | manager | owner | super |
|---|:-:|:-:|:-:|:-:|
| `reports:read` — dashboards, attention list, shop profile | ✅ | ✅ | ✅ | ✅ |
| `sessions:read` — session / job list | ✅ | ✅ | ✅ | ✅ |
| `pricing:read` | ✅ | ✅ | ✅ | ✅ |
| `split:read` — own revenue share | ✅ | ✅ | ✅ | ✅ |
| `printers:read` — kiosks and printers | ✅ | ✅ | ✅ | ✅ |
| `printers:manage` — edit kiosks/printers, revoke a printer | | ✅ | ✅ | ✅ |
| `jobs:cancel` — *defined; no endpoint checks it yet* | | ✅ | ✅ | ✅ |
| `shop:pricing:write` — the shop sets **its own** per-page rates | | ✅ | ✅ | ✅ |
| `staff:read` | | ✅ | ✅ | ✅ |
| `export:data` — CSV export | | ✅ | ✅ | ✅ |
| `billing:read` — own Model 1 invoices | | ✅ | ✅ | ✅ |
| `staff:write` — edit/deactivate/reset/unlock/permissions of own staff | | | ✅ | ✅ |
| `shop:profile:write` — the shop's own contact details, bank account and UPI ID (where the shop is paid) | | | ✅ | ✅ |
| `refunds:issue` | | | ✅ | ✅ |
| `audit:read` — own shop's audit log | | | ✅ | ✅ |
| `orgs:read`, `orgs:write` — partners, onboarding, documents | | | | ✅ |
| `pricing:write` — the **platform's** default rate | | | | ✅ |
| `split:write` | | | | ✅ |
| `billing:write` | | | | ✅ |
| `platform:reports` — cross-partner reports | | | | ✅ |
| `audit:read_all` — everyone's audit log | | | | ✅ |

Some routes additionally call `requireSuperAdmin` *and* a permission (e.g. publishing prices needs both) because the
route takes an `organizationId` from the body and a permission alone would not stop a shop reaching another shop.

## Per-user overrides

`PUT /admin/users/:id/permissions` grants or denies **one** permission to **one** person on top of their role
(`admin_permission_overrides`). Rules (`resolvePermissions`):

1. start from the role's defaults;
2. add every `grant`;
3. remove every `deny` — **deny always wins**, over the role and over a grant;
4. platform-scope permissions (`orgs:*`, `pricing:write`, `split:write`, `billing:write`, `platform:reports`, `audit:read_all`) can **never**
   be granted to shop staff.

The access token carries the resolved permission set, so a change takes effect when the user's token is next refreshed
(changing a role or a permission also revokes their refresh tokens, so that is within minutes).

## Tenant isolation

- The caller's organization comes **from the token** (`resolveTenant`), never from a request field a shop can set.
  A super admin may pass `?organizationId=`; a shop admin who passes another organization's id gets **`404`**, and the attempt is logged.
- Dashboard queries take the tenant as a **required parameter** — there is no "all tenants" code path a handler can reach by omitting a filter.
- `GET /admin/shop` takes nothing from the request at all: the shop is the principal's own.
- Suspending an organization signs out its staff (refresh tokens revoked) and blocks sign-in; deleting is soft and refused while kiosks are attached.

## Adding a permission

1. Add the name to `PERMISSIONS` in `src/types/admin.ts` and put it in the right role arrays.
2. Guard the route: `requirePermission(PERMISSIONS.YOUR_PERMISSION)` (plus `requireSuperAdmin` if the route accepts a tenant id in the body).
3. Extend `tests/services/adminPermissions.test.ts` and add a route test that a role without it gets `403`.
4. Update this table and `GET /admin/permissions` consumers (the dashboard renders its permissions grid from that endpoint).
