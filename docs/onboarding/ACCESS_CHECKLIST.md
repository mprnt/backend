# Access checklist — fill this in before day 1

> **For the maintainer.** The backend repository cannot know where the other pieces live or who owns them. Fill in the blanks
> below (it is a one-time 10-minute job) and the new developer will not lose day one to "who do I ask for X?". Delete this banner when done.
> **Never write a password, key or token in this file** — only *where* it lives (a password manager entry, the hosting dashboard).

## Repositories

| Part | Repository | Branch model | Owner / who to ask |
|---|---|---|---|
| Backend API (this repo) | _fill in URL_ | feature branch → PR → `main` | |
| Customer QR app | _fill in URL_ (`mprnt-qr`) | | |
| Admin dashboard (shop + super admin) | _fill in URL_ (`mprnt-admin`) | | |
| Marketing website | _fill in URL_ (project `MPrnt`; `/for-businesses`) | | |
| Raspberry Pi client | _fill in URL_ (`pi_client`) | | |

## Environments

| Environment | Backend URL | Customer app URL | Dashboard URL | Notes |
|---|---|---|---|---|
| Local | `http://localhost:3000` | _dev server, e.g. `:3001`_ | _dev server_ | [LOCAL_SETUP.md](./LOCAL_SETUP.md) |
| Staging (if any) | | | | |
| Production | | | | Backend is deployed on Railway (per `docs/platforms/raspberry-pi/ENROLLMENT_AND_CUTOVER.md`) |

## Accounts a developer needs

Grant the **least** that lets them do the job. For a new developer this is normally *read-only on production, full on test*.

| Service | Needed for | Access to grant | Where credentials live |
|---|---|---|---|
| GitHub | all repos | write on the backend; as needed on others | — |
| Hosting (Railway) | logs, env vars, deploys | view logs; **not** production secrets at first | |
| Frontend hosting (Vercel) | QR app / dashboard / site deploy previews | | |
| Razorpay | **test mode** keys and test webhooks | test mode only | |
| AWS S3 (or equivalent) | the documents bucket | none for production at first | |
| Production database | read-only investigation | usually none in week one | |
| Domain / DNS | | none | |
| Error monitoring / uptime (if any) | | | |

## Questions only the maintainer can answer

- [ ] Which migration system did production's database actually use — the numbered SQL files, the legacy TypeScript ones, or both? (decides whether the legacy files can ever be removed — [known-issues #10](../reference/known-issues.md))
- [ ] How are migrations run in production today, and by whom? ([deployment.md](../guides/deployment.md))
- [ ] Is Razorpay in test mode or live right now (`ALLOW_TEST_PAYMENTS`)?
- [ ] Who is on call when a customer paid and nothing printed?
- [ ] Where are the real partners' QR cards printed from, and who owns the stand artwork?
- [ ] Which branches not yet merged into `main` should the developer know about?
