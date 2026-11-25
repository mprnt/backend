# QR codes

The printed code on the kiosk is the entry point of the whole product. This guide covers what it encodes, how
to generate it, and how to avoid the one mistake that matters: a card that points at the wrong place.

## What a QR code is in this system

A QR code is just a URL: **`<customer-app-url>/?kioskId=<code>`**

| Part | Meaning |
|---|---|
| `<customer-app-url>` | Where the [customer QR app](./customer-qr-app.md) is deployed. Different per environment. |
| `kioskId=<code>` | The QR point's code — the `kiosk_id` column of the `kiosks` table, e.g. `M001`. 2–10 letters, digits or hyphens. |

There is **one code per QR point, not per printer.** A QR point is the place people scan; several printers can
sit behind it and whichever free one claims the job prints it. Create a QR point in the super admin dashboard
(or via onboarding — see [partner-onboarding.md](../reference/partner-onboarding.md)); its code is what you print.

The app uses the code when it calls `POST /sessions {kioskId}`. A code that does not exist (`404 Kiosk not found`) or a kiosk whose status
is not `active` (`400 Kiosk is currently …`) makes session creation fail — the customer sees an error, not the wrong shop. A code that exists
but belongs to **another building** silently sends jobs to that building's printers; that is why the generator names every file
after the partner, place and code.

## Generating codes

The tool is `scripts/qr/generate-qr-codes.ts`. It produces the **printed QR stand** — the MPRNT artwork with the point's own QR in the middle.
Everything except the QR is fixed, so every stand looks identical. Two files per point:

- `<partner>-<point>-<code>.svg` — the stand as vector, for any print size.
- `<partner>-<point>-<code>.png` — the stand at print size: **8 × 12 in at 300 dpi** (2400 × 3600 px).

The QR uses error-correction level **H** (survives ~30 % damage) because stands get scuffed and photographed. The artwork lives in
`scripts/qr/qr-stand/` (`qr-stand.ts`, `mprnt-logo.ts`) and is a **copy of the design the super-admin onboarding screen uses** — if the
dashboard's stand design changes, update this copy so printed stands and on-screen ones match.

> **The stand shows only the QR.** It no longer carries the partner, place or code as text (earlier versions printed a labelled card). The
> **file name** carries partner, place and code, and the list the script prints for each point repeats them with the URL it encodes. Match the
> file to its point **before it goes up**, and never rename the files — a stand on the wrong wall sends customers' jobs to another building.

### From a database (local, or any DB you can reach)

```bash
# Phones on your Wi-Fi can reach your laptop at this address; localhost only works for you:
npx ts-node scripts/qr/generate-qr-codes.ts --base http://192.168.0.102:3001

# Deployed customer app, custom output folder:
npx ts-node scripts/qr/generate-qr-codes.ts --base https://<customer-app-domain> --out ./qr-codes
```

It reads `kiosks` joined to `organizations` (using `DATABASE_URL`) and only ever **reads**. Output defaults to
`./qr-codes/` (git-ignored). Set `QR_BASE_URL` instead of `--base` if you prefer an env var.

### For production, without database access

When the production database is not reachable from your machine, pass the point explicitly — no database is opened:

```bash
npx ts-node scripts/qr/generate-qr-codes.ts --base https://<customer-app-domain> \
  --code M002 --name "Front counter" --partner "Shop 2" --location "Shop 2 · front counter"
```

**`--code` must match the QR point's code in production exactly**, or the card sends customers to a point that
does not exist.

## Checklist before printing a batch

1. The point exists in the target environment's dashboard, is `active`, and has an enrolled, online printer.
2. `--base` is the environment's customer-app URL (not localhost, not a preview deployment).
3. Scan one generated PNG with a phone and confirm the app opens **and** shows the right shop's pricing
   (`GET /public/pricing?kioskId=<code>` returns that shop's rates).
4. Print at 100 % (the PNG is exactly 8 × 12 in at 300 dpi); keep the quiet margin around the code.
5. Never reuse a code for a different physical location — create a new point instead.

## Related

- The root-level `generate-qr.js` that older notes mention was removed; this script replaces it.
- The stand artwork is in `scripts/qr/qr-stand/`; the physical enclosure design is not in this repository.
- Where the code is read by the app: [customer-qr-app.md](./customer-qr-app.md).
