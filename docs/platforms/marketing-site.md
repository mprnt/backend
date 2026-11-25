# Marketing website

The public site that explains MPrnt to prospective partners (shops, campuses, businesses). It is a **separate
codebase** — the project is called `MPrnt` in code comments, and the contact form is referred to as "MPrint Web".
It has no login and holds no customer data. The backend touches it in exactly **three places**.

> What this repo can prove: the endpoints, the form fields, and the business-model ids below. What it cannot:
> the site's framework, hosting, repo URL or owner — see [ACCESS_CHECKLIST](../onboarding/ACCESS_CHECKLIST.md).

## 1. The contact form → leads

`POST /api/v1/public/leads` — no authentication, no session.

```json
{ "name": "Test Visitor", "email": "visitor@example.com", "message": "Interested in a station",
  "phone": "optional", "company": "optional", "source": "for-businesses", "website": "" }
```

| Field | Rule |
|---|---|
| `name` | required, ≤ 100 chars |
| `email` | required, valid address, ≤ 254 |
| `message` | required, ≤ 2000 |
| `phone` | optional, ≤ 20 |
| `company` | optional, ≤ 150 |
| `source` | optional, ≤ 50, default `web`. Use it to say **which page or form** sent the lead (e.g. `for-businesses`, `footer`). |
| `website` | **honeypot** — a field hidden from humans with CSS. Leave it empty. |

Behaviour to design around:

- **Success is `201`** with `{ "leadId": "<uuid>", "createdAt": … }`.
- **Honeypot filled** → the API still answers `201` (with `leadId: null`) and stores nothing, so bots learn nothing.
  Never put a visible field named `website` in the form — real users who fill it in are silently dropped.
- **Rate limit: 5 submissions per 15 minutes per IP** → `429 "Too many submissions. Please try again later."`
- **Validation failure** → `400` with a message naming the fields.
- The backend also stores the visitor's IP and user agent with the lead.
- **CORS:** the site's origin must be listed in `CORS_ORIGIN` on the backend, or browsers block the request.
  (A request from an unlisted origin gets no CORS headers at all.)

Leads are read by the **super admin** only: `GET /api/v1/admin/leads?limit=20&offset=0` (see
[super-admin.md](./super-admin.md)). Nothing is emailed — a lead sits in the `leads` table until a person looks.
If the business expects an email notification, that does not exist yet.

## 2. Live pricing (optional)

`GET /api/v1/public/pricing?kioskId=<code>` → `{ bwPerPage, colorPerPage, minCharge, currency: "INR" }`.
Public, unauthenticated, no session. Built for the QR app, but a "see our prices" widget can call it. With no
`kioskId` (or an unknown one) it returns the **platform default** rates.

## 3. The four business models (a shared vocabulary)

The site's `/for-businesses` page presents four commercial models. The backend stores the choice on each partner
(`organizations.business_model`) and uses it to decide **which money rules apply**. The ids must match on both sides:

| Website label | `business_model` id | Short | What changes in the backend |
|---|---|---|---|
| Model 1 — Printer Integration | `integration` | Model 1 | Partner keeps their own printer; MPrnt bills a **hardware sale + monthly software subscription** ([billing](../reference/billing-and-revenue-share.md)) |
| Model 2 · Option A — Station, revenue share | `revenue-share` | Model 2A | Each paid sale is **split** between partner and MPrnt at the agreed % |
| Model 2 · Option B — Station, purchase + monthly software | `own-station` | Model 2B | Recorded; no automated billing or split yet |
| Model 3 — Station, full purchase & support | `full-purchase` | Model 3 | Recorded; no automated billing or split yet |

**Source of truth is the website's `src/lib/models.ts`** (referenced by comment in `src/types/businessModels.ts` and
migration 019). If a model is added, renamed or re-id'd there, update **`src/types/businessModels.ts`** and add a
migration that widens the check on `organizations.business_model`; otherwise partners can be created on a model the
backend rejects, or the dashboard filters by an id the website no longer uses.

A partner created before migration 019 has no model (`NULL`); the dashboard shows "Not set" rather than guessing.

## Testing the form locally

```bash
curl -i -X POST http://localhost:3000/api/v1/public/leads \
  -H 'Origin: http://localhost:5173' -H 'Content-Type: application/json' \
  -d '{"name":"Test","email":"test@example.com","message":"Hello","source":"local-test"}'
# 201, with Access-Control-Allow-Origin: http://localhost:5173 (that origin is in .env.example's CORS_ORIGIN)
```

## Where the code is

`src/routes/public.ts` · `src/controllers/leadController.ts` · `src/services/leadService.ts` ·
`src/validators/leadValidator.ts` · `src/middleware/rateLimiter.ts` (`leadRateLimiter`) · `src/types/businessModels.ts` ·
migrations `017_leads.sql`, `019_organization_business_model.sql` · test `tests/routes/leadsAndRefunds.test.ts`.
