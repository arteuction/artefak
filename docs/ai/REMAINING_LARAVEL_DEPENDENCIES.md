# Remaining Laravel Dependencies — ARTeuCtion

_Written 2026-11-03. Sections A to E were brought up to date on 2026-12-30, in the last pull request of the stack; the later sections say when each part was done._

**Reading rule:** "implemented" means that code and tests exist, where it matters on a real MariaDB. It never means that it has run with the real Stripe, a real bucket or a real mail server. Parity is proven only by the gates in `LARAVEL_EXIT_PLAN.md` and `PRODUCTION_CUTOVER_PLAN.md`.

---

## Section A: Laravel responsibilities with NO NestJS code

| Responsibility | Laravel implementation | Risk if missing |
|---|---|---|
| PDF generation | `barryvdh/laravel-dompdf` | Settlement statements. NestJS makes them with PDFKit now. The tax receipt of a donor is JSON in Laravel, not a PDF |
| Admin UI | Filament 4.0 (8 resources) | Every resource has a page under `/admin` in `resources/frontend` now (Section K). **Still to be decided** whether they replace Filament |
| Commands that a person runs | 8 of 15 commands | None. `catalogue:import-csv` is `node dist/commands/import-artworks.js`, and `governance:health` is two operational alerts. Two commands only serve the tests of Laravel (`settlement:create-test`, `refund:create-test`). The others check the Laravel application itself and leave with it: `cultural:conformance`, `pilot:payment-rehearsal`, `pilot:readiness`, `release:gate`, `security:audit`, `supply-chain:audit`. All scheduled commands are ported (Section K, Scheduled work) |
| Screen for operational alerts | none | `/admin/operations` in `resources/frontend` shows them to administrators. NestJS also writes them to the log, and every admin with a confirmed address gets an e-mail once a day |

## Section B: NestJS stubs (route exists, returns placeholder)

Updated 2026-12-30. Most of the routes that were listed here now work (Section K). What is left:

| Area | State |
|---|---|
| `GET /artworks/{artwork}/iiif/info.json` | 501. It describes an image server, which neither application has |
| Confirming a sell-now payment by hand | 501 on purpose: only Stripe confirms payments |

## Section C: Works in the tests, never tried for real

| Integration | What is still unproven |
|---|---|
| Stripe: checkout, bids with 3-D Secure, transfers, refunds, reversals, payouts | Everything that Stripe itself does. The tests fake its API. Needs test mode (P0.4) |
| Stripe: cancelled reservations | Which events a card reservation causes that is given back or only partly taken (`charge.refunded` with `captured: false`, `refund.*`). To be looked at in test mode first, because every outbid bidder causes them |
| Stripe webhooks | 30 days next to Laravel with the same events |
| Settlement | Real past sales. 1,200 made-up cases give the same amounts as Laravel |
| Scheduled work | 14 days next to Laravel. Several instances at once are tested, load is not |
| Images and book files | The bucket of a cloud provider. CI uploads an image to an S3 server of its own (Section N). Without its settings the API answers 503 and does not start in production |
| E-mail | A real mail server, and whether the e-mails arrive |
| Realtime | Many visitors at once. After a lost connection the page reads the auction again |
| Search | Real data. Laravel's `cursor` parameter is not carried over: Laravel never gives out a first cursor |
| Accounts | Real Laravel users. The format of their passwords is tested |

---

## Section D: Rebased effort estimate

1 day = one focused day of one experienced developer, with tests. **Confidence: low.** The numbers of 2026-11-11 (193 to 313 days in all) were made before most of the work was done; these replace them.

| Work | Days | Needs first |
|---|---|---|
| Merge the open pull requests, with a look at each | 3–5 | You |
| Staging server | 5–8 | Hosting decision |
| Rehearsal with Stripe in test mode, and what it finds | 5–10 | Staging server |
| Real bucket and mail server | 2–4 | Accounts there |
| Admin panel: what the first users miss | 1–4 | Staging server |
| Taking the money of winning bids | 2–4 | Decision L4 |
| Comparing answers of Laravel and NestJS | 5–8 | Staging server |
| Load test on server hardware, and what it finds | 2–5 | Staging server |
| Stripe in shadow mode | 5–10 | Production events |
| Moving the domains one by one, with the new website | 15–25 | Everything above |
| Monitoring | 3–5 | Staging server |
| **Together** | **48–88** | |

### Calendar floor (independent of headcount)

Stripe shadow comparison (30 days) + post-cutover webhook monitoring (30 days) + Stage 4 stabilisation (30 days) are elapsed-time gates. **Laravel retirement cannot happen sooner than roughly three months after Stage 2 is complete**, however many developers work in parallel. Any estimate shorter than that ignores `LARAVEL_EXIT_PLAN.md` acceptance criteria 3 and Stage 4.

---

## Section E: Next steps

1. Merge the open pull requests, the lowest first.
2. Decide about L4, and whether the pages under `/admin` replace Filament.
3. Set up the staging server. Then P0.4 (Stripe) and the load test.

The amounts of both applications are compared in `tests/Fixtures/settlement-vectors.json`: 1,200 sales, books, co-author splits and refunds, with the amounts that Laravel gives. PHPUnit and Jest both check the file, so neither side can change alone. One known difference: when two co-authors have exactly equal remainders, Laravel can give the last cent to the later one, because it compares with floating point. NestJS gives it to the first, as the rule says. The sum is always the same.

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
| O3 | Race: a refund arrives while a transfer is `processing`, then the transfer succeeds, and no reversal order is created | Fixed in NestJS 2026-12-30: the order is created when the transfer is recorded |
| ~~O4~~ | `refund.created/updated` events not routed; a refund first seen as `pending` is never looked at again | Fixed in NestJS 2026-12-30 |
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
| L2 | The split of the price of a book | Needs a decision: 70/15/15 or `library_80_10_10` |
| L3 | The order in which Stripe sends the events of a book purchase | Fix together with L2. NestJS accepts both orders |
| L4 | When the money of a winning bid is taken | Needs a decision: automatically when the auction closes, or by an admin |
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
| L28 | What an erasure removes | NestJS also clears the artist profile and the addresses of scans. Delivery addresses, the IP addresses of bids and consents, an uploaded identity document, and the reason of a decision about an artist that the audit log kept (new decisions no longer copy it there) stay. Needs a decision, with legal advice |
| L32 | The QR code of a lot opens `/lots/{id}`, a page that neither frontend has | NestJS opens the page of the artwork |

**Open, in NestJS:**

| # | Gap |
|---|---|
| G8 | Buying a paid book answers 503 until L2 is decided. The code is ready and tested with `library_80_10_10`: set `bookProfile` in `library.service.ts`, and add the profile to `split-profile.ts` if it is a new one. Free books work |
| G9 | Auction checkout sessions required the item status `won`, which does not exist, so the endpoint always refused. Winning bids are paid by capture. Removed (Section M) |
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

The seller can waive the reserve or make a counter-offer (added 2026-12-30). Waiving sets the winner and marks the art lot as sold.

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
| Gallery details | Staff, or a gallery `manager`. The status only staff |
| Gallery staff | Staff, or a gallery `owner` (`manager` may change roles, but not those of owners) |

Fixed on the way: submitting an artwork wrote a status that is not in the database, activating a revision left the previous one active, and updating a gallery accepted any column, including the Stripe account.

Differences from Laravel: `admin` and `operator` can add gallery staff, because otherwise a gallery without an owner can never get one. Removing the last owner, or giving them another role, is refused for everybody.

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

Public image addresses need `AWS_URL` and the WebP copies, which NestJS makes when an upload is confirmed. The bucket must not allow public reads of `quarantine/`.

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

- **No e-mail was sent with a real mail server**, also not the link for a forgotten password (`/forgot-password`, `/reset-password`).
- **Nothing was uploaded to a real bucket.** See "Images" below.
- **The website is not deployed anywhere.** `deploy/Caddyfile` serves neither this build nor the NestJS routes `/api/v1` and `/socket.io`.

### Accounts

Registration has a page now, and a new user gets an e-mail with a link that confirms the address. An unconfirmed address blocks nothing, as in Laravel. The website shows a reminder that can send a new link. Tried with a local mail catcher and a real browser, not with a real mail provider.

Two routes in NestJS did not do what they said:

- Asking for a confirmation link used a table that no migration creates, so it failed. It would also have returned the code in its answer, which confirms any address. The link is now signed, works for 24 hours and goes only to the mailbox.
- Sign-in was meant to allow 10 attempts per minute, but the setting had no effect and only the general limit of 120 applied. The limits of Laravel now apply: 10 for sign-in, registration and checkout, 30 for bids and scans, 60 for visits.

A person changes their own account on `/account` (tested on MariaDB in `auth/account-db.spec.ts`):

- **Password** (`POST /auth/change-password`): needs the current one. Every other session ends, in both applications, and the person gets an e-mail.
- **E-mail address** (`POST /auth/change-email`, then `POST /auth/confirm-email-change`): needs the current password. The address changes only when the link in the new mailbox is opened by somebody who is signed in to the account, so a typing mistake does not give the account to a stranger. The link works once and for one hour. The old address gets a notice, and links that were sent to it before stop working.
- **Name** (`PATCH /me`), **sign out everywhere** (`POST /auth/logout-all`, now also the sessions and tokens of Laravel) and **a copy of the data** (`GET /me/export`, now also the artist profile, applications, consignments, sales, deliveries, books, reviews and consents). Access tokens of other devices still work for up to 15 minutes after signing out everywhere.
- **Deleting the account** (`POST /me/erasure-request`): needs the current password now, also under `/my`. It is refused while the person leads an undecided auction, has a work for sale, or takes part in a sale that is not paid or delivered. A sale whose whole payment was given back does not count. Their open offers and consignments end, and prepared lots are archived. The log of sign-ins loses their IP addresses. Their works stay public without the name. The share of an artist that was never paid out does not prevent it, because no code settles those lines yet. The page asks the person to write first.

The current password can be tried 10 times an hour for one account.

`TRUST_PROXY` names the proxies that may report the address of a visitor. The default is a proxy on the same machine. With a proxy elsewhere it must be set, or all visitors share one limit.

### Images

An uploaded image is now checked and shown without manual work. The API opens the file when the browser reports it, stores the original under its own name, and makes the same three WebP copies as Laravel. The rules, the settings of the bucket and what is not verified are in `S3_SECURITY_VALIDATION.md`.

Differences from Laravel:

- The artist learns at once why a file was refused. The artwork keeps its old image until the new one is ready.
- The copies are made in the same request and not in a queue. One picture is processed at a time.
- A small picture is not enlarged, and a photo that was taken sideways stands upright.
- The staff route that accepted any key as an approved image is gone. So is the event that a scheduled job marked as done without making copies.
- `GET /artworks/{artwork}/images/url` gives the original to the artist and the staff.

### Admin pages

Every Filament resource has a page under `/admin` in `resources/frontend`. The table in `LARAVEL_EXIT_PLAN.md` says what each can do. Tested on MariaDB in `admin/panel-db.spec.ts`.

- `PanelService` gives the lists that no route of Laravel has: artworks, auctions and evidence of every status, consignments and disputes with the names of the people. Operators cannot read them, as they cannot open Filament.
- `POST /admin/artwork-evidence/{id}/review` verifies or rejects evidence once. `PATCH /admin/artwork-evidence/{id}` shows verified evidence to everybody or hides it again, but never sensitive evidence. Both write to the audit log. Visitors see the type, issuer and date, not the document and the notes, in both applications.
- A change of a role can say which role the admin saw (`current_role`). When a colleague was faster, the answer is 422.
- When the server refuses something, the reason and the written text stay on the page until the admin asks for the new state.
- Filters that NestJS ignored now work: role and e-mail of users, status of transfers, consignments and disputes, type of disputes.
- `POST /artworks/{artwork}/evidence` lost the date and the document of the evidence. It keeps them now, and refuses an unknown type with 422.
- A search for `%` or `_` looks for that sign. It used to match everything.

### Running an auction

`AuctionAdminService`, tested on MariaDB in `admin/auction-admin-db.spec.ts`. The old routes keep their addresses. What is different:

- The answers are `{ data }`, as in Laravel. Removing a lot answers 204.
- An auction can change only as a draft or when it is announced. After the start nothing changes any more, not even its rules.
- The slug comes from the title. A sent slug is ignored.
- A lot joins an auction only when it can be sold there: status `catalogued`, `scheduled` or `active`, sale mode `auction` or `hybrid`, the same currency, and in no other waiting or open auction. Without `lot_number` it gets the next number.
- A bid below the reserve price stays with the seller to decide. Such a lot joins another auction only with `decline_bid: true`, which declines that bid. The same happens when the lot is sold at a fixed price or with an accepted offer. The reserved money of that bidder is then free (`auction/undecided-bids.ts`).
- An auction starts only when every lot can still be sold and its end is still to come.
- New: `GET /admin/auctions/{id}`, `GET /admin/auctions/{id}/available-lots`, `GET /admin/lots`.

Without a ruleset, or with one where `reserve_enabled` is off, reserve prices do not count. Such an auction is not published or started with a lot that has a reserve price, because its seller was promised to decide about a lower bid.

Stored but without effect in NestJS: `anti_sniping_seconds`, `extension_seconds`, `counter_offer_enabled`, `seller_approval_required`. The page with the rules leaves them out.

### Becoming an artist

Until now an application in NestJS was only stored as a draft, and an approval changed nothing else. So nobody could become an artist on the new website. Tested on MariaDB in `artist-application/artist-application-db.spec.ts`. The steps:

1. A signed-in person describes themselves (`/dashboard/profile`, `POST /my/artist-profile`) and sends the application (`POST /artist-applications`). It becomes `submitted` and the profile `under_review`. One application waits at a time.
2. An admin or operator approves or rejects it (`/admin/applications` for admins). A rejection needs a reason, which the person sees. Nobody decides about their own application.
3. An approval makes the profile public and turns a `buyer` into an `artist`, who can add works. Other roles stay as they are. The audit log keeps both.
4. The person gets an e-mail with the decision. After a rejection they can apply again.

**In Laravel the role is given separately.** A person who was approved there may still be a `buyer`. An admin can change that in `/admin/users`.

### What a seller can do

On the website: `/dashboard/sales` and "Sell" at every listed work. Tested on MariaDB in `art-lot/lots-consignments-disputes-db.spec.ts`, `scheduler/lots-and-transfers-db.spec.ts` and `sell-now/sell-now-db.spec.ts`. Routes for it:

- `GET /my/lots`: what the signed-in person sells, with the reserve price, the auction, the number of open offers and a bid that waits for their decision.
- `POST /reserves/{id}/decline`: the seller keeps the work. The bid ends, and the reserved money of the bidder is freed.
- `POST /art-lots/{id}/transitions/withdraw`: the seller takes a lot back, or the staff does it. It becomes `archived`, and its open offers are refused. Not while it is in an auction or a bid waits for a decision.
- `POST /art-lots/{id}/end-unpaid-sale`: staff only. The lot becomes `unsold`, the offer `expired` or the won lot `payment_failed`.

Rules:

- One work is in one unfinished lot at a time, also through a gallery.
- A sold work cannot be sold again before the buyer has it, unless the whole payment was given back, or the staff has ended a sale that nobody paid. Of older sales it does not matter how they ended.
- The staff ends an unpaid sale only after Stripe has closed the way to pay (the payment page, or the payment of a winning bid). When Stripe refuses or does not answer, nothing changes. A winner keeps their time to pay (`payment_deadline`), and a win does not end while money is reserved on the card, because it can still be taken.
- `is_original`, `edition_number` and `edition_total` cannot change while the work is for sale or after a sale, because the owner and the number of copies depend on them.
- A `sold` work that is for sale again becomes `listed`.
- An edition without a number stands for all its copies. It can have as many lots as copies (`edition_total`), stays with the artist, and is `sold` after the last copy.
- A gallery cannot sell a work that has a new owner since the consignment began.
- Nobody bids on, buys or makes an offer for their own lot. That includes a work that somebody else sells for them.
- When a lot is sold, the other open offers for it are refused.

### Scheduled work

Everything on the schedule of Laravel now has a counterpart, tested on MariaDB in `scheduler/scheduled-work-db.spec.ts`. Stripe, the mail server and the live connection are faked there.

| Laravel | NestJS |
|---|---|
| `outbox:dispatch` | `DomainEventsService`, every 30 seconds. New events were never picked up before, because they have no `next_attempt_at` |
| Listeners for accepted offers, requested changes and outbid bidders | `EventMailsService`. An event sends at most one e-mail, recorded in `notification_records` |
| `arteuction:check-operational-alerts` | `OperationalAlertsService`, every 5 minutes: log, the private live room `admin` (`subscribe-admin`, `admin:alert`) and an e-mail. Every admin with a confirmed address gets it once a day for each kind of problem, for as long as it stays. It has numbers and no names |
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

## Section M: The answers of both applications compared (2026-12-31)

A route can exist, work and still answer something else than Laravel. `apps/api/scripts/compare-answers.mjs` asks both applications every GET route of Laravel, as a visitor, a buyer, an artist and an admin, with rows of the same database, and says where status or fields differ. It needs both servers on the throwaway database (see the top of the file). A report can contain what only some people may see, so it is not published and CI does not make one.

It cannot say which answer is right. Everything it found was compared with the code, and the parts below were then written again. They now have in common:

- **Every field is checked before it is stored.** A wrong one gives 422 with its name. It used to give 500, or was ignored. A request without a body counts as empty.
- **Lists have pages** with `meta`, also the filters are checked, and a number that no row can have gives 404.
- Rows get `created_at` and `updated_at`, which the lists are ordered by.

### Places and collections

Tested on MariaDB in `venue/places-db.spec.ts`.

- **Collections** are `private` at first. `public` ones are listed, an `unlisted` one opens only with its slug. Only its owner changes a collection, not even an admin. A collection shows no drafts of other people.
- **Institutions**: visitors see the active ones. The address of their interface and their Europeana number are for admins. A work is linked once in the same way from the same day.
- **Exhibitions** start inactive, so the page of the venue shows their works only after somebody activates them. Tagging replaces all goals of the exhibition.
- **Venues**: the map shows open venues with coordinates.
- **Transfers of ownership** are visible to the two people and to admins. Operators see only their own.
- **A slug** comes from the title, stays when the title changes, and is never only digits, because digits are read as an id. Institutions are the exception: they are looked up by slug first.

### Donations and impact

Tested on MariaDB in `impact/giving-db.spec.ts`. Donations, the ledger and impact events stay three separate records: nothing here writes to two of them.

- **Donations**: the tax data comes from the recipient and the law (`DEDUCTION_BPS`), never from the donor, and stays as it was when the recipient changes. The amount is in whole cents, at least 1 EUR, always in EUR. A donation names at most one sale as its source. People see their own donations, admins see all. An operator sees only their own.
- **No donation is paid for yet.** `POST /donations` records what somebody wants to give, as `pending`. Neither application takes money for it or confirms it.
- **Recipients**: visitors see the active ones, without the Stripe account. The number of the organisation (`eik`) does not change.
- **Impact projects**: nobody sets the collected amount by hand. The list says how much evidence and how many active partners a project has. Where a document is stored is for staff.
- **SDG claims of a work**: one for each goal. Sending it again replaces the text, and staff must look at it again. Staff decide once, with `decision` (`approved` or `rejected`) and an optional `review_note`; a decision is in the audit log. A reviewer sends the `updated_at` of the text they have read, so a text that was changed in the meantime is not approved unseen.
- **Rights of a work**: the licence must be an SPDX identifier, and the resale royalty is stored (at most 50%).
- **Revisions of a work** keep all seven fields of Laravel. Two at the same time get two numbers.

### Galleries, payouts, watchlist and disputes

Tested on MariaDB in `gallery/galleries-payouts-db.spec.ts` and `art-lot/lots-consignments-disputes-db.spec.ts`.

- **Galleries**: the list shows active ones, unless `status` asks for others. The page of a gallery has its venue, up to 20 lots, the exhibitions of the venue and the names of its staff. Nobody gets the Stripe account from these routes. Only `admin` and `operator` change the status.
- **Staff of a gallery**: the last owner can neither be removed nor get another role. Changes happen one after the other, so two owners who leave at once do not leave the gallery without one. A person who gets an earlier role again uses its old row. A manager appoints no owners.
- **Payouts** (`/payouts/artist`, `/payouts/gallery/{gallery}`) only read. The summary is for each currency and says what waits, what was sent and what was given back. The three add up to the whole share, also when only a part of a sale was given back. Authors see their shares of books too: these lines now carry the number of the user.
- **No line belongs to a gallery yet.** A sale is divided between the artist, the fund and the operations. A gallery gets a page that stays empty until it is decided what it receives.
- **The share of an artist from a sale of art is recorded, but nothing pays it out yet.**
- **Watchlist**: every entry has the title and picture of what is watched. `subject` is `null` when it is not public any more, and what is not public cannot be added.
- **Disputes** show the names of the person who opened it and of the one who works on it. A person has one open dispute of a kind about the same thing. Those of other people do not stand in the way.

### Bids, lots, consents and reports

Tested on MariaDB in `answers-db.spec.ts`.

- **History of bids** (`GET /auction-items/{item}/bid-history`) needs a login. While the lot is open, people see their own bids, and all of them when it is decided. No list says which bids were automatic, because others would learn that the leader has a maximum.
- **A win** is found by the winning bid too, because a lot that was closed by Laravel has no `winner_user_id`. The winner can then give the address for the delivery.
- **A won lot has no payment page.** The route for one was removed. It asked for a status that does not exist, so it always refused. Bids are paid with a reserved amount.
- **A lot whose split profile does not exist** cannot be put into an auction, and an auction with such a lot cannot be published or opened.
- **Prices are in EUR only**, for lots, auctions and books, because only sales in euro can be settled. Staff can set an older book to EUR.
- **Lots** keep the split profile. Only staff choose another one than the standard, and only for an auction, because offers and fixed prices are always divided by the standard profile. A lot of a consignment is made with `POST /consignments/{consignment}/create-lot` only.
- **Offers for a lot** show the seller who made them, with the note. A buyer sees only their own.
- **Consignments**: the public list was removed, because an agreement between an owner and a gallery is private. The parties, the gallery and the staff see it. `GET /ops/active-consignments` is for admins.
- **Consents** are the proof under the GDPR. They keep the address of the visitor, the browser and the dates. Only an active version can be accepted. Asking twice to withdraw keeps the first date.
- **Identity documents** cannot be sent with an application (422), because there is no private upload for them. Staff and the applicant see whether one was sent through Laravel (`has_id_document`), not where it is.
- **Reports of the staff** have pages and a total. A transfer says for which sale and whom it is.
- **Health** (`GET /health`): 503 when the database does not answer, so a container that can answer nothing gets no visitors. `APP_VERSION` names the build. No limit applies to monitors.

## Section N: A new installation without Laravel (2026-12-31)

`docker-compose.nestjs.yml` starts the website, the API, the database, files and mail without PHP. The CI job "A new installation without Laravel" does it for every pull request and uses the result from outside with `apps/api/scripts/check-installation.mjs`: pages, an account, the first admin, an image that is uploaded, checked and shown, and a message. `STAGING_DEPLOYMENT_GUIDE.md` says how to use it.

- **The tables no longer need Laravel.** The first Prisma migration, `0_laravel_baseline`, was empty and now holds all tables that the Laravel migrations create. `prisma migrate deploy` makes a new database with it.
- **Laravel still decides about the tables until it is retired.** Its migrations and the baseline must say the same, and CI compares them. After a new Laravel migration: make an empty database with `php artisan migrate`, then `node scripts/schema-sql.mjs --write` in `apps/api`. A database that is in use already also needs the same change as a new Prisma migration if it no longer gets Laravel migrations.
- **A database that Laravel has made** needs `npx prisma migrate resolve --applied 0_laravel_baseline` once, before the first `deploy`. Without it `deploy` stops (P3005) and changes nothing. Where that was done before, nothing has to be repeated.
- **All tests of the API in CI run on a database that only Prisma has made.**
- **The first admin** of an empty installation: `node dist/commands/first-admin.js <e-mail>`. It refuses where there is an admin.
- **The bucket**: `node dist/commands/prepare-storage.js` makes it with the settings that the API relies on.
- **The places of Bulgaria**, which venues need: `node dist/commands/load-places.js`, once, with the data of Laravel's `GeoSeeder` (`apps/api/data/bg-geo.json`). The container that makes the tables does it. The lines and stops of the Sofia metro (`MetroSeeder`) are not loaded, because no route of NestJS reads them. Categories of books (`BookCategorySeeder`) are made by the staff.

Not shown by this: payments (the check has no key of Stripe), a certificate and a real domain, a storage of a cloud provider, and moving existing data.

## Section O: Before an existing database is moved (2026-12-31)

`node dist/commands/check-data.js` (in `apps/api`, with `DATABASE_URL`) says which rows need a person before NestJS takes over. The connection refuses to write, and the output has only names of checks and numbers of rows. It ends with 1 when something has to be done first:

- **Migrations** of Laravel or of the API that did not run, or that the API does not know.
- **Work that one application has started and only the same one can finish**: jobs in Laravel's queue, transfers and reversals that were started or tried, events from Stripe of the last day that are not finished (7 days for winning bids).
- **Money that can be put right now**: a paid offer without a settlement, a refund that is not written down, a sale whose parts are not the whole or with more given back than paid.
- **A lot that is open for bids and could not be settled** once somebody wins it.

Other things are only named, because waiting for them would not help. They can be put right in NestJS after the move, or they need a decision:

- **Rows that the API refuses**: something for sale, or won and not paid, in another currency than EUR or with a split profile that does not exist or does not fit.
- **Payments that need a decision**: a paid bid or book without a settlement, a paid offer in another currency than EUR or without an event that says that the money came, an offer that somebody confirmed by hand, and a payment that Stripe reports and that belongs to no paid sale.
- **What Laravel has given up**: older events from Stripe that are not finished, and refunds that have been waiting for more than 10 days.
- **Shares of recipients with an account at Stripe**: a share that was stopped although a part of it is still owed, and a refund that was not taken back from a share that was already sent.

**A payment without a settlement**: its event from Stripe counts as processed, so nothing looks at it again, and Stripe sends an old event again only for 15 days (30 with its command line tool). The event is still in `webhook_events`:

- `node dist/commands/process-event.js --offer <number of the offer>` writes the settlement of a paid, delivered or closed offer, and after it the refund when there was one. The offer keeps its status.
- `node dist/commands/process-event.js <number of the event> --again` does the same for any other event, such as the checkout of a book. It says so and ends with 1 when money came and no sale can be settled with it. A book with a split profile that does not exist stays without a settlement until L2 is decided.
- It only writes down whose money it is. No transfer is made, as for every sale of art or of a book: nothing pays those shares out yet.
- The sale gets the date of that day. The nightly comparison with Stripe then reports this one day as different, and the admins hear of it for up to 30 days. Do all of them on the same day.
- The command never takes money: it refuses the event that captures the winning bids of an auction. Nothing writes the settlement of a bid whose money was taken by hand.

**Past sales**: `node dist/commands/check-sales.js` (also read-only, `--from=2026-01-01` for a part of them) calculates every sale and every refund again and compares them with what was written down: the price and the profile with the offer or book, the price with the bid, the shares, each line, each entry of the ledger and the status. It prints numbers of rows and amounts, and ends with 1 when something differs or when there are no sales. It replaces the "10 past transactions" of `PRODUCTION_CUTOVER_PLAN.md` with all of them. It was tried on 390 sales with 774 refunds (180 of them of a few cents) that the code of Laravel wrote in the throwaway database. It does not check how co-authors divide their part, because their shares may have changed since.

The command sees Laravel's queue only when it is in the database. With `QUEUE_CONNECTION=redis`, let the worker finish it first.

It also names lots that are open for bids now, passwords in another format, images without small copies, and no admin with a confirmed address.

It has never looked at the production database. Its tests make such rows in the test database and take them back.

## Section P: A large amount of data (2027-01-01)

Ten rows do not show a slow query. `scripts/large-database.mjs` (in `apps/api`) fills an empty throwaway database with what a busy platform has after some years: 20,000 people, 30,000 works and lots, 400 auctions with 16,000 items, 320,000 bids (5,000 of them on one lot), 20,000 sales, 60,000 events from Stripe with their text, and 250,000 changes in the log. Then it asks every GET route as a guest, a buyer, an artist and an admin, and runs every background job once. CI does the same after the tests.

What it found, on a slow computer with 256 MB for the database:

| | before | after |
|---|---|---|
| The check for problems, every 5 minutes | about 2 s, and longer with each event from Stripe | 0.2 s |
| `/artworks`, only the query of the first page | 39 ms | 0.4 ms |
| `/art-lots` with 20 visitors at once | 55 answers a second | 160 a second |
| The slowest of 636 questions, one after the other | 1.5 s | under 0.2 s |
| `check-data.js` (Section O) | did not end | 10 s |

`check-data.js` read all events from Stripe again for each paid offer, and now reads them once. `check-sales.js` needs 14 s for 20,000 sales. For the rest there are three indexes (`20270101000001_add_list_indexes`): the newest works, the newest lots that are not finished, and the events from Stripe by status. They change no answer, and Laravel can use them too.

Not fast yet: the number of all works under the list of `/artworks` is counted each time. With 30,000 works and 20 visitors at once, one process gives about 27 such pages a second, and 30 to 260 of the other public pages. That is enough for now.

Not measured: placing a bid on a lot with thousands of bids, because it needs Stripe, and the pages of the website.

## Section Q: A backup, and what a restore cannot bring back (2027-01-01)

`deploy/nestjs/backup.sh` saves and restores the database and the files of `docker-compose.nestjs.yml`. CI deletes the whole installation for every pull request and gets it back: the sum of every table and of every file is the same, the same person signs in, and the pictures are there (`apps/api/scripts/check-backup.mjs`). It also puts a backup in place of an installation that is in use, and repeats a restore that was interrupted. Then it stops the database for a while: the API says that it is not well, and goes on by itself when the database is back.

A restore goes through these steps, and a note in the volume of the secrets says where it is, also after a new start of the computer:

| The note | The API | What ends it |
|---|---|---|
| `restoring` | does not start, because the data is not complete | the same `restore` once more |
| `restored` | works without background jobs; the website is closed | `backup.sh catch-up`, which `restore` uses by itself |
| `caught-up` | works without background jobs; the website is open | `backup.sh start-jobs`, after somebody has read what `catch-up` said |

A backup of last night does not know what happened today, but Stripe and the buyers do. `catch-up` uses `node dist/commands/after-restore.js`. It never takes money, and it can be used again when it stops in the middle:

- **Numbers.** New rows get numbers that are higher by 10,000. Otherwise a new offer would have the number of a lost one, and Stripe would take it for the old one.
- **Payments.** It asks Stripe for the events of the last 30 days and processes those that are not finished here: first sales, then refunds and payouts. An offer that was paid on a page that is newer than the backup is found too, when the price is the same and the offer is older than the page. The same holds for a page that is paid only after the restore.
- **Payments without a sale.** The offer, purchase or bid was made after the backup, so nothing here belongs to the money. It names the payment, the amount and the work, and takes the work off sale ("approved"), so that nobody buys it a second time.
- **Transfers.** One that waits here may have been sent after the backup. Stripe keeps the number of our row with each transfer: such a row gets the mark of its transfer, and the background job finds it and sends nothing. When only the recipient and the amount are the same, the row becomes "failed" and a person decides. All of this is before the refunds, because a refund has to take back what was sent.
- **Auctions.** It says how many bids are lost and which auctions run. `--auctions-until=<moment>` gives them a new end, so that people can bid again; an auction gets none when somebody has paid for a lot of it. A winner who has reserved the money again after the backup is not asked once more.

Nobody can bring these back, so somebody has to think of them:

- People who registered after the backup, and everything that was written in that time. A password that was changed is the old one again.
- **People who were erased after the backup are there again.** Keep the numbers of erased accounts outside the database, and erase them once more.
- Payouts of connected accounts: their events belong to those accounts, and the command asks only for our own.
- Some messages are sent a second time, such as the confirmation of a payment.

Tried with a database and events that the tests make. Never tried with the real Stripe, nor with a backup of the production database.

## Section R: Rules that came out of a review of the whole API (2027-01-01)

Every controller, guard and money path was read by two reviewers, and each finding was checked by another one. What works differently since then:

- **Consignments.** When one is for a gallery, the gallery has to approve it before it starts. A lot that the owner or consignor makes from it is a draft and goes the same way as every other lot; only staff and an owner or curator of the gallery put it on sale at once. Nothing can be sold before the consignment begins or after it ends: a lot of it cannot go into the catalogue, on sale or into an auction then, nor be bought or offered for. Bids of an auction that runs already count. The owner can change and submit a draft lot, also when somebody else hands the work over. Somebody who was named by number is shown without a name to the other side.
- **Offers and purchases.** Buying at a fixed price needs a confirmed e-mail address, and nobody can have more than three works that are not paid. One person can make three offers a day for a lot. No amount can be higher than Stripe takes in one payment (999,999.99).
- **Staff** may answer for a seller, which the audit log keeps, but never about their own offer or bid, and never for a buyer: a counter-offer is accepted only by the buyer.
- **Reserve price.** The answer to a change of a lot does not have it any more.
- **Roles.** A changed role ends the live connections of that person.
- **Events of connected accounts** count only for payouts, and the currency of a paid offer has to be the right one.
- **Bids with a confirmed payment.** Two requests with the same payment wait for each other.
- **Books.** When the whole price is given back, the download ends. Somebody who paid twice keeps the book when one payment is given back. Open: for a book with tax the settlement has the price without tax, so a refund of the whole price is refused and stays visible as a failed event. How tax is given back has to be decided together with the split of books.

Open, because somebody has to decide: how long a buyer may take to pay, how long a seller may take after a reserve that was not met, and whether staff of a gallery may bid on its lots.

## Section S: Payments disputed at the bank (2027-01-01)

A buyer can ask the bank for the money back (a chargeback). The table `payment_disputes` (migration `20270101000002`, only NestJS writes it) keeps one row for each dispute of Stripe. The endpoint at Stripe has to send `charge.dispute.created`, `.updated`, `.closed`, `.funds_withdrawn` and `.funds_reinstated` too.

- While a dispute is open, and after it is lost, the work is not delivered, the sale is not closed and no share is paid out. A book that was bought with this payment cannot be downloaded, unless we gave it as well. A transfer that waits is asked about again every hour, and that is no attempt. One that was tried before is looked for at Stripe first, because it may have been sent. After `won`, `warning_closed` or `prevented` everything goes on.
- Admins get the alert `payment_disputed`, and the page of settlements shows the amount, the reason and the last day for an answer. The answer itself is given in Stripe.
- Events can come twice, late, or before the sale is booked. An older one changes nothing.

Open, because somebody has to decide: who bears a lost dispute and the fee of the bank. Until then the ledger stays as it is, shares that were already paid out are not taken back, and the nightly comparison with Stripe can show a difference.

## Section T: The staff finishes sales on the website (2027-01-01)

The routes for shipping, delivery and closing existed, but no page used them. Admins now have two lists:

- **Deliveries** (`GET /admin/deliveries`): lots that were sold in an auction, with the address that the winner gave. The staff records the carrier and the tracking number, and later the delivery. With the delivery the winner becomes the owner.
- **Direct sales** (`GET /admin/direct-sales`): works that were sold at a fixed price or by an offer. The staff records the delivery and closes the sale, which makes the buyer the owner. Since 2027-01-02 the buyer gives an address here as well (Section U).

The server still refuses a step when the payment was given back or is disputed.

Admins also have pages for the library: books with their description, price, categories, authors and files, the readers and how they got a book, and the reviews that wait. People are chosen by their e-mail address. The lists are `GET /admin/books`, `/admin/book-entitlements`, `/admin/book-reviews` and `/admin/book-categories`. A book can have categories now (`category_ids`), which no route could set before. A file goes from the browser to the storage, and the server publishes it only when its SHA-256 is the announced one. The price of a published book cannot be removed unless the book becomes free.

E-mails that go out now as well: to the winner and the seller when a lot is sold in an auction, to the seller when the highest bid stays below the reserve price or an offer comes in, to the buyer when the seller names another price, and to the winner when the work is on its way. Each person gets each of them once. The reserve price is in none of them.

Galleries, venues, exhibitions and city routes have pages as well, so a place does not need a request by hand any more. Admins make and change them, choose a town, a venue or a work by its name, give roles in a gallery, and publish a route with its stops. New routes of the server: the lists and single records under `GET /admin/galleries`, `/admin/venues`, `/admin/exhibitions` and `/admin/artmetro/routes`, `GET /admin/localities`, and the labels of an exhibition (`POST /admin/exhibitions/{id}/labels`, `PATCH` and `DELETE /admin/labels/{id}`, `GET /admin/labels/{id}/code` for the QR code). The token of a label is random and never changes, because it is printed. The goals (SDG) of an exhibition have no field, because no page shows them.

A venue has opening hours, a short text for each day, and its page shows them. A seller sees for a sold work the price and whether the buyer has paid, the work is on its way, or the buyer has it.

## Section U: A direct sale is sent like a won lot (2027-01-02)

A buyer of a direct sale gives an address on the page of their offers after the payment, and can correct it until the work is sent (`POST /sell-now-offers/{id}/shipping-address`). The staff sees it under **Direct sales** and records the carrier and the tracking number (`POST /sell-now-offers/{id}/ship`). The seller sees that the work is on its way, but never the address. A buyer can also fetch the work: then the staff records the delivery without a shipment.

The address is in a table of its own, `direct_sale_deliveries` (Prisma migration `20270102000001`), which Laravel does not know. The status of the offer stays `paid` while the work is on its way, because the column has no other word for it.

The buyer and the seller get an e-mail when a direct sale is paid, and the buyer one when the work is sent. They go out with the other e-mails of events, so a mail server that is down for a while loses none of them. Before, the buyer got one that named the work only by the number of the offer.

## Section V: People can report a problem (2027-01-02)

The server could take disputes, but no page let anybody open one. Now there is **Report a problem** beside every bought work that was paid or won and beside every sold work, and `/reports` shows what somebody has reported and our answers. The staff sees the title of the work in its list of disputes.

- The text with which the staff resolves or dismisses a dispute goes to the person who opened it by e-mail. The form says so.
- Admins hear about reports that nobody has looked at for a day (`report_waiting`), together with the other alerts.
- The download of the own data contains the reports.
- `GET /disputes?mine=1` gives staff only their own.

A report does not stop a delivery or a payout. Only a dispute at the bank does that. Whether a report should do it too is a decision for the owner of the platform.

## Section W: What people missed on the website, and rules for works and galleries (2027-01-02)

**New pages.** `/bids` (every lot on which somebody has bid, and how it stands), `/watchlist` and the button **Keep**, `/library/mine` with the files, reviews of books, `/artists`, `/galleries`, `/galleries/{slug}`, `/metro/routes/{id}`. The page of a work has a button to buy it at its fixed price and a link to its auction. Long lists have pages. For sellers: `/dashboard/income`, `/dashboard/artworks/{slug}/consign` (give a work to a gallery), and changing, publishing and hiding a listed work. People of a gallery see the consignments that were offered to it, and its owner and curator approve them there.

**Answers that changed.** `GET /my/bids` and `/me/bids` have one row for each lot, not for each bid. `GET /artworks/{artwork}/lots` also has `auction`, `own` and `buy_now_expires_at`, `GET /my-books` has `has_page`, the stops of a route have the address of their venue, and a venue has its open exhibitions. `GET /watchlist` takes `subject_type` and `subject_id`. `GET /consignments` also has the rows of the galleries at which the reader works, with the owner and the steps that the reader may take (`can_start`, `can_sell`, `can_end`, `can_review`). `GET /payouts/artist` names the work or book of each line.

**The page of a work stays as it is while the work is for sale and after a sale.** The seller cannot change title, technique, dimensions, year, text or picture then. The staff can, and the activity log now keeps these fields too.

**Taking a work off the website** (`POST /artworks/{artwork}/archive` and `/restore`). The artist can do it while nothing about the work is open and nobody has bought it. The staff always can, with a reason for the audit log. What the staff took away only the staff brings back. It comes back as a draft, or as sold when a buyer has it. Until then nobody can sell it, and the lists of its gallery and the rooms of past auctions do not name it.

**A work that comes back after a refund** (`POST /ownership-transfers/{id}/return`, a button in the list of lots). Only the last sale of a work, and only when the whole payment was given back. The seller owns the work again and can sell it. The sale is no longer in the public history of the work. The table has no channel for this, so it is a private transfer without a price that names the same lot. Not for editions whose copies have no numbers.

**Galleries.** An owner can add anybody by number. The name of that person is public only after they agreed, on `/account` (`GET /me/galleries`, `POST /galleries/{gallery}/staff/accept`), or when our staff added them. Everybody can leave; the last owner cannot. A gallery that is not active gets no new lots and consignments, and its people can neither move lots forward nor change exhibitions or labels.

**Deleting an account** also ends the roles in galleries and deletes the collections. The download of the own data has both.

**Money.**
- A winner whose card reservation has ended gets an e-mail and 48 hours from then to confirm again. Before, nobody told them, and the time could be over already.
- Two payments for one purchase of a book are not both taken silently: two open payment pages have the same key at Stripe, and a second payment fails visibly as an event.
- An event about a card reservation that was only released is no refund and no error.
- Admins get the alert `webhook_stuck` for an event from Stripe that waits for more than an hour. Events older than 30 days are left out.
- A settlement is written with the status `completed`, and not left to the default of the table.

Open, because somebody has to decide: how the price is split when the seller is not the artist (a resale, and the royalty of the artist), whether the commission of a gallery is taken from the sale (today it is only written down, and the page says that the artist pays it), and whether staff can block an account and what a blocked person may still do.
