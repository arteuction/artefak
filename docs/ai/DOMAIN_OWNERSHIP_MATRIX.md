# Domain Ownership Matrix — ARTeuCtion

_Brought up to date 2026-12-30. Update after each cutover._

**Laravel is the owner of every row.** NestJS serves no production traffic. IN PROGRESS means that the code and its tests exist, on MariaDB where it matters, with Stripe, storage and mail faked. No row is READY FOR CUTOVER before it was tried on a staging server and has passed its tests in `PRODUCTION_CUTOVER_PLAN.md`.

**Ownership legend:**
- **Laravel** — Laravel is the sole authoritative writer. NestJS has no live implementation.
- **NestJS** — NestJS is the sole authoritative writer. Laravel is retired for this domain.
- **Laravel (primary)** — Laravel writes; NestJS has a read/stub implementation only.
- **Split** — Temporary state during cutover; must resolve to a single owner within the sprint.

**Status legend:**
- NOT STARTED — NestJS implementation is a stub or missing
- IN PROGRESS — NestJS partially implemented, not production-ready
- READY FOR CUTOVER — NestJS implementation complete, staging validated
- CUTOVER COMPLETE — Traffic moved, Laravel retired for this domain

---

| Domain | Current Owner | Target Owner | NestJS Status | Cutover Prerequisite | Notes |
|--------|--------------|-------------|---------------|---------------------|-------|
| **Auth (login/register/refresh/logout)** | Laravel (primary) | NestJS | IN PROGRESS | Sign-in of real Laravel users on staging | Complete, with the password format of Laravel. The reset of a forgotten password exists only in NestJS |
| **Authorization / Policies** | Laravel (primary) | NestJS | IN PROGRESS | Smoke test on staging | 12 policies; the smoke test in CI checks who gets 403 |
| **Profile (me, artist-profile, buyer-dashboard)** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Artist** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Artwork (CRUD, evidence, rights, revisions)** | Laravel (primary) | NestJS | IN PROGRESS | Real bucket | Images included |
| **Artwork (IIIF / Linked Art / EDM)** | Laravel (primary) | NestJS | IN PROGRESS | Validators of IIIF and Europeana | The IIIF image service answers 501, because there is no image server |
| **ArtLot** | Laravel (primary) | NestJS | IN PROGRESS | Stripe in test mode | Purchase at a fixed price included |
| **Auction (read)** | Laravel (primary) | NestJS | IN PROGRESS | Parallel read comparison for 7 days | Complete |
| **Auction (admin: create/publish/open/close)** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Routes and pages work |
| **Bidding (place bid, max-bid, re-authorize)** | Laravel (primary) | NestJS | IN PROGRESS | Load test (50 concurrent, P95<200ms); BidConcurrencyService SELECT FOR UPDATE | Bids, automatic bids and renewed payments work on MariaDB. Not tried with real Stripe |
| **Sell Now (offers, counter, accept, reject)** | Laravel (primary) | NestJS | IN PROGRESS | Stripe in test mode | Checkout included |
| **Fulfillment (ship, confirm-delivery, close)** | Laravel (primary) | NestJS | IN PROGRESS | Decision L5: who may do it | Shipping, delivery and closing work. A page for winners exists |
| **Settlement (calculate, disburse, statement)** | Laravel (primary) | NestJS | IN PROGRESS | Comparison with real past sales | The same amounts as Laravel in 1,200 cases. PDF statement included |
| **Payout (artist, gallery)** | Laravel (primary) | NestJS | IN PROGRESS | Stripe in test mode | Complete |
| **Ledger (admin view, refunds)** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Routes work; there are no pages |
| **Reconciliation (runs, mismatches)** | Laravel (primary) | NestJS | IN PROGRESS | 14 nights next to Laravel | Nightly job and routes work; there are no pages |
| **Stripe Webhooks** | Laravel | NestJS | IN PROGRESS | 30 days in shadow mode with zero discrepancies | 12 event types; each event is handled once |
| **Stripe Transfers** | Laravel | NestJS | IN PROGRESS | Stripe in test mode. Let the Laravel dispatcher finish its retries first | A transfer is looked up at Stripe before it is sent again |
| **Stripe Refunds** | Laravel | NestJS | IN PROGRESS | Stripe in test mode | Partial and later refunds, reversals and their retry included |
| **Collection** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Consignment** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Whole lifecycle |
| **Dispute** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Escalation and evidence included |
| **Donation** | Laravel (primary) | NestJS | IN PROGRESS | Decision about the receipt | The receipt is JSON, as in Laravel. No PDF exists in either application |
| **Donation Recipients** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Exhibition** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Gallery** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Governance (policies, consent, erasure)** | Laravel (primary) | NestJS | IN PROGRESS | Legal review | Erasure included. A missing policy is an operational alert |
| **Impact Projects** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Impact Events** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **SDG Claims** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Institution** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Library (catalogue, entitlements, purchase)** | Laravel (primary) | NestJS | IN PROGRESS | Decision L2 (paid books answer 503 until then) | Free books work |
| **Book Files (upload, download)** | Laravel (primary) | NestJS | IN PROGRESS | Real bucket | Only for people who have the book |
| **Book Categories** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Book Reviews** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Ownership Transfer** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Reserve (waive, counter-offer)** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Search (artworks)** | Laravel (primary) | NestJS | IN PROGRESS | Website release | `SearchService` reads the artworks through the full-text index of MariaDB, with the filters of Laravel |
| **Venue** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Evidence (admin)** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **Artist Applications** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete, with the pages for the applicant and the staff. An approval also gives the role `artist` |
| **Watchlist** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Complete |
| **ArtMetro (artifacts, routes, QR)** | Laravel (primary) | NestJS | IN PROGRESS | Website release | Artifact page, scans, visits, routes |
| **Admin Panel** | Laravel (Filament) | NestJS | IN PROGRESS | Somebody works with it on staging; decision whether Filament goes | Pages under `/admin` for all 8 Filament resources |
| **Queue Workers** | Laravel | NestJS | IN PROGRESS | 14-day parallel run. Only one application may do this work: `SCHEDULER_ENABLED` | No BullMQ: rows in the database with a lease |
| **Scheduled Tasks** | Laravel | NestJS | IN PROGRESS | 14-day parallel run | All scheduled commands ported: lot closing, bid authorizations, domain events with e-mails, transfers and reversals, alerts, nightly reconciliation |
| **File Storage (S3)** | Laravel | NestJS | IN PROGRESS | Run against a real bucket | Signed uploads and downloads for images and book files |
| **Image Processing** | Laravel | NestJS | IN PROGRESS | Run against a real bucket | `sharp`: checks the file, makes the three WebP copies |
| **Realtime / WebSocket** | Laravel (Reverb) | NestJS | IN PROGRESS | Website release | Socket.io `BidGateway`. The live website of Laravel speaks to Reverb and cannot use it |
| **Email / Notifications** | Laravel (Postmark/Resend) | NestJS | IN PROGRESS | Real mail server | The same e-mails as Laravel; an event sends at most one |
| **PDF Generation** | Laravel (DomPDF) | NestJS | IN PROGRESS | None in code | `settlement-statement.ts` (PDFKit). Laravel makes no other PDF |
| **Activity Log** | Laravel (Spatie) | NestJS | IN PROGRESS | None in code | `common/activity-log.ts` writes the same table in the same format |
| **Domain Events (outbox)** | Laravel | NestJS | IN PROGRESS | 14-day parallel run. Only one application may do this work | `DomainEventsService` |
| **Operations Console** | Laravel | NestJS | IN PROGRESS | Website release | One page: alerts, failed transfers, reversals and events. The reports have no pages |
| **Partner Onboarding / API Clients** | Laravel | NestJS | IN PROGRESS | Website release | Routes work; there are no pages |
| **GDPR Data Portability** | Laravel | NestJS | IN PROGRESS | Legal review | Export under `/me` |
| **Bid Re-authorization** | Laravel | NestJS | IN PROGRESS | Stripe in test mode | With a page for winners |

---

## Cutover Sequence (Domain Order)

Recommended order (safest first, highest financial risk last):

1. Health check (already equivalent)
2. Public read-only routes: exhibitions, venues, impact projects, institutions, galleries, book catalogue
3. Authentication
4. Profile / me
5. Artwork (after the real bucket was tried)
6. Artist applications, artist profiles
7. Collections, watchlist
8. Consignments, galleries, exhibitions, evidence
9. Dispute, ownership transfer, reserve
10. Donation, donation recipients, impact events/projects
11. Library (after decision L2)
12. ArtLot, sell-now (after Stripe in test mode)
13. Auction (read, then bidding — after load test passes)
14. Queue workers, scheduled tasks (parallel run, then cutover)
15. Search
16. Admin panel (after replacement decision and build)
17. Settlement, payout, reconciliation (last — after 30-day shadow comparison)
18. Stripe webhooks (last — after 30-day shadow)
