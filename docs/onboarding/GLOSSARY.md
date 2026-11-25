# Glossary

The same thing often has a different name in the database, the code, the dashboards and the business. This is the translation table.

## People and places

| Say this | …in the database / code | Means |
|---|---|---|
| **Partner** (also *shop*, *tenant*, *organization*) | `organizations` | A business that hosts MPrnt: a stationery shop, a campus, an office. The unit of billing and of data isolation. |
| **Shop admin** | `admin_users` with `organization_id`; roles `owner` / `manager` / `viewer` | A partner's own staff using the dashboard |
| **Super admin** | `admin_users` with `organization_id IS NULL`, role `super_admin` | MPrnt staff running the whole platform |
| **QR point** | `kiosks` (column `kiosk_id`, e.g. `M001`) | The place a customer scans. **One QR code per QR point.** The code is also called *kiosk code* or *kioskId* in URLs and requests. |
| **Printer** | `printers` (`printer_id`, e.g. `RPI_M001_01`) | One enrolled Raspberry Pi + physical printer. A QR point can have several; whichever is free takes the job. |
| **Station** | `printers.is_station` | An MPrnt-built enclosure containing exactly one printer. Display-only label — there is no station table. |
| **Customer** | an anonymous browser holding a session token | The person printing. No account. |
| **Lead** | `leads` | A prospective partner who filled in the website contact form |

## The print

| Term | Means |
|---|---|
| **Session** | `print_sessions` — created when a customer scans; lasts 15 min (+ grace once payment starts). Public id looks like `S1795…`. |
| **Session token** | `X-Session-Token` — the customer's secret for that session. Shown once. |
| **Document** | the uploaded file (`documents`; PDF/PNG/JPEG, ≤ 10 MB), stored in S3/MinIO |
| **Job** | `print_jobs` — settings + price + status. The thing that is paid for and printed. Identified by a UUID (`jobId`). |
| **Queue** | `print_queue` — one row per paid job waiting for / held by a printer |
| **Lease** | the 15-minute hold a printer gets on a claimed job; if it expires the job returns to the queue |
| **Heartbeat** | the Pi's "I'm alive" call every ~30 s |
| **Enrollment** | the one-time act of registering a Pi and giving it an API key |
| **Capture** | Razorpay money actually received and recorded; at that moment the job is queued |
| **Mock payment** | built-in fake payment mode for local dev (key id not starting `rzp_`) |
| **Refund candidate** / **needs attention** | a paid job still unprinted after 60 min (configurable) |

## Money

| Term | Means |
|---|---|
| **Model 1** (`integration`) | Partner keeps their own printer; MPrnt sells hardware + a monthly software subscription |
| **Model 2A** (`revenue-share`) | MPrnt station; each sale is split partner % / MPrnt % |
| **Model 2B** (`own-station`), **Model 3** (`full-purchase`) | Station purchase variants — recorded only, no automation yet |
| **Plan** | MPrnt's list prices for Model 1 (`billing_plan_terms`) |
| **Contract** | one partner's frozen copy of a plan (`partner_contracts`) |
| **Charge** | one amount a Model 1 partner owes (`billing_charges`): the hardware (period 0) or a month |
| **Go-live** | the date the subscription clock starts |
| **Grace days** | days after a due date before a charge counts as overdue |
| **Split / share %** | the partner's cut of a sale (`revenue_split_terms`) |
| **Price list** | per-page rates (`price_lists`), most-specific-wins: QR point → partner → platform |
| **Append-only** | never updated; a change is a new row, so history stays true |

## Engineering

| Term | Means |
|---|---|
| **Tenant scope** | the organization a request is limited to, taken from the token — never from a client-supplied field |
| **Permission / role / override** | see [roles-and-permissions.md](../reference/roles-and-permissions.md) |
| **Advisory lock** | a Postgres lock a background job takes so two API instances don't both run it |
| **Idempotent** | safe to run twice with the same result (webhooks, sweeps, migrations) |
| **Audit log** | `audit_logs` — append-only record of admin actions |
| **Honeypot** | a hidden form field only bots fill; used on the lead form |
| **Pre-signed URL** | a time-limited S3 URL that is itself the authorisation; handed to the Pi |
