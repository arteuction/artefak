# Remaining Laravel Dependencies — ARTeuCtion

_Originally generated 2026-11-03 from route/composer inspection. **Rebased 2026-11-11** against `apps/api/src` at `origin/main` `00d9505e`._
_The 2026-11-03 version listed Stripe, webhooks, S3, scheduler, Meilisearch, realtime and email as absent. They now exist in code. This revision separates **absent**, **stub**, and **implemented-but-unverified**._

**Reading rule:** "implemented" means code + unit tests exist. It never means Laravel parity, and never means it has run against real MariaDB, Stripe or S3. Parity is proven only by the gates in `LARAVEL_EXIT_PLAN.md` and `PRODUCTION_CUTOVER_PLAN.md`.

---

## Section A: Laravel responsibilities with NO NestJS code

| Responsibility | Laravel implementation | Risk if missing |
|---|---|---|
| PDF generation | `barryvdh/laravel-dompdf` | Settlement statements. NestJS makes them with PDFKit now. The tax receipt of a donor is JSON in Laravel, not a PDF |
| Admin UI | Filament 4.0 (7 resources) | **No decision made** — hard blocker for retirement |
| Commands that a person runs | 8 of 15 commands | None. `catalogue:import-csv` is `node dist/commands/import-artworks.js`, and `governance:health` is two operational alerts. Two commands only serve the tests of Laravel (`settlement:create-test`, `refund:create-test`). The others check the Laravel application itself and leave with it: `cultural:conformance`, `pilot:payment-rehearsal`, `pilot:readiness`, `release:gate`, `security:audit`, `supply-chain:audit`. All scheduled commands are ported (Section K, Scheduled work) |
| Screen for operational alerts | none | Both applications send alerts to a private live channel that no page shows. NestJS also writes them to the log |

## Section B: NestJS stubs (route exists, returns placeholder)

Updated 2026-12-30. Most of the routes that were listed here now work (Section K). What is left:

| Area | State |
|---|---|
| `GET /artworks/{artwork}/iiif/info.json` | 501. It describes an image server, which neither application has |
| Confirming a sell-now payment by hand | 501 on purpose: only Stripe confirms payments |

## Section C: Implemented in code, parity/real-service evidence MISSING

| Integration | What exists | What is still unproven |
|---|---|---|
| Stripe checkout | `createCheckoutSession` (stub session when key unset) | Test-mode E2E (P0.4) |
| Stripe webhooks | `WebhookHandlerService`: `checkout.session.completed`, `payment_intent.succeeded/.amount_capturable_updated/.payment_failed`, `charge.refunded` and `refund.created/.updated/.failed` (delegate to `RefundService`); dedup by `stripe_event_id` | 30-day shadow comparison; event types Laravel handles that NestJS does not (needs an audit) |
| Stripe transfers / refunds / reversals | `createTransfer` + `dispatch-transfer-outbox` cron with lease claims; `RefundService` (port of `ProcessRefund`); `createTransferReversal` + `dispatch-transfer-reversals` cron (port of `DispatchStripeReversal`) — last two added 2026-11-11, mocked-Prisma tests only | Idempotency under real Stripe; payout reconciliation |
| Settlement | `settle`, `preview`, `SplitProfile` | Cent-for-cent parity vs Laravel vectors; three-ledger separation on a real DB |
| Payout | `artistPayouts`, `galleryPayouts`, `pendingTransfers` real Prisma queries | Parity of totals vs Laravel |
| Scheduler | 5 `@nestjs/schedule` crons (close lots, expire bid auth, dispatch domain events, dispatch transfer outbox, recover stale claims) | Behaviour under multi-instance + load; **no BullMQ** — design is DB outbox + cron, a deliberate difference from Laravel queues that needs an ADR |
| S3 | Signed uploads and downloads, checked images with public copies, book files | Real bucket run. Without its settings the API answers 503 and does not start in production |
| Search | `SearchService` | Nothing known. Same words, filters and order as Laravel (`search-db.spec.ts`). Laravel's `cursor` parameter is not carried over: Laravel never gives out a first cursor |
| Realtime | `BidGateway` (Socket.io) | Reconnect/API-reconciliation per INVARIANT 14; Reverb protocol compatibility with the existing frontend |
| Email | `EmailService` with 5 templates | Triggers wired (outbid, payment); deliverability |
| Auth | JWT + rotation + `$2y$` shim | A1–A14/P1–P12 on real DB |

---

## Section D: Rebased effort estimate

**Methodology:** 1 SP ≈ 1 focused dev-day including tests. One experienced NestJS developer. **Confidence: low.** Items exist in code but their depth was not audited line by line, so the "verify/parity" rows may grow.

### Stage 2 — functional migration (remaining)

| Work item | Remaining SP | Basis |
|---|---|---|
| Settlement parity with real past sales | 1 | The calculation gives the same amounts as Laravel (Section E). Real past sales need production data |
| Stripe checkout parity + E2E | 2–3 | Exists |
| Stripe webhook event-coverage audit + shadow tooling | 3–5 | Exists |
| Stripe transfer dispatch E2E | 2–3 | Exists |
| Stripe refund/reversal real-DB + Stripe test-mode verification, plus `payout.*` webhook handler | 3–5 | Refund/reversal ported 2026-11-11 (unit-tested only); payout events absent |
| **Stripe bid re-authorization** | 1–2 | Done, with 3-D Secure and a page for winners (`/wins`). Not tried with the real Stripe |
| S3 artwork presign/confirm vs real bucket | 1–2 | Exists |
| S3 book upload/complete vs real bucket | 1–2 | Exists |
| Retry/DLQ/monitoring design for cron + outbox (or adopt BullMQ) | 3–8 | Decision needed |
| Lot-closing / bid-expiry load verification | 2–3 | Exists |
| Commands that a person runs | 0 | Ported or not needed (Section A) |
| Realtime reconnect + frontend parity | 3–5 | Exists |
| Email trigger wiring + parity | 0–1 | Ported and tested on MariaDB; real mail provider not tried |
| **Admin panel (decision + build)** | 21–34 | Absent, no decision |
| Reconciliation engine + ledger views | 8–13 | Stub |
| Payout parity | 2–3 | Exists |
| GDPR export verification + erasure | 5–8 | Partial |
| Fulfillment close + settlement trigger | 5–8 | Partial |
| API clients / partner onboarding | 5–8 | Stub |
| Remaining stubs (rights, IIIF/Linked Art/EDM conformance, tax receipt) | 8–13 | Stub |
| PDF generation | 0 | Settlement statement ported (Section A) |
| Activity log | 0 | Ported (Section K) |
| Prisma migration baseline (needs staging DB) | 2–3 | Partial |
| 50-concurrent-bid load test | 3–5 | Spec exists, never run on real DB |
| **Stage 2 total** | **≈112–182 SP** | was 154–236 |

### Stage 3 — production cutover

| Work item | SP |
|---|---|
| Staging environment | 5–8 |
| Laravel-vs-NestJS response diff tooling | 5–8 |
| Stripe shadow mode (elapsed time dominates) | 13–21 |
| Domain-by-domain cutover | 21–34 |
| Monitoring/alerting | 5–8 |
| **Stage 3 total** | **49–79 SP** |

### Total

| | SP |
|---|---|
| Stage 2 + Stage 3 | 161–261 |
| 20% buffer | 32–52 |
| **Grand total** | **≈193–313 SP** (was 244–378) |

### Calendar floor (independent of headcount)

Stripe shadow comparison (30 days) + post-cutover webhook monitoring (30 days) + Stage 4 stabilisation (30 days) are elapsed-time gates. **Laravel retirement cannot happen sooner than roughly three months after Stage 2 is complete**, however many developers work in parallel. Any estimate shorter than that ignores `LARAVEL_EXIT_PLAN.md` acceptance criteria 3 and Stage 4.

---

## Section E: Recommended next work (no staging needed)

1. ~~Stripe refund/reversal dispatch~~ — ported 2026-11-11 (`RefundService`, reversal cron). Next in the same area: `payout.*` webhook handling and the `reversal_pending` race (Section F).
2. ~~Settlement parity vectors~~ — done 2026-12-30. `tests/Fixtures/settlement-vectors.json` has 1,200 sales, books, co-author splits and refunds with the amounts that Laravel gives. PHPUnit and Jest both check it, so neither side can change alone. One known difference: when two co-authors have exactly equal remainders, Laravel can give the last cent to the later one, because it compares with floating point. NestJS gives it to the first, as the rule says. The sum is always the same.
3. ~~Webhook event-coverage audit~~ — done 2026-11-11: Laravel routes 8 event types, NestJS handles 5. The missing `payout.*` events (O1) were added 2026-12-30.
4. **Admin panel decision** (React admin vs keep Filament vs port) — blocks Stage 3 entry; needs a product decision, not code.
5. **Prove the stub fallbacks cannot activate in production.** `config-validation.service.ts` already throws at startup when `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` or `AWS_*` are missing in production, which mitigates this. Add a test that `S3Service.enabled`/`StripeService.enabled` are true whenever production validation passes, so the `stub-s3.local` URL and stub checkout session stay dev-only.

Needs staging DB: P0.1 (Prisma baseline), P0.2 (83 HAS_DB tests), P0.4 (Stripe E2E), load test.

---

## Section F: Defects found by this audit (2026-11-11)

Found by comparing NestJS against Laravel `ProcessRefund`, `DispatchStripeTransfer` and `DispatchStripeReversal`. Unit tests with mocked Prisma had not caught them; they would surface only on a real database.

**Fixed (mocked-Prisma tests only — still need real-DB and Stripe test-mode verification):**

| # | Defect | Fix |
|---|---|---|
| F1 | Successful transfers wrote `transfer_outbox.status = 'completed'`, which is not in the DB enum (`pending|processing|dispatched|canceled|failed`). Under strict SQL mode every successful transfer would fail after Stripe had already paid, then retry forever | Writes `dispatched`; test SC22 asserts only enum-valid statuses |
| F2 | Transfer dispatch never updated `settlement_lines` (`processing` lease, `transferred`, `stripe_transfer_id`). Refunds and reversals depend on those fields | Atomic outbox + line update in one transaction; lease released on failure |
| F3 | `charge.refunded` wrote one settlement-level debit with no refund lines, ignored refund status (a failed/pending refund was booked as a debit), had no over-refund or currency guard, never changed settlement status, never cancelled pending transfers (a refunded sale could still pay out), and never created reversal orders | `RefundService` ports `ProcessRefund`: row lock, status/currency/cumulative guards, per-line delta allocation, per-line debits (key `refund:{refundLineId}:debit`, same as Laravel so both stacks cannot double-book), cancel/`reversal_pending`/reversal order per line, settlement status |
| F4 | Nothing executed reversal orders | `dispatch-transfer-reversals` cron with claim, stable idempotency key, retry backoff, `failed` after 5 attempts, stale-claim recovery |
| F5 | Unknown settlement on `charge.refunded` was silently skipped and the webhook marked processed, losing the refund on out-of-order delivery | Now throws; the webhook is reset to `received` and retried (matches Laravel) |

**Open (not fixed):**

| # | Gap | Note |
|---|---|---|
| ~~O1~~ | `payout.paid/failed/canceled` not handled | Fixed 2026-12-30: `ConnectedPayoutService`. Unlike Laravel, a later `failed` replaces `paid` |
| ~~O2~~ | Transfers never reached `failed` | Fixed 2026-12-30: `failed` after 5 attempts, retries 2^attempt minutes apart, the same idempotency key as Laravel |
| O3 | Race: a refund arrives while a transfer is `processing`, then the transfer succeeds, and no reversal order is created | Fixed in NestJS 2026-12-30: the order is created when the transfer is recorded. **Still open in Laravel** (`DispatchStripeTransfer`) |
| O4 | `refund.created/updated` events not routed; a refund first seen as `pending` is never re-evaluated when it succeeds (idempotency returns early) — same in Laravel | Parity gap to decide on |
| O5 | Newer Stripe API versions send `charge.refunded` without the list of refunds | NestJS reads the list from Stripe then, and also handles `refund.created`, `refund.updated` and `refund.failed`. Subscribe the webhook endpoint to these three events. Not tried with the real Stripe |
| ~~O6~~ | Wrong: Laravel migration `2026_10_14_000002` already allows `author`/`co_author`; only the Prisma schema was stale | Fixed 2026-12-30: author lines can be refunded |

## Section G: Payment webhooks on a real database (2026-12-30)

The first run against MariaDB showed that no NestJS payment path could have worked. Unit tests with mocked Prisma had passed. All rows marked fixed are covered by `settlement/payments-db.spec.ts`, which runs in CI. Stripe's API is faked there; nothing was verified in Stripe test mode.

**Fixed in NestJS:**

| # | Defect |
|---|---|
| G1 | Every settlement wrote `recipient_type = 'platform'`, which is not in the enum, so every settlement failed |
| G2 | Book purchases wrote `completed` and `purchase` (not in the enums), split gross instead of `split_base_cents`, named the buyer as the author, ignored co-authors, and did not check the paid amount |
| G3 | Winning bids were settled without capturing the PaymentIntent, and wrote item status `settled` (not in the enum) |
| G4 | Sell-now checkout sent the metadata key `offer_id` and never stored the session id, so the webhook could not find the offer |
| G5 | The webhook returned 200 when storing or processing failed, so failed events were never retried. It now returns 5xx and Stripe retries |
| G6 | Webhook signatures had no age limit, so a captured request could be replayed |
| G7 | `Money.allocate` used floating point; now BigInt |

**Open, in Laravel (production code):**

| # | Defect | Status |
|---|---|---|
| L1 | Paid sell-now offers never get a settlement: `ledger_entries.idempotency_key` is missing from the insert | Separate PR to `main` |
| L2 | Book checkout stores profile `book_default` (70/15/15), which `SplitProfile` does not know, so finalising a paid purchase throws: the buyer is charged and gets no access | Needs a decision: 70/15/15 or `library_80_10_10` |
| L3 | If `payment_intent.succeeded` arrives before `checkout.session.completed`, a book purchase is never finalised. Stripe does not guarantee the order | Fix together with L2 |
| L4 | Winning bids are never captured. `SettleAuction` runs only on `payment_intent.amount_capturable_updated`, which Stripe sends when the bid is placed, while the auction is still live. Nothing runs it after the auction closes, so the authorization expires after 7 days | Needs a decision: capture automatically when the auction closes, or by an admin |
| L5 | Access rules for fulfillment and impact projects are not defined | Needs a decision on who may do what. Staff only in NestJS |
| L6 | `DELETE /galleries/{gallery}/staff/{user}` always fails, because the controller passes argument names that `RevokeGalleryStaff` does not have | Small fix in Laravel |
| L7 | Access rule for accepting offers | Separate PR to `main`. Fixed in NestJS |
| L8 | Locking when a lot is sold | Fix together with L7. Fixed in NestJS |
| L9 | Fields in the public lot response | Fixed in NestJS |
| L10 | Access rules for lots and consignments | Fixed in NestJS |
| L11 | `GET /art-lots/{artLot}/bids` reads a `currency` column that `bids` does not have, so it fails when the lot has an auction item | Fixed in NestJS |
| L12 | Payment status check for bids | NestJS accepts only `requires_capture` |
| L13 | A maximum bid is stored, but nothing bids for the user. The ruleset switches for it are ignored, and raising it a second time fails on a unique key | NestJS bids for the user (Section K). Off unless an admin turns it on |
| L14 | A won item can never be shipped: `ShipAuctionItem` needs a delivery record, which only `FulfillAuctionItem::createRecord` creates, and nothing calls it. After it, the status would be `preparing`, while `ShipAuctionItem` needs `paid` | NestJS has `POST /auction-items/{item}/shipping-address` for the winner |
| L15 | Access rule and logging for role changes | Fixed in NestJS |
| L16 | The ruleset form accepts `highest_wins`, `reject_tie`, `auto_increment` and `cap`, which the columns do not have, and refuses the values that they do have | NestJS accepts the values of the columns |
| L17 | The ZKPO report reads `donations.donated_at`, a column that does not exist, so it always fails | Fixed in NestJS |
| L18 | API keys are issued, but no route checks them | Same in NestJS |
| L19 | Split profiles can be created and deprecated, but settlements use the shares written in the code | Same in NestJS |
| L20 | Access rule for granting books | Fixed in NestJS |
| L21 | Checks on registered book files | In NestJS a file is published only after its size and SHA-256 match |
| L22 | Fields in the public book responses | Fixed in NestJS |
| L23 | Granting a book again after revoking it answers 201, but the access stays revoked | Fixed in NestJS |
| L24 | The data export fails for artists whose lots have sell-now offers: it reads `settlements.sell_now_offer_id`, a column that does not exist | Fixed in NestJS through the payment intent |
| L25 | The ArtMetro artifact page, the lots of an artwork and the lots of a gallery read bid columns that do not exist, such as `current_bid_cents` | NestJS computes them from the bids for ArtMetro, and leaves them out of the other two |
| L26 | The QR scan page of the frontend waits for `artwork.slug`, which the API never returns, so a scan opens nothing | NestJS returns it |
| L27 | EDM and IIIF name a Creative Commons licence for every artwork, whatever the artist declared. Image links in these documents point to a route that does not exist | Fixed in NestJS |
| L28 | What an erasure removes | NestJS also clears the artist profile and the addresses of scans. Delivery addresses, the IP addresses of bids and consents, and an uploaded identity document stay. Needs a decision, with legal advice |
| L32 | The QR code of a lot opens `/lots/{id}`, a page that neither frontend has | NestJS opens the page of the artwork |

**Open, in NestJS:**

| # | Gap |
|---|---|
| G8 | Buying a paid book answers 503 until L2 is decided. The code is ready and tested with `library_80_10_10`: set `bookProfile` in `library.service.ts`, and add the profile to `split-profile.ts` if it is a new one. Free books work |
| G9 | Auction checkout sessions require item status `won`, which does not exist, so the endpoint always refuses. Winning bids are paid by capture. Decide whether to remove it |
| G12 | Laravel and NestJS both take events from `domain_events`, and an event goes to the first one. Laravel marks events it has no handler for as done, among them `bid.placed`. Run one of them: `SCHEDULER_ENABLED=false` here, or stop `outbox:dispatch` there |

## Section H: Lot closing, transfers and payouts (2026-12-30)

Covered by `scheduler/lots-and-transfers-db.spec.ts` on MariaDB in CI. Stripe's API is faked there.

| # | Defect, fixed in NestJS |
|---|---|
| H1 | A lot without bids was set to `unsold`, which is not in the enum. It is now `passed` |
| H2 | The reserve price was ignored. A lot below it now becomes `reserve_not_met` and waits for the seller |
| H3 | A sold lot had no payment deadline, no domain events, and left its art lot and artwork for sale |
| H4 | The admin "disburse" endpoint called Stripe without an idempotency key, then failed to save, so a second click could pay twice. It now only releases the outbox row; the cron sends it. New rows still wait for an admin, as in Laravel |
| H5 | Admin "open" wrote an invalid auction status, and "close" did not close the lots. Transitions now follow draft, published, live, closed |
| H6 | Any signed-in user could read any gallery's payouts. Only its active owner or finance staff can now |
| H7 | Bids were broadcast before the commit. They are now sent after it, and the previous leader is told they were outbid |
| H8 | Expired and outbid authorizations were not canceled on Stripe |

Refunds and payouts, for operators:

- A transfer reversal that Stripe refuses five times stops, and the alert `reversal_failed` says so. `GET /ops/failed-reversals` lists them, and `POST /ops/transfer-reversals/{id}/retry` starts one again, for example when the recipient has a balance again. A reversal made by hand in Stripe for the same amount is found and counted, not made twice.
- A refund of a payment that has no sale after a day ends as `failed` in `webhook_events`, with the alert `refund_without_sale`. Nothing is booked. After the sale is corrected, send the event again from the Stripe Dashboard.
- Refunds that connected accounts give to customers of their own are ignored.

The seller can waive the reserve or make a counter-offer (added 2026-12-30). Unlike Laravel, waiving also sets the winner and marks the art lot as sold, so it cannot be sold twice.

Open: L4, who captures the winning bid. Neither stack lets the buyer accept a counter-offer, and neither has a way to approve or decline.

## Section I: The NestJS API as a running server (2026-12-30)

Until this date the built API could not start, and nothing showed it: Jest mocks Swagger and never boots the whole application. Earlier claims that a route is "implemented" mean only that its unit test passes. `npm run smoke` now starts the real build in CI and calls every GET route.

| # | Defect, fixed in NestJS |
|---|---|
| I1 | `@nestjs/swagger` 11 does not load with NestJS 12, and `@fastify/static` was missing |
| I2 | Optional path parameters (`:year?`) crash the router of NestJS 12 |
| I3 | About 30 modules each opened their own database pool, which used up the connections and hung the startup. There is now one `PrismaModule` |
| I4 | The Docker image could not build (no dev dependencies), and `.env` files were in the build context |
| I5 | Responses with a `BigInt` id or amount failed with 500. They are now JSON numbers, as in Laravel |
| I6 | Auth routes were served under `/api/v1/api/v1/auth`, where the browser never sends the refresh cookie |
| I7 | Refreshing a session always failed, because the user id was never passed. One token could also be used twice at the same time |
| I8 | `/ops` was open to every signed-in user. Now `admin` only, as in Laravel |
| I9 | Retrying a failed transfer changed a row in `domain_events` instead of `transfer_outbox` |
| I10 | Watchlist, tax receipt, book download and two ops routes returned 500 |

Open:

- **Authorization:** see Section J.
- **Book routes:** Laravel uses the id, NestJS the slug. Only the download route accepts both.
- **POST, PATCH and DELETE routes** are not covered by the smoke test.

## Section J: Who may do what (2026-12-30)

The NestJS controllers were compared with the Laravel policies and controllers. Before this, any signed-in user could for example approve their own artist application, create institutions and venues, or add evidence to another artist's work. The smoke test now checks in CI that an ordinary user gets 403 on the write routes below.

| Resource | Rule, as in Laravel |
|---|---|
| Donation recipients, venues, creating galleries, reviewing artist applications, evidence | `admin`, `operator` |
| Institutions, API clients, partner onboarding, domain events, impact event evidence | `admin` |
| Exhibitions | Staff, or active members of a gallery at the venue |
| Artworks: create | `artist`, `admin`, `operator` |
| Artworks: change, submit, evidence, SDG claims, revisions, images | Owner or staff |
| Artworks: rights | Owner or `admin` |
| Drafts and archived artworks | Visible to the owner and staff only, never listed. This covers their rights, revisions, lots, sales, evidence and images too |
| Lots before `catalogued` | Visible to the seller, the staff of its gallery, `admin` and `operator`. Nobody gets the reserve price from these routes |
| Evidence and SDG claims of an artwork | Others see only verified public evidence and approved claims |
| Gallery details | Staff, or a gallery `manager` |
| Gallery staff | Staff, or a gallery `owner` (`manager` may change roles) |

Fixed on the way: submitting an artwork wrote a status that is not in the database, activating a revision left the previous one active, and updating a gallery accepted any column, including the Stripe account.

Differences from Laravel: `admin` and `operator` can add gallery staff, because otherwise a gallery without an owner can never get one. Removing the last owner is refused for everybody.

Open:

- L5 above: shipping, delivery, closing a sale and impact projects.

## Section K: Routes that only pretend to work (2026-12-30)

Both applications have the same routes: of the 248 in Laravel, NestJS lacks only `/login`, `/logout` and `/register`, which moved under `/auth`. But a route in NestJS may return a fixed answer without reading or writing anything. Such a route must be implemented, or answer 501, before it gets traffic.

Implemented on this date: lots (create, change, lifecycle, bids), consignments, disputes, offers on the seller's lots, paid bids, renewing an expired authorization, shipping and delivery of auction items, and the watchlist, which now uses the same rows as Laravel.

The admin area followed: audit log, roles, rulesets, split profiles, reconciliation, payouts, evidence, API clients, partners, domain events, ArtMetro routes and the operations reports.

The library followed: categories, authors, files, reviews, free books, granting and revoking access, and managing books as staff. Uploads were tested with a fake storage, not a real bucket.

Then privacy, impact, museum formats and ArtMetro:

- **Data export and erasure** under `/me`. Erasure clears the name, the e-mail, the public artist profile, the application and the addresses of scans, and ends every session at once. Sales, ledger entries, bids, deliveries and artworks stay, as in Laravel. An admin account cannot erase itself.
- **Impact events** of an approved SDG claim, and evidence of impact projects. Both are for staff until L5 is decided. Recording one never writes to the ledger or to donations.
- **Linked Art, Europeana EDM, IIIF, QR codes and the provenance graph.** They cover listed artworks only. They link the public WebP copy of an approved image, never the original. The licence is the one that the artist declared, or "not evaluated". The graph names galleries, not people.
- **ArtMetro** artifact page, scans, visits, linking a lot, and published routes. Staff, or a gallery at the venue, link a lot. These routes also answer at their Laravel addresses, `/api/artifacts/…` and `/api/routes/…`.

Public image addresses need `AWS_URL` and the WebP copies. Only Laravel makes the copies so far, so an image that was approved in NestJS does not appear in these documents yet. The bucket must not allow public reads of `quarantine/`.

Two routes answer 501 instead of a made-up success: confirming a payment by hand, and the IIIF image service. A search for methods that touch neither the database nor another service found no other fixed answers.

### Bids and payment

Until now a bid in NestJS reserved no money, so a won auction could not be paid. A bid now needs `payment_method_id`, as in Laravel, and is stored only with an authorized card payment. Before auctions can run:

- **Try the card form with Stripe in test mode.** `resources/frontend` has one now (`CardForm.tsx`), with the confirmation of the bank (3-D Secure). Only the form itself was seen in a browser. Set `VITE_STRIPE_KEY` when building the website, from the same account and mode as `STRIPE_SECRET_KEY`.
- **A bidder who bids often needs a high limit.** Every bid reserves its full amount until the lot closes, also after somebody has bid more. The page says so.
- **A reservation without a bid is released.** This happens when a bidder confirms with the bank and then closes the page. A confirmation after more than 15 minutes is refused. Every 15 minutes a job releases what is older than 30 minutes and belongs to no bid. It touches only payments with the same `APP_URL`, so set that variable, with a different value for each environment.
- **Nothing was tried with the real Stripe.** The tests fake its API.

Winners have a page (`/wins`): the lots they won, a new confirmation when the bank has released the money, the delivery address, and the tracking number. Whoever wins still pays only when L4 is decided.

---

### Automatic bids up to a maximum

`POST /auctions/{auction}/items/{item}/max-bid` bids for the user, only as much as it takes to lead. The website offers it in the auction room.

- **It is off by default.** An admin turns it on in the ruleset of the auction: `proxy_bid_enabled` and `max_bid_policy`. With `required` nobody can bid a single amount. It stays off with the tie policy `admin_decides`, because a program cannot apply that.
- **The card reserves the whole maximum once.** The payment moves from bid to bid while the bidder leads. The winner pays only the price of the lot: `SettleAuctionService` takes that part, and Stripe releases the rest.
- **Only NestJS may close and settle such an auction.** Do not take these payments by hand in Stripe or with Laravel: that would take the whole maximum.
- Of equal maximums the first one leads. With `last_wins` the last one does.
- If the maximum allows it, the bid goes to the reserve price at once. Otherwise the lot could stay unsold although somebody offered enough.
- A bidder can raise a maximum, but not lower or withdraw it.
- If the reservation expires after 7 days, the maximum stays valid. The winner then confirms the payment again, as for a single bid.
- Tests play random auctions on MariaDB and check that the highest limit always leads, for at most one step more than the best limit of the others. Stripe is faked.

### Activity log

Laravel keeps a log of changes to artworks, lots, auctions and galleries in `activity_log`. NestJS now writes the same rows (`common/activity-log.ts`): the same fields, names and format, so one query reads the entries of both.

- The change and its entry are saved together or not at all.
- The entry names the signed-in user. Jobs and webhooks have no user, as in Laravel.
- A test reads the code and fails when something writes to one of these tables without the log.
- No page of either application shows the log. The table grows for ever, because Laravel does not schedule the command that removes entries after 365 days. NestJS does not remove any either.

## Section L: The website on NestJS (2026-12-30)

`resources/frontend` now works with the NestJS API only. It was built for the same routes, but expected other fields, statuses and addresses, so most pages failed or stayed empty. The copy in `resources/js/marketplace` still belongs to Laravel and retires with it.

- **Sign-in** uses the NestJS tokens. The access token stays in memory. The refresh token is in an HTTP-only cookie. A page load or a 401 renews the access token once, also when several tabs are open.
- **API answers** gained what the pages show: the artist and the image copies of an artwork, the lots of an auction with the lowest next bid, the works on view at a venue.
- **Impossible page numbers** (`page=0`, `per_page=-1`) mean the first page instead of an error.

Tried in a real browser against a local API and MariaDB, with test users: browsing, sign-in, a reload while signed in, sign-out, an offer, a new artwork, editing it, consignments, offers to manage, the library, a venue, a QR code, and the live connection of the auction room.

Not done yet:

- **A forgotten password cannot be changed**, as in Laravel. Neither application has a reset.
- **Nothing was uploaded to a real bucket.** See "Images" below.
- **The website is not deployed anywhere.** `deploy/Caddyfile` serves neither this build nor the NestJS routes `/api/v1` and `/socket.io`.

### Accounts

Registration has a page now, and a new user gets an e-mail with a link that confirms the address. An unconfirmed address blocks nothing, as in Laravel. The website shows a reminder that can send a new link. Tried with a local mail catcher and a real browser, not with a real mail provider.

Two routes in NestJS did not do what they said:

- Asking for a confirmation link used a table that no migration creates, so it failed. It would also have returned the code in its answer, which confirms any address. The link is now signed, works for 24 hours and goes only to the mailbox.
- Sign-in was meant to allow 10 attempts per minute, but the setting had no effect and only the general limit of 120 applied. The limits of Laravel now apply: 10 for sign-in, registration and checkout, 30 for bids and scans, 60 for visits.

`TRUST_PROXY` names the proxies that may report the address of a visitor. The default is a proxy on the same machine. With a proxy elsewhere it must be set, or all visitors share one limit.

### Images

An uploaded image is now checked and shown without manual work. The API opens the file when the browser reports it, stores the original under its own name, and makes the same three WebP copies as Laravel. The rules, the settings of the bucket and what is not verified are in `S3_SECURITY_VALIDATION.md`.

Differences from Laravel:

- The artist learns at once why a file was refused. The artwork keeps its old image until the new one is ready.
- The copies are made in the same request and not in a queue. One picture is processed at a time.
- A small picture is not enlarged, and a photo that was taken sideways stands upright.
- The staff route that accepted any key as an approved image is gone. So is the event that a scheduled job marked as done without making copies.
- `GET /artworks/{artwork}/images/url` gives the original to the artist and the staff.

### Scheduled work

Everything on the schedule of Laravel now has a counterpart, tested on MariaDB in `scheduler/scheduled-work-db.spec.ts`. Stripe, the mail server and the live connection are faked there.

| Laravel | NestJS |
|---|---|
| `outbox:dispatch` | `DomainEventsService`, every 30 seconds. New events were never picked up before, because they have no `next_attempt_at` |
| Listeners for accepted offers, requested changes and outbid bidders | `EventMailsService`. An event sends at most one e-mail, recorded in `notification_records` |
| `arteuction:check-operational-alerts` | `OperationalAlertsService`, every 5 minutes: log and the private live room `admin` (`subscribe-admin`, `admin:alert`) |
| `reconciliation:nightly` | `NightlyReconciliationService`, 02:00 UTC. It also catches up on the two days before |

Differences from Laravel:

- "You have been outbid" goes to the bidder who has just lost the lead, unless they have bid again or the lot has closed. Laravel writes to everybody who was ever outbid on the lot, after every bid.
- Transfers count as a positive amount in the comparison with Stripe, which reports them as negative. Payments that are not by card count too.
- The two checks of Laravel's queue tables are left out. NestJS has no such queue.
- A failed transfer reversal and a failed or different nightly comparison are alerts too.
- An event is tried for about a day, so an e-mail survives a mail server that is away for a night. After that an admin can start it again with `POST /ops/domain-events/{id}/retry`.
- What a recipient keeps is always their share without the refunded part. Before the payout a refund makes it smaller. After it, each refund takes its own part back. When it is not clear whether a transfer was made, the worker first looks for it at Stripe.
- **Before NestJS sends transfers, let the Laravel dispatcher finish its retries.** A row that was tried there has no mark by which NestJS could find the transfer. NestJS does not send such a row. An admin must look in Stripe and then retry it with `no_transfer_at_stripe: true`.
- A refund that fails after it was booked is only logged. Correct it by hand.
- The reservation of a bid is marked as expired only when Stripe confirms that no money was taken.

A transfer to an artist is no longer sent when Stripe's answer about an earlier attempt is unclear or missing. The row waits, and after five attempts an operator decides.

The live connection answered every message with an error, because the limit of requests per minute was applied to it too. So a live auction page never received a bid. The smoke test in CI now connects and follows a lot, as that page does.
