# scripts/ops — one-off operations on a live database

These were written for specific cleanups of the **production** database (erasing test shops, trimming one shop's sessions). They are
**destructive and not reusable as they stand**: each names particular shops and relies on the data being in a particular state.

- **Do not run any of them** without reading the header comment, taking a backup, and having the maintainer confirm the target.
- Run each as one transaction that stops at the first error (`psql -1 -v ON_ERROR_STOP=1 -f …`), as the headers describe.
- Some temporarily disable the append-only guards on `audit_logs` and revenue-split terms; that is deliberate and visible in the script.
- New one-off scripts go here, with a header saying what they delete, why, and how they were verified.
