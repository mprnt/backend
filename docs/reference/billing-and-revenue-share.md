# Business models, billing and revenue share

How MPrnt makes money from each partner, and how the backend records it. Three separate mechanisms; which applies is
decided by the partner's `organizations.business_model`.

| `business_model` | Website name | Money mechanism in the backend |
|---|---|---|
| `integration` | **Model 1** — Printer Integration | **Billing**: a hardware sale + monthly software subscription, invoiced by MPrnt |
| `revenue-share` | **Model 2 · Option A** — Station, revenue share | **Revenue split**: each paid print sale is divided partner / MPrnt |
| `own-station` | Model 2 · Option B | recorded only (no automation yet) |
| `full-purchase` | Model 3 | recorded only (no automation yet) |

Only `integration` and `revenue-share` can be chosen in the onboarding wizard today. The ids are shared with the
marketing website — see [marketing-site.md](../platforms/marketing-site.md#3-the-four-business-models-a-shared-vocabulary).

> Customer payments (₹ per print) and these partner charges are **different money**. Customer payments flow through Razorpay
> ([payments-and-refunds.md](./payments-and-refunds.md)). Model 1 charges are billed to the partner and settled **manually**
> (the super admin records that a bank transfer / UPI / cash payment arrived). Nothing here pays partners out automatically.

---

## Revenue split (Model 2 · Option A)

The partner keeps `partnerSharePct` of each paid sale; MPrnt keeps the rest.

- **Terms** live in `revenue_split_terms`: partner-wide default, optionally overridden for one QR point. **Append-only** — a
  change is a new row, so the history of terms is itself an audit trail. The most specific term in force wins
  (QR point → partner); `effective_from` lets you schedule a change.
- **A sale is split at the moment its payment is captured**, using the term in force *then*; the amounts are written onto the
  job (`print_jobs.*_amount`). Changing terms later **never moves money already split**.
- **Arithmetic is done in Postgres `NUMERIC`**, and MPrnt's share = total − partner's share, so the two always re-add to the sale.
- Only `revenue-share` partners are split; everyone else keeps all revenue. The model is checked both when a term is written and
  when a sale is captured, so moving a partner to another model stops new splits without rewriting history.
- Set by the **super admin only** (`POST /admin/revenue-split`, `{organizationId, kioskId?, partnerSharePct 0–100, effectiveFrom?, note}`; `note` ≥ 3 chars).
  Shops read their own (`GET /admin/revenue-split`, `/summary`, permission `split:read`).
- Code: `src/services/revenueSplitService.ts`, migration 021, tests `tests/services/revenueSplit.test.ts`, `tests/routes/revenueSplit.test.ts`.

---

## Model 1 billing

Three tables, with the database enforcing the rules that matter (migration 022):

| Table | What | Mutable? |
|---|---|---|
| `billing_plan_terms` | MPrnt's list prices: `hardwarePrice`, `monthlyPrice`, `freeMonths` (0–12), `graceDays` (0–60) | **append-only**; a new row for a new plan |
| `partner_contracts` | one per Model 1 partner: prices and periods **copied from the plan at the moment of sale** | **frozen by trigger**; only `go_live_on` can be set, once |
| `billing_charges` | one row per amount owed: the hardware (period 0) and each billable software month (1…n) | amount and period frozen; status moves only `due → paid` or `due → waived`, never back |

### Lifecycle

1. **Plan** — `POST /admin/billing/plans` publishes the current list prices (`effectiveFrom` optional).
2. **Sale** — `POST /admin/billing/contract {organizationId, note}` creates the contract (`409 CONTRACT_EXISTS` if one exists)
   and raises the **hardware charge, due the same day**. Prices are snapshotted, so later plan changes don't touch it.
3. **Hardware paid** — `POST /admin/billing/charges/:chargeId/settle` with `{action:"paid", method, reference?}` or `{action:"waive", note}`.
   Methods: `bank_transfer`, `upi`, `cash`, `cheque`, `other`. A **reference is required** for `bank_transfer`, `upi` and `cheque`
   (the proof); `cash`/`other` don't need one. A waiver needs a reason (≥ 3 chars). `409 ALREADY_SETTLED` if already settled.
4. **Go-live** — `POST /admin/billing/contract/go-live {organizationId, goLiveOn: "YYYY-MM-DD", note}`. **Refused until the hardware is paid or waived**, cannot be in the future (`GO_LIVE_IN_FUTURE`) or before the sale (`GO_LIVE_BEFORE_SALE`), and can be set once (`ALREADY_LIVE`). This starts the subscription clock.
5. **Subscription** — month *k* covers `[go-live + (k−1) months, go-live + k months − 1 day]`. The first `freeMonths` are free; each later month is **billed in advance, due on its first day**. A timer (`billingJob`, hourly) raises each month's charge as it begins, **catching up on every missed month** if the server was down, each with its own due date (unique per month, so reruns are safe).
6. **Overdue** is never stored: it is *due date + graceDays < today*, computed on read so it cannot go stale.

Dates are **India calendar dates** (`YYYY-MM-DD`, `Asia/Kolkata`), never instants — "due on the 1st" means the 1st in India
whatever the server's clock says. Month arithmetic clamps (31 Jan + 1 month = 28 Feb) and always counts from the go-live anchor so the
day-of-month cannot drift.

Views: a shop reads its own contract and invoices (`GET /admin/billing/contract`, `billing:read`); the super admin sees every contract
and a portfolio (`GET /admin/billing/contracts`, `/plans`). All three views use the same derivation function so they cannot disagree about what is owed.

Code: `src/services/billingService.ts` (rules, queries), `billingSchedule.ts` (pure date rules), `src/jobs/billingJob.ts`, migration 022;
tests `tests/services/billingSchedule.test.ts`, `billingDerivation.test.ts`, `billingAudit.test.ts`, `tests/routes/billing.test.ts`.
Database guards: `scripts/db/billing-db-guards.sql` (every line must print PASS).
Scenario runner (a simulated year, local only): `scripts/qa/billing-scenarios.ts`.

---

## Pricing (what the *customer* pays per page)

Separate from both of the above: `price_lists` is append-only. Resolution is **kiosk override → partner default → platform default**; within a scope the newest row whose
`effective_from` has passed applies. Rows are never updated — a price change inserts a new row — so last March's reports still match
what people actually paid, and a quote on screen never moves. `print_jobs.base_price_per_page` snapshots the rate at job creation.
Set by super admin: `POST /admin/pricing/lists {organizationId?, kioskId?, bwPerPage, colorPerPage, minCharge?, effectiveFrom?}`.
