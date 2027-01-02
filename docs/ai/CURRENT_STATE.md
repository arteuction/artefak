# ARTeuCtion — Current State and Release Truth

**Last verified:** 2026-12-30, by reading the code, running the tests locally and looking at CI.
Items not verified again on this date are marked **carried over**; do not treat them as current.

## Two stacks, one repository

| Stack | Role today | Detail |
|---|---|---|
| Laravel monolith (repo root) | **Production writer** for every domain | PHP 8.4 + 8.5 (CI matrix), MariaDB 11, Scramble OpenAPI 3.1.2 — *carried over from 2026-10-15* |
| NestJS 12 + Prisma 7 (`apps/api`) | Migration target, **not serving production traffic** | 110 test files. In CI they run on a real MariaDB, and 12 of them (`*-db.spec.ts`) test nothing else. It has every route of Laravel; `/login`, `/logout` and `/register` moved under `/auth` |

Laravel owns the schema (116 migrations). Prisma has six migrations: `0_laravel_baseline` (the same tables, for a new database without Laravel; CI compares both), `20261103000001_add_outbox_lease_columns`, `20261230000001_add_refresh_tokens` `20270101000001_add_list_indexes`, `20270101000002_add_payment_disputes` and `20270102000001_add_direct_sale_deliveries`.
Domain-by-domain ownership: `DOMAIN_OWNERSHIP_MATRIX.md`. Migration scope and gates: `LARAVEL_EXIT_PLAN.md`. Remaining work: `REMAINING_LARAVEL_DEPENDENCIES.md`.

## Git facts (2027-01-02)

| Field | Value |
|---|---|
| `origin/main` | `5ba188b2`: #92 was merged on 2027-01-02 and brought the whole stack (#35 to #92) with it. CI, security audit and staging integration passed on this commit. No deployment was started in GitHub |
| Older pull requests | Merged into their own base branches, so that none is open. Their commits are in `main` through #92 |
| New pull requests | Each is stacked on the one before. Merge from the lowest up, with "Delete branch" after each merge |
| Workflows | `ci.yml`, `deploy.yml`, `security.yml`, `staging.yml` |

## NestJS implementation (2026-12-30)

"Works" means: tested, where it matters on a real MariaDB in CI. Stripe, the storage and the mail server are **faked** in every test. Only the CI job for a new installation uses a storage and a mail server of its own. Nothing here has served a real visitor.

| Capability | State in `apps/api/src` |
|---|---|
| Accounts and permissions | Works. JWT with rotating refresh tokens, passwords of Laravel users, 12 policies. A forgotten password can be changed with a link from an e-mail; Laravel has no such thing. People change their name, password and address, download their data and delete their account on `/account` |
| Auctions | Works: bids with a reserved card payment, automatic bids (off by default), reserve price, closing, winners |
| Stripe | Checkout, bids with 3-D Secure, transfers, refunds, reversals, payouts of connected accounts. Webhook events: `charge.dispute.*` (five), `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `payment_intent.*` (3), `charge.refunded`, `refund.*` (3), `payout.*` (3) |
| Settlement | The same amounts as Laravel in 1,200 cases (`tests/Fixtures/settlement-vectors.json`). Not compared with real past sales yet: `check-sales.js` does it |
| Scheduled work | 10 jobs, everything that Laravel schedules. No BullMQ: rows in the database with a lease |
| Images and book files | Signed uploads, checked images with public copies |
| Search | Full-text index of MariaDB, the same as Laravel in production. No search server |
| Search engines and shared links | `/robots.txt`, `/sitemap.xml` and files with all public pages. Programs that show a link in a message get a small page with a title, a text and a picture; everybody else gets the website. `SEARCH_INDEXING=false` keeps a server for trying out away from search engines |
| Realtime | Socket.io `BidGateway`; the website uses it |
| E-mail | `nodemailer`. The same e-mails as Laravel, and one a day to the admins while something needs them |
| Activity log, settlement statement (PDF) | Works |
| Becoming an artist | A buyer describes themselves and applies, the staff decides, and an approval gives the role `artist`. Before, nobody could become an artist on the new website |
| Pages for sellers | An artist puts a work up for sale, gives it to a gallery, follows it, takes it back, decides about a bid below the reserve price and sees their income |
| Pages for buyers | Buying at a fixed price, offers, own bids, won lots, works that they keep, own books and reviews |
| A new installation without Laravel | `docker-compose.nestjs.yml`. CI starts it and uses it from outside. For trying out; a server needs its own settings |
| Before the move | `node dist/commands/check-data.js` only reads an existing database and says what has to be done first. `process-event.js` processes a stored event from Stripe once more, for a sale without a settlement. `check-sales.js` calculates all past sales and refunds again and compares them, and only reads. Never used on production |
| Import of artworks from CSV | `node dist/commands/import-artworks.js` |
| Answers 501 | The IIIF image service, and confirming a sell-now payment by hand |
| Admin panel | Pages under `/admin` on the website for all eight Filament resources, and one for alerts and failed work. Admins only. Nobody has worked with them yet |
| Missing | What the first people who work with the pages will miss |

The website for NestJS is `resources/frontend`. It is not deployed. The live website is `resources/js/marketplace`, served by Laravel.

## Key unverified items

- [ ] Real Stripe in test mode, the storage of a cloud provider, a real mail server: never tried with NestJS. CI uploads an image to an S3 server of its own.
- [ ] Staging/production deployed commit — not verified from this machine.
- [ ] Backup restoration and rollback of production — not rehearsed and recorded. For a new installation CI does it for every pull request (`apps/api/scripts/check-backup.mjs`).
- [x] Playwright buyer-journey against a live stack — CI does it for every pull request with the whole platform in containers (`resources/frontend/e2e/README.md`). Stripe is a stand-in: the same way with the test mode of the real Stripe has not been tried.
- [ ] 1 GB VPS memory benchmark (Phase 158) — reported, not independently re-verified.
- [ ] Laravel-side PHP/MariaDB/OpenAPI facts in the table above — carried over.

## Active security suppressions

- GHSA-hhx9-57xq-r5rw (`@hey-api/openapi-ts`) — dev-only, suppressed in the OSV scanner pending a patched 0.67.x. Carried over; review before the next security audit.

## Documentation map

| Kind | Documents |
|---|---|
| Rules (stable) | `INVARIANTS.md`, `RELEASE_GATES.md`, `.claude/rules/*` |
| Status (must stay current) | this file, `HARD_BLOCKER_STATUS.md`, `DOMAIN_OWNERSHIP_MATRIX.md` |
| Plans | `LARAVEL_EXIT_PLAN.md`, `PRODUCTION_CUTOVER_PLAN.md`, `TRAFFIC_SWITCH_AND_ROLLBACK.md`, `docs/decisions/ADR-*` |
| Historical snapshots | `NESTJS_MIGRATION_MAP.md`, `PHASE_0_2_REPORT.md`, `docs/architecture/*` |

## Update policy

Update this file in the same PR that changes branch/release readiness. Every statement about merge state, passing CI, deployment or rehearsal must link to a commit, workflow run, test report or runbook entry. Separate *reported*, *verified*, *blocked* and *not tested* status. If "Last verified" is older than the newest merged PR, treat the file as stale.
