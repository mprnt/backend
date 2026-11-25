# Partner onboarding

How a new shop/campus/business ("partner" — `organizations` in the database) is brought onto the platform. It is a
**super admin** workflow: a multi-step wizard in the dashboard backed by a server-side **draft**, so a refresh, a closed
tab or a second person can pick it up. Completing the draft creates everything in **one transaction, or nothing**.

## The flow

```
POST /admin/onboarding/drafts                      → empty draft (expires in 7 days)
PUT  /admin/onboarding/drafts/:draftId             → save answers as the wizard progresses (any step, any time)
POST /admin/onboarding/drafts/:draftId/documents   → stage GST certificate / agreement / other (multipart)
GET  /admin/onboarding/drafts/:draftId             → the draft + `problems` (what is still wrong) + `warnings` (already in use)
POST /admin/onboarding/drafts/:draftId/complete    → create the partner
```

`GET` always returns `problems` — the list of `{field, message}` that must be fixed before completion — so the wizard can show
inline errors without re-implementing the rules. `complete` fails (`400`, with the same list) while any remain.
`warnings` flag things already taken *before* the user reaches the end: another partner with this GST number, a QR code
already in use, an owner email that already has an account.

## What a draft holds (`payload`)

```jsonc
{
  "business": { "legalName", "tradingName", "businessType", "addressLine1", "addressLine2", "city", "state",
                "pincode", "contactName", "contactPhone", "billingEmail", "gstRegistered", "gstNumber", "pan", "notes" },
  "model":    { "businessModel": "integration" | "revenue-share" },
  "terms":    { "partnerSharePct": 0-100, "startsOn": "YYYY-MM-DD"|null, "note": "…" },   // revenue-share only
  "qrPoint":  { "code": "M003", "name": "Front desk", "location": "…", "paperSizes": ["a4"] } | null,
  "owner":    { "fullName", "email", "phone" }
}
```

## The rules (`src/services/onboardingRules.ts` — pure functions, unit-tested)

- **State** must be one of the listed Indian states/UTs; **pincode** six digits not starting with 0; **contact phone** 10-digit mobile.
- **GST**: if the business is registered, the GSTIN must be valid (format **and check character**), must start with the **state code**
  of the chosen state, must **embed the PAN**, and a **GST certificate** must be uploaded. If *not* registered, a GST number must be
  removed. **PAN** is five letters, four digits, one letter. One partner per GSTIN (also enforced by the database).
- **Model**: only `integration` and `revenue-share` are onboardable for now (`ONBOARDABLE_MODELS`; 2B and 3 "come later").
  `revenue-share` additionally requires `terms.partnerSharePct` (0–100) and a `terms.note`.
- **QR code**: stored upper-case and must not already be in use (the wizard warns early: "QR code M003 is already in use"). Same format as any kiosk code: 2–10 letters, digits or hyphens.
- The database repeats the important checks (GST format, uniqueness) as a second line of defence.

## Documents

Kinds: `gst_certificate`, `agreement`, `other`. **≤ 5 MB**, **PDF / PNG / JPEG only**, and the file's real bytes are sniffed — a
`.pdf` that isn't a PDF is refused (`DOCUMENT_TYPE_MISMATCH`). Stored in S3/MinIO under the draft; **staged** against the draft,
**attached** to the partner on completion, then immutable. Download: `GET /admin/organizations/:id/documents/:docId/download`
(super admin + `orgs:read`). Empty file → `400 EMPTY_DOCUMENT`; bad kind → `400 BAD_DOCUMENT_KIND`.

## What `complete` creates — atomically

1. the **organization** (business identity, model, GST/PAN, timezone `Asia/Kolkata`);
2. its **commercial terms** (a `revenue_split_terms` row for revenue-share);
3. its first **QR point** (a `kiosks` row) if one was given;
4. the **owner login** — role `owner`, with a generated **temporary password returned once in this response and nowhere else**
   (bcrypt-hashed; `must_change_password = true`);
5. the staged **documents**, moved onto the partner.

The draft is marked completed (`409 DRAFT_COMPLETED` if you try again). A password is never stored in a draft. Hand the temporary
password to the owner over a secure channel — it cannot be shown again, only reset (`POST /admin/users/:id/reset-password`).

## Abandoned drafts

A draft lives 7 days (`DRAFT_LIFETIME_DAYS`). The onboarding sweep (hourly, advisory-locked) expires old drafts **and deletes
their staged files** from storage; nothing in progress is touched before its lifetime.

## After onboarding

Printers still have to be enrolled and QR cards printed — see [ENROLLMENT_AND_CUTOVER.md](../platforms/raspberry-pi/ENROLLMENT_AND_CUTOVER.md)
and [qr-codes.md](../platforms/qr-codes.md). For Model 1, record the sale and go-live in
[billing](./billing-and-revenue-share.md#model-1-billing).

## Testing it

`scripts/qa/onboarding-scenarios.ts` drives the whole wizard against the local database and local MinIO (fresh partners every run;
refuses non-local databases). `scripts/seed/seed-test-partners.ts` builds four ready-made test partners (one per model/hardware mix)
to click through the dashboards. Unit/route tests: `tests/services/onboardingRules.test.ts`, `onboardingService.test.ts`,
`tests/routes/onboarding.test.ts`.

Code: `src/services/onboardingService.ts`, `onboardingRules.ts`, `src/jobs/onboardingJob.ts`, `src/validators/onboardingValidator.ts`, migration 024.
