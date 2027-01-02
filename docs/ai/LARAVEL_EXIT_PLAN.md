# Laravel Exit Plan — ARTeuCtion

_Written 2026-11-03, brought up to date 2026-12-30._ What NestJS can do today: `CURRENT_STATE.md`. What is left, with an estimate: `REMAINING_LARAVEL_DEPENDENCIES.md`.

---

## Executive Summary

ARTeuCtion runs on a Laravel 13 monolith that owns all production work. NestJS now has every route, job and e-mail of Laravel, but it has never served a visitor or talked to the real Stripe. What stands between the two is mostly not code: merging, a staging server, a rehearsal with Stripe in test mode, and the waiting periods below. The move goes domain by domain. Laravel stays the only writer of a domain until NestJS has met its criteria on staging.

---

## Four Migration Stages

### Stage 1 — Foundation
**Entry criteria:** NestJS skeleton exists, auth is implemented, route parity is demonstrated.  
**Exit criteria:**
- [x] 258/258 route parity
- [x] JWT auth + 12 Laravel policies reproduced
- [x] 554 tests passing (exit 0)
- [x] Prisma migration baseline on a test database; against the production schema **outstanding**
- [ ] 50-concurrent-bid load test (P95 < 200ms, P99 < 500ms). Exactly one bid wins; P95 was about 1.2 s on a Windows computer. **Not measured on a server**
- [ ] Admin panel decision documented. A replacement exists; whether it replaces Filament is still to be decided

### Stage 2 — Functional Migration
**Entry criteria:** Stage 1 exit criteria all green.  
**Exit criteria:**
- [x] All STUB handlers replaced. Two routes answer 501 on purpose
- [ ] Stripe webhook handler: implemented; the shadow comparison has not started
- [x] S3 presigned-URL flows implemented (artwork images, book files); not tried with a real bucket
- [x] Full-text search in NestJS (index of MariaDB); SQL LIKE search replaced
- [x] Reverb/WebSocket equivalent implemented (`BidGateway`)
- [x] Queue worker equivalent implemented (rows in the database with a lease, no BullMQ)
- [x] All 15 Laravel CLI commands have NestJS equivalents or are not needed without Laravel (see below)
- [x] Settlement calculator and split-profile rules engine ported; the same amounts as Laravel in 1,200 cases
- [x] Reconciliation, ledger, and payout routes implemented (no pages for them)
- [x] GDPR data-portability and erasure endpoints implemented
- [ ] Frontend integration tests pass against NestJS staging

### Stage 3 — Production Cutover (Domain-by-Domain)
**Entry criteria:** Stage 2 complete; staging environment mirrors production data.  
**Exit criteria:**
- [ ] Each domain has passed production acceptance tests listed in PRODUCTION_CUTOVER_PLAN.md
- [ ] Stripe webhook transitioned to NestJS with shadow comparison complete (zero discrepancies)
- [ ] Queue workers and scheduled tasks running in NestJS for 7 days without failure
- [ ] Admin panel available: built, not yet used on staging
- [ ] All Laravel routes returning 4xx/5xx have been triaged
- [ ] Zero dual-write states active

### Stage 4 — Laravel Retirement
**Entry criteria:** Stage 3 complete; 30-day production stabilisation period elapsed.  
**Exit criteria:**
- [ ] All production traffic served by NestJS
- [ ] No active queue workers, schedulers, or webhooks in Laravel
- [ ] Data reconciliation sign-off from finance
- [ ] Laravel repo archived (not deleted), tagged `v1-final`
- [ ] DNS, load balancer, and Stripe dashboard point only to NestJS endpoint

---

## Laravel Dependency Inventory

### API Routes

NestJS has all of them (`route-inventory.spec.ts`), and they do real work (Section K of `REMAINING_LARAVEL_DEPENDENCIES.md`). `npm run smoke` starts the built server in CI and calls every GET route. Exceptions:

| Route | State |
|---|---|
| `GET /artworks/{artwork}/iiif/info.json` | 501. It describes an image server, which neither application has |
| Confirming a sell-now payment by hand | 501. Only Stripe confirms payments |
| Paid books | 503 until decision L2 (how the price is divided) |

### Infrastructure

| Responsibility | Laravel Component | NestJS Equivalent | Status |
|---------------|------------------|-------------------|--------|
| Authentication | Sanctum + custom token rotation | Passport JWT + opaque refresh | COMPLETE |
| Authorization | 12 Policies | AuthorizationService (12 methods) | COMPLETE |
| Stripe Payments / transfers | stripe/stripe-php, DispatchStripeTransfer | `StripeService.createTransfer` + transfer-outbox cron | IMPLEMENTED, unverified |
| Stripe Webhooks | HandleStripeWebhook job | `WebhookHandlerService` (12 event types, dedup) | IMPLEMENTED, shadow comparison not started |
| Stripe Refunds | ProcessRefund + DispatchStripeReversal | `RefundService` + `dispatch-transfer-reversals` cron (2026-11-11) | IMPLEMENTED, tested on MariaDB, Stripe faked |
| Stripe Checkout Sessions | SellNowCheckoutController, LibraryController | `createCheckoutSession` | IMPLEMENTED, E2E not run |
| WebSocket/Realtime | laravel/reverb | Socket.io `BidGateway` | IMPLEMENTED, used by `resources/frontend` |
| File Storage (S3) | AWS SDK via Laravel Storage | Signed uploads and downloads for images and book files | IMPLEMENTED, real-bucket run pending |
| Image Processing | intervention/image + GenerateArtworkDerivativesJob | `sharp`, in the request that confirms an upload | IMPLEMENTED, real-bucket run pending |
| Full-text Search | Full-text index of MariaDB (`laravel/scout` keeps an index that no page reads) | `SearchService` | IMPLEMENTED |
| Queue Workers | Laravel Horizon / artisan queue:listen | DB outbox + lease claims + cron (no BullMQ) | IMPLEMENTED |
| Scheduled Tasks | routes/console.php | `@nestjs/schedule` crons in `apps/api/src/scheduler` | IMPLEMENTED, parallel run pending |
| Email/Notifications | Postmark/Resend via Laravel Mail | `EmailService` and `EventMailsService` (nodemailer) | IMPLEMENTED, real mail provider not tried |
| Admin Panel | Filament 4.0 (8 resources) | Pages under `/admin` in `resources/frontend`, lists in `PanelService` | IMPLEMENTED, not used by anybody yet |
| Activity Log | spatie/laravel-activitylog | `common/activity-log.ts`, same table and format | IMPLEMENTED |
| PDF Generation | barryvdh/laravel-dompdf | `settlement-statement.ts` (PDFKit) | IMPLEMENTED |
| Health Monitoring | spatie/laravel-health + laravel/pulse | Health endpoint and operational alerts | PARTIAL |
| OpenAPI Docs | dedoc/scramble | @nestjs/swagger (wired) | PARTIAL |
| Rate Limiting | `throttle` middleware | `ThrottlerModule` for every route, stricter for sign-in and bids | IMPLEMENTED; set `TRUST_PROXY` |
| GDPR Erasure | GovernanceController + DataPortabilityController | `GovernanceService` | IMPLEMENTED, no legal review |

### Queue Jobs

| Job | Purpose | NestJS Equivalent |
|-----|---------|-------------------|
| CloseAuctionItemJob | Closes auction items at scheduled end time | IMPLEMENTED (`CloseAuctionItemService`, cron) |
| DispatchStripeTransfer | Sends payout to Stripe connected accounts | IMPLEMENTED (cron), Stripe test mode not run |
| DispatchStripeReversal | Processes refund via Stripe | IMPLEMENTED (cron), Stripe test mode not run |
| GenerateArtworkDerivativesJob | Generates image thumbnails/derivatives via S3 | IMPLEMENTED (`ArtworkImageService`) |
| HandleStripeWebhook | Routes incoming Stripe events | IMPLEMENTED (`WebhookHandlerService`), shadow comparison not started |

### CLI Commands

| Commands | In NestJS |
|---|---|
| `outbox:dispatch`, `reconciliation:nightly`, `CloseExpiredLots`, `ExpireBidAuthorizations`, `CheckOperationalAlerts` | Scheduled jobs in `apps/api/src/scheduler` |
| `catalogue:import-csv` | `node dist/commands/import-artworks.js <file.csv> [--dry-run]` |
| `governance:health` | Two operational alerts: `policy_missing` and `escalation_waiting` |
| `settlement:create-test`, `refund:create-test` | Not needed: they only serve the tests of Laravel |
| `cultural:conformance`, `pilot:payment-rehearsal`, `pilot:readiness`, `release:gate`, `security:audit`, `supply-chain:audit` | Not needed: they check the Laravel application |

### Admin Panel (Filament 4.0)

Only admins can open Filament, and only admins can open the new pages. Search, filters and page are in the address.

| Resource | New page | What can be done there |
|----------|----------|------------------------|
| ArtworkResource | `/admin/artworks` | Look only, as in Filament |
| UserResource | `/admin/users` | Change a role (Filament only shows it). Written to the audit log |
| ConsignmentResource | `/admin/consignments` | Approve a draft |
| AuctionResource | `/admin/auctions` | Create, fill, announce, start and close an auction. Filament only shows the list |
| DisputeResource | `/admin/disputes` | Take over, resolve or dismiss with a text |
| ReconciliationMismatchResource | `/admin/mismatches` | Investigate, resolve with a reason, suppress |
| TransferOutboxResource | `/admin/transfers` | Try a failed transfer again |
| ArtworkEvidenceResource | `/admin/evidence` | Verify or reject once. Verified evidence can be shown to everybody and hidden again. Written to the audit log |

Pages without a counterpart in Filament: `/admin/lots` (the next step of a submitted lot, up to the sale) `/admin/rules` (the rules of auctions), and pages to look at the money and at what administrators did: `/admin/settlements` (who gets what, refunds, statement as PDF), `/admin/ledger` (balance for each currency), `/admin/refunds`, `/admin/payouts` and `/admin/audit`.

Filament has the address `/admin` too. If both should be open on one domain for a while, one of them must move (`->path('admin')` in `AdminPanelProvider`).

Verified evidence stays hidden until it is also public, and nothing else makes it public. That is why the new page has a button for it.

---

## What is still missing (2026-12-30)

1. **Admin panel: the decision.** Every Filament resource has a page now. Somebody has to work with them on staging and then decide whether Filament goes.
2. **Staging server.** Every step of Stage 3 needs it.
3. **Stripe in test mode**, a real bucket and a real mail server. All three are faked in the tests.
4. **When the money of a winning bid is taken** (decision L4): automatically at the close, or by an admin.
5. **The waiting periods:** 14 days of parallel jobs, 30 days of Stripe events in shadow mode, 30 days of stable production.

---

## Risk Register

| # | Risk | Likelihood | Impact | Mitigation |
|---|------|-----------|--------|-----------|
| 1 | Dual-write data corruption during cutover | Medium | Critical | Single-writer rule enforced: each domain has exactly one authoritative writer at any time. No NestJS domain goes live until Laravel for that domain is behind a proxy redirect, not running in parallel write mode. |
| 2 | Settlement calculation divergence | Medium | Critical | Port Laravel's SettlementCalculator to NestJS with identical test vectors. Run comparison in shadow mode (log both results, diff) for 30 days before cutover. |
| 3 | Stripe webhook missed during transition | High | High | Keep Laravel webhook endpoint active until NestJS has processed ≥30 days of production events without discrepancy. Do not switch Stripe dashboard endpoint until shadow comparison is complete. |
| 4 | Admin panel gap blocks operations | High | High | The pages exist in `resources/frontend` (`/admin`). Keep Filament until the people who use it have worked with them on staging. |
| 5 | Queue job failure silently corrupts financial state | Low | Critical | Implement dead-letter queues, idempotency keys (already present in Laravel), and ops alert commands before any financial job is migrated. |

---

## Measurable Acceptance Criteria for Retirement

Laravel may be retired only when ALL of the following are true:

1. All 258+ API routes return identical responses from NestJS staging versus Laravel staging for a 2-week parallel-run sample.
2. Settlement calculations match Laravel output to the cent for 100 randomly sampled historical transactions.
3. Stripe webhook delivery has been running through NestJS for ≥30 days with zero discrepancies logged.
4. All five queue jobs are running in NestJS with no failed jobs for ≥7 days.
5. All scheduled commands have NestJS equivalents and have run successfully for ≥14 days.
6. Admin panel fully operational (all eight Filament resources replaced).
7. S3 presigned URLs work end-to-end for both artwork images and book file downloads.
8. Search gives the same works as Laravel (tested with the same filters; not compared on real data).
9. E-mails arrive for everything that Laravel writes about.
10. Data reconciliation report signed off by finance: zero unresolved mismatches.
11. Rollback procedure tested: switching traffic back to Laravel takes < 5 minutes.
12. Load test: 50 concurrent bids, P95 < 200ms, P99 < 500ms, zero lost bids.
13. GDPR data portability and erasure endpoints verified against GDPR requirements.
14. Laravel repo tagged `v1-final`, archived on GitHub, and all CI/CD pipelines disabled.

---

## Staging Evidence Gates (SG1–SG4) — prerequisites for Stage 3 entry

These are the concrete, runnable proofs behind Stage 1/2 exit criteria. None can be satisfied without a real `arteuction_test` MariaDB. Status is tracked in `HARD_BLOCKER_STATUS.md`.

**SG1 — Schema and migration parity (P0.1)**
- [ ] Laravel migrations applied to the target DB **first** (Laravel owns the 116-migration schema).
- [ ] `prisma migrate resolve --applied 0_laravel_baseline` once, then `prisma migrate deploy` exits 0. CI does this on every change.
- [ ] `prisma migrate diff --from-config-datasource --to-schema=prisma/schema.prisma --exit-code` exits 0.
- [ ] Non-Prisma features checked by hand: FULLTEXT index on `artworks`, MariaDB ENUMs, triggers/views (none expected).
- [ ] Post-cutover migration authority decided and recorded (Prisma Migrate vs Laravel).

**SG2 — Real-database integration (P0.2)**
- [x] All database tests green in CI, on a DB named exactly `arteuction_test` (never SQLite, never another name).
- [x] In CI: `financial-integrity` (I1–I10), `auth` (A1–A14, P1–P12 incl. `$2y$` hash A10), `schema-baseline`, `bid-load` (50 concurrent, `SELECT … FOR UPDATE NOWAIT`), `timezone-roundtrip`. On a staging server: open.

**SG3 — Auth parity (must precede any traffic switch)**
- [ ] Laravel-created user with `$2y$` hash logs in via NestJS; wrong password → 401 with no account-existence leak.
- [ ] Refresh rotation and reuse detection work; logout invalidates refresh token.
- [ ] Password reset and email verification work end-to-end with a real mail server. NestJS has both. Laravel has neither.
- Laravel authentication code is retained until SG3 has run in production traffic for at least two weeks.

**SG4 — Stripe rehearsal (P0.4, test mode only)**
- [ ] Checkout session → `checkout.session.completed` → signature verified → deduped by `stripe_event_id` → settlement + `ledger_entries` written (never `donations`/`impact_events`).
- [ ] Duplicate event rejected by the UNIQUE constraint; out-of-order delivery tolerated.
- [ ] Transfer outbox → `createTransfer` with idempotency key; refund and reversal.

**Retirement mechanics (Stage 4):** tag `v1-final`; move Laravel to `legacy/laravel/` with a plain `git mv` commit (no history rewrite, per `GITHUB_REPOSITORY_CONSOLIDATION.md`); archive, never delete; record in `REPOSITORY_ARCHIVE_LOG.md`.
