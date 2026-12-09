# School Mule

## Table of Contents
1. [Installation](#installation)
2. [Usage](#usage)
3. [Contact](#contact)

## Installation
To launch, follow these steps:

1. **Clone the repository:**
    ```bash
    git clone https://github.com/husaab/schoolmule-backend.git
    cd schoolmule-backend
    ```

2. **Install dependencies:**
    ```bash
    npm install
    ```

3. **Run the application:**
    ```bash
    npm run dev
    ```

## Usage
Once the application is running, you can access it at `http://localhost:4000`. 



## Payments (Stripe)

Finance → Payments lets a school connect its own Stripe account (`services/payments`, `/api/payments`). Apply `database/migrations/payments_stripe_connect_migration.sql` first.

| Variable | Where | What it does |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | everywhere payments should work | The platform's Stripe secret key. Without it the Payments page says payments aren't switched on. Use a sandbox key (`sk_test_…`) on any machine that is not production. |
| `STRIPE_LIVE_ENABLED` | production only | Must be `true` for a live key (`sk_live_…`) to be accepted. A local backend uses the production database, so it must never run with a live key. |
| `STRIPE_API_VERSION` | optional | Overrides the pinned Stripe API version (`services/payments/stripeClient.js`). |
| `STRIPE_WEBHOOK_SECRET` | everywhere payments should work | The signing secret of the Stripe webhook endpoint (`whsec_…`). Comma-separate several when more than one endpoint sends here. Locally, `stripe listen --print-secret` prints the CLI's. |
| `PARENT_PAYMENTS_ENABLED` | off until launch | `true` turns on the parent portal's Payments page (`GET /api/parent-portal/payments`). Unset, the route answers 404. |

Families pay inside SchoolMule's own page when the web has `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (Stripe's embedded Checkout, `POST /api/registration/public/payments/:token/checkout` with `{ ui: 'embedded' }`); otherwise, and in the app, on Stripe's own page. For Apple Pay and Google Pay inside the page, the backend registers `FRONTEND_URL`'s domain on each school's Stripe account the first time it opens one there.

Stripe sends payment events from schools' accounts to a **Connected accounts** destination, and (with Accounts v2) a school account's own `account.updated` to a **Your account** destination. Both can point at the same URL: put both signing secrets in `STRIPE_WEBHOOK_SECRET`, separated by a comma.

Rows in `payment_accounts` are kept per Stripe mode, so a backend running with a test key only ever reads and writes test rows.

Tax: Finance → Payments → Settings keeps the school's tax rates and the tax number printed on receipts (`/api/payments/settings`, `/api/payments/tax-rates`; `services/payments/taxSettings.js`). Each form item or payment request names a rate (or none), added on top or included in the price; the math is in `services/payments/tax.js`, and every charge line keeps its own copy of the rate, so editing or removing one never changes a past payment. Removing a rate archives it. Apply `payments_tax_migration.sql` (it also adds `registration_form_submissions.entered_by`, for a payment the office records for a student whose family never sent the form: `POST /api/registration/forms/:formId/office-payments`).

Stripe's webhook is `POST /api/payments/stripe/webhook` (no JWT; the signature over the raw body is the proof). It stores each event once in `stripe_events` and answers at once; `services/payments/paymentsWorker.js` acts on it, retries failures with backoff, and once a day re-reads every connected school's account. Apply `payments_stripe_events_migration.sql` too.

In Stripe, create one endpoint at that URL listening to **events on connected accounts**. To try it locally:

```sh
stripe listen --events account.updated,account.application.deauthorized,checkout.session.completed,checkout.session.expired,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,charge.refunded,charge.refund.updated,charge.dispute.created,charge.dispute.closed \
  --forward-to http://localhost:4000/api/payments/stripe/webhook --forward-connect-to http://localhost:4000/api/payments/stripe/webhook
```

## Shop

**QA kit:** [`qa/shop/`](qa/shop/README.md) sets the whole shop up on a local database (never production) and checks it: an API run, a browser run with screenshots, the emails, the backend's shop and payments tests, and a manual checklist for a person. Start with `qa/shop/README.md`.

The School Shop's catalogue (`services/shop`, `/api/shop`): shop settings, categories, products with photos, sizes, prices, tax and stock. Every route needs the `shop` permission (full admins hold it; it is not in the teacher default). Apply `database/migrations/shop_catalogue_migration.sql`. Product photos go to the public Supabase Storage bucket `shop-products` (create it before the first upload), as two WebP copies per photo at `<school>/<productId>/<imageId>.webp` and `<imageId>-thumb.webp`. For local development and tests, set `SHOP_IMAGES_LOCAL_DIR` to a folder: photos are then written there instead of the bucket and served without a token at `GET /api/shop/local-images/<path>` (with `BACKEND_URL` in front of the URLs). Never set it in production.

### The storefront (families order)

Apply `database/migrations/shop_orders_migration.sql` after the catalogue's and before deploying this code: it adds `shop_orders`, `shop_order_lines` and `shop_order_events`, the ledger's third source (`charges.source_type = 'shop_order'`, `charges.shop_order_id`) and `charge_lines.quantity`, `unit_amount_cents` and `image_path` (existing lines read as one of their amount). Every ledger query joins `shop_orders`, so the ledger stops working until it is applied.

The shop is public at `schoolmule.ca/<school slug>/shop` once the office opens it in Shop settings (`PUT /api/shop/settings { isOpen, closedMessage }`). It opens only with a product on sale and a way to be paid (Stripe, or paying at the office): otherwise `409 CANT_OPEN` with `data.problems`. While it is open without cards, paying at the office can't be turned off (`409 NO_WAY_TO_PAY`). Shop settings also answer `shopPath` and `productsOnSale`; `GET /api/shop/products` and `GET /api/shop/summary` answer `shop: { path, open }`. A form can no longer take the link name `shop`.

Public routes, no sign-in (`routes/shopPublic.routes.js`, mounted ahead of the token guard; since slice 5 no limit of their own per network, so a school event's families can all order on the school's Wi-Fi: only the server's global limit, 1000 requests a minute per signed-in user or else per network, `middleware/globalRateLimit.js`; the order route runs the forms' honeypot):

| Route | What it does |
| --- | --- |
| `GET /api/shop/public/:schoolSlug` | The shop (`PublicShop`): its name and words, how families get and pay for an order, and its products on sale with their visible sizes. Stock is never shown as a number above 3. A closed shop shows no products, except to the school's own staff holding `shop` (`preview: true`; nothing can be ordered). |
| `POST /api/shop/public/:schoolSlug/quote` | Prices a cart `{ items: [{ variantId, quantity }] }` from the catalogue and names each line's problem (`GONE`, `CLOSED`, `SIGN_IN`, `SOLD_OUT`, `LIMITED`). `403 SHOP_CLOSED` when closed, except in a staff preview. |
| `POST /api/shop/public/:schoolSlug/orders` | Places an order in one transaction (`services/shop/orders.js`): who may order, every line priced, stock taken ("subtract if enough", sizes by id), the order's number (from 1001 per school, `shop_settings.next_order_number`), the order with its lines and history, and its charge with the same lines. The family's `expectedTotalCents` must match (`409 CART_CHANGED` with the fresh quote); losing a race for the last one is `409 OUT_OF_STOCK`. The same `clientKey` again answers with the first order (200). |

An optional bearer token: a signed-in parent with a child at the school this year can order "signed-in families" products and say which child each line is for; anyone else is a guest.

A card order waits for its payment for an hour (`awaiting_payment`, `pay_by`; its Stripe page closes then). Paid, it becomes `new` and the two order emails go (`shop_order_received` to the buyer, `shop_order_new` to everyone with `shop` and the shop's extra addresses); the ledger sends no receipt of its own. Not paid in time, it is cancelled in one place (`services/shop/lifecycle.js`, `cancelUnpaid`): its Stripe page is closed and checked first, its stock comes back (movement `expire`), and its charge is deleted, from Stripe's `expired` event for the current page, from the payments worker's five-minute sweep, or when the family opens its link. Nothing is emailed for it. A pay-at-the-office order is `new` at once, held for the shop's hold days, and emailed at once. The family's order page is the ledger's `/pay/<token>` (`GET /api/registration/public/payments/:token` answers `order` for a shop order, and still answers for a cancelled one).

The ledger knows its sources through `services/payments/sources.js`; the shop registers its hooks there (`services/shop/ledgerSource.js`, required by `server.js`), so `charges.js` never requires the shop. Staff see Shop as a source (`?source=shop`), with `orderNumber`, `publicToken` (the order page) and each line's `quantity`, `unitAmountCents` and `imageUrl`.

### The office's tools (Orders)

Apply `database/migrations/shop_office_migration.sql` after `shop_orders_migration.sql` and before deploying this code: it adds `shop_orders.office_note`, `ready_at`, `handed_over_at`, `reminded_at`, `cancel_note` and `cancelled_by`, `shop_order_lines.handed_over_at` and `handed_over_by` (the count, `handed_over_qty`, came with slice 2), `shop_settings.last_summary_at`, and an index for the hold. Every order query reads the new columns, so placing orders stops working until it is applied. It is additive and safe to re-run.

The office sees an order once it reached the office: every pay-at-the-office order, and card orders once paid. A card order still waiting for its payment, and one cancelled because it was never paid, are in none of the office's screens, counts, tiles, slips, totals, CSVs or emails (the one SQL fragment is `OFFICE_SEES` in `queries/shopOrders.queries.js`). An order is `new`, `ready`, `handed_over` or `cancelled`; whether it is paid is always read from its charge (`paid`, `part_paid`, `to_pay`, `refunded`, `part_refunded`; a waiver reads as paid; a cancelled order whose charge is gone reads as `to_pay` with nothing owed). Everything is scoped by the caller's school and by the server's Stripe mode, like the ledger.

Staff routes, all under `/api/shop` with the `shop` permission (`routes/shop.routes.js`, `controllers/shopOrders.controller.js`, `services/shop/officeOrders.js` for reads, `services/shop/fulfilment.js` for changes, `services/shop/officeView.js` for the shapes):

| Route | What it does |
| --- | --- |
| `GET /orders?status&q&before` | `{ orders: ShopOrderRow[], next, counts, tiles }`. Newest first, 50 a page; `next` is the cursor (an order number) for `before`. `q` matches the order number (`1042`, `#1042`), the buyer's name or email, and a student's name. `counts` and `tiles` ignore `q` and `status`. |
| `GET /orders/:orderId` | `ShopOrderDetail`: who ordered, the lines (with how many are handed over, when, by whom, and `canSwap`), the payment, the office note, the history as ready sentences (newest last) and `can` (what the panel offers). |
| `POST /orders/:orderId/ready` `{ notify? }` | New to Ready; emails the family once (`shop_order_ready`) unless `notify: false`. `409 NOT_NEW`. |
| `POST /orders/:orderId/back-to-new` | Ready to New, no email. `409 NOT_READY`. |
| `PUT /orders/:orderId/handed-over` `{ lines: [{ lineId, handedOver }] }` or `{ all: true }` | How many of each line are handed over (absolute counts). Every line in full makes it Handed over; taking one back from there makes it Ready. `409 TOO_MANY`. Changes no stock. |
| `POST /orders/:orderId/swap` `{ lineId, variantId }` and `GET /orders/:orderId/swap-options/:lineId` | Another size of the same product at the same unit price, in stock or not counted, for a line with nothing handed over yet. Stock moves both ways (`shop_stock_movements` reason `swap`, the order's id, sizes in id order); the order line and the charge line take the new size's name. `409 DIFFERENT_PRICE`, `OUT_OF_STOCK`, `SAME_SIZE`, `HANDED_OVER`. |
| `PUT /orders/:orderId/note` `{ officeNote }` | The office's note (up to 1,000; empty clears it). Never shown to the family. |
| `POST /orders/:orderId/payment` `{ kind, amountCents?, note? }` | Cash, a cheque or other at the counter, through the ledger (`charges.recordOfflineIn`), up to what is owed; the ledger's receipt goes to the family. `409 NOTHING_OWED`, `TOO_MUCH` (with `data.owedCents`). |
| `POST /orders/:orderId/cancel` `{ note?, restock?, notify? }` | An order with nothing paid: reason `office`, the note for the family, stock back unless `restock: false` (items already handed over are never put back), its charge deleted, the family emailed unless `notify: false`. `409 PAID` once money is on it. `502 STRIPE_RETRY` when the family's open card page couldn't be closed. |
| `POST /orders/:orderId/resend` `{ kind: 'received' \| 'ready' }` | The email again, whatever was sent before; written to the history at once. `409 NOT_SENT_YET` for `ready` before the order was marked ready. |
| `POST /orders/bulk/ready` `{ orderIds, notify? }` | Up to 100: each New one marked ready (and emailed); `{ ready, skipped }`. |
| `GET /orders/slips?ids=a,b` or `?status=new` | `{ shopName, schoolName, slips: PackingSlip[] }`, by grade (JK, SK, then numbers), then student, then order number. |
| `GET /orders.csv?status&q&from&to` | One row per order line. |
| `GET /reports/items?from&to` and `GET /reports/items.csv` | Totals by product and size for orders placed in the range (school time, `YYYY-MM-DD`; the last 30 days by default) that aren't cancelled. |
| `GET /settings/qr` | `{ svg, url }`: a QR code for the shop's full link (`FRONTEND_URL`, else schoolmule.ca). `404 NO_LINK` without a link name. |

`GET /api/shop/summary` also answers `newOrders` (the count beside Shop in the menu) and, since slice 5, `lowStockAt`. Marking ready, handing over, swapping, cancelling and recording a payment each lock the order's row for the change; recording a payment and cancelling lock the charge first, then the order, the order a payment locks them in. A cancelled order refuses every change with `409 CANCELLED`; an order of another school, or one the office never sees, is `404 Order not found`.

Cancelling an order nothing was paid on has one home, `services/shop/lifecycle.js` `cancelUnpaidOrder`: the unpaid card order (reason `unpaid`, no email), the office's cancel (`office`) and the hold's expiry (`hold_expired`) all go through it. It holds the charge's checkout lock (the one `charges.openCheckout` takes) so no Stripe page can open meanwhile, closes the family's open page and looks once more, checks that no payment stands, then returns the stock the order still holds (from its own stock movements), cancels it, writes its history, queues the family's email and deletes the charge.

The ledger (holders of `finance`): `POST /api/payments/charges/:id/refund` takes `restock: true`, used only for a shop order's charge on a full refund. A full refund, made here or found in the school's Stripe Dashboard, cancels the order (reason `refunded`, history written, the charge kept so the family's page shows the refund); its stock comes back only with the tick, handed-over items included (they came back). A partial refund only writes history. The shop hears about refunds through the source hook `onRefunded` (`services/payments/sources.js`), so `charges.js` still never requires the shop. A staff charge for a shop order answers `orderStatus` (null while a card order waits for its payment).

The payments worker runs each source's hourly pass once in each hour of school time (`paymentsWorker.runHourlyIfDue`, the source hook `hourly`). The shop's (`lifecycle.hourly`): unpaid pay-at-the-office orders that are New or Ready, with nothing paid and nothing handed over, get one reminder (`shop_order_reminder`, `reminded_at`) when two days or less remain on the hold and the order is at least a day old, and are cancelled (`hold_expired`, stock back, charge deleted, the family emailed) once the hold has passed; anything else is left for the office. Then the daily summary (`services/shop/dailySummary.js`) for schools that chose it (`notify_mode = 'daily'`, which also stops `shop_order_new`): once 4 p.m. school time has passed, one `shop_daily_summary` to everyone with `shop` and the extra addresses, listing the orders that reached the office (placed, or paid for card orders) from the last summary to 4 p.m. today; a day without new orders sends nothing and keeps the last summary's time. Choosing the summary starts it from that moment. `last_summary_at` is one column for both Stripe modes: a test-mode backend pointed at a live database that has test orders in a daily-summary school would take that day's summary slot.

Emails, each queued once per event and written to the order's history when sent: `shop_order_ready`, `shop_order_cancelled`, `shop_order_reminder`, `shop_daily_summary`; `shop_order_new` gains "Open the order". None is sent for an order cancelled since, except the cancellation. The family's page (`PublicOrder`) gains `readyAt`, `handedOverAt`, `cancelNote`, `items[].handedOver`, and `cancelReason` `hold_expired`, `office` and `refunded`; paying on an order the school cancelled answers `409 ORDER_CANCELLED` "The school cancelled this order. Nothing was charged."

### Families' side (the parent portal)

No migration. A signed-in parent's route, behind the parent portal's guard (`requireParent`; any other role is `403 Parent access required`) and not behind `PARENT_PAYMENTS_ENABLED` (`controllers/parentShop.controller.js`, `services/shop/parentShop.js`, `queries/parentShop.queries.js`):

| Route | What it does |
| --- | --- |
| `GET /api/parent-portal/shop` | `ParentShop`: the shop of the parent's school (`open`, `canTakeOrders` as the storefront says it, `name`, `intro`, `closedMessage`, `schoolSlug`, `shopPath`; the last two null without a link name) and `orders`, the parent's own, newest first, up to 50. `show` (the Shop entry in the sidebar and the app's More) is true when the shop is open and has a link, or when an order is listed. Three small reads (a fourth, the school's Stripe account, only when the shop is open and paying at the office is off): the web asks on every page load and keeps the answer a minute per account. |

A parent's orders are the ones placed signed in as them (`shop_orders.parent_user_id`), at their school, in the server's Stripe mode. An order placed as a guest never appears, whatever email it was placed with. Every such order is listed except a card order cancelled because it was never paid (the SQL fragment is `FAMILY_SEES` beside `OFFICE_SEES` in `queries/shopOrders.queries.js`); a card order still waiting for its payment is listed with `payBy`. Each `ParentOrder` uses the office's words (`services/shop/officeView.js`): `status`, `payment` read from the charge (a cancelled order whose charge is gone reads as `to_pay` with `balanceCents` 0), `itemsSummary`, `itemCount`, `holdUntil` (an unpaid pay-at-the-office order that isn't cancelled), `cancelReason` (`hold_expired`, `office`, `refunded`); `forWhom` is the children's first names from the lines ("Noor · Zayd", null when no line names a child); `thumbUrl` the first item's photo; `orderPath` (`/pay/<token>`) and `token` (the app's own order screen).

The public routes gain two things for a signed-in parent: `PublicShop.viewer.ordersPath` is `'/parent/shop'` for a signed-in parent with a child at the school this year (null for everyone else), and the family's order page (`GET /api/registration/public/payments/:token`) answers `order.mine: true` when the request carries the token of the parent who placed the order (false otherwise, a preview token included). The ledger passes `{ viewerId }` to the source's `publicView` hook for it.

### Office extras (slice 5)

Apply `database/migrations/shop_extras_migration.sql` after `shop_office_migration.sql` and before deploying this code: it adds `shop_settings.banner_path`, `banner_small_path`, `low_stock_alerts` (default true) and `low_stock_at` (1 to 50, default 3), `shop_orders.channel` (`'online'` or `'counter'`) and `placed_by`, and lets `shop_orders.buyer_email` be empty (a counter order for someone who gave no email). Every settings and order query reads the new columns, so the shop stops working until it is applied. It is additive and safe to re-run.

**The banner.** One optional picture for the top of the shop's home page. `POST /api/shop/settings/banner` (multipart, one file in `image`) and `DELETE /api/shop/settings/banner`, both answering `ShopSettings` (`services/shop/banner.js`). The product photo rules and errors apply (`NOT_A_PHOTO`, `PHOTO_TOO_BIG`, `PHOTO_TOO_LARGE`, `NO_PHOTO` "Choose a picture for the banner.", 502 when storage fails); it is stored as a WebP at most 2000 px wide and an 800 px wide copy for phones, in `shop-products` at `<school>/banner/<id>.webp` and `<id>-small.webp`. A new upload replaces the old one and removes its files. `ShopSettings` and `PublicShop` answer `bannerUrl` and `bannerSmallUrl` (null without one).

**Low stock.** When an order takes a counted size from above the school's mark to at or below it (to zero included), the office gets one `shop_low_stock` email for that order (to everyone with `shop` and the shop's extra addresses, whatever the daily-summary choice), listing those sizes with what is left ("Sold out" at zero), a link to each product and "Open stock". Subject: "Running low: Polo shirt, navy · Youth M (2 left)" for one size, "3 sizes are running low" for more. It is queued in the order's own transaction, so it goes once per crossing (the next order already starts at the mark); a card order keeps its sizes in its `placed` history (`detail.lowStock`) and the email goes when it is paid, since the office hears nothing of a card order before. It is never sent with `lowStockAlerts` off, nor for the office's own stock adjustments or size swaps, and a size restocked above the mark (or no longer counted) before the email goes is left out of it (`skip` when none is left). `PUT /api/shop/settings` takes `lowStockAlerts` and `lowStockAt` (1 to 50, "Choose a number from 1 to 50."). The office's "low" is that mark everywhere the backend says it: `GET /api/shop/summary` (`lowStock`, and `lowStockAt` for the screens) and the swap options' `low`. Families' "Only 2 left" keeps its fixed 3.

**Hand out (`shop.handout`).** A permission "Hand out shop orders" (operations) for someone who only hands orders out, say at a classroom door. Full admins hold it like every key; it is in no default and not in the Office Staff preset; `shop` already covers everything it allows. Two routes, for `shop.handout` or `shop` (defined in `routes/shop.routes.js` ahead of its `shop` guard; `services/shop/handout.js`):

| Route | What it does |
| --- | --- |
| `GET /api/shop/handout/orders?grade&fulfilment&q` | `{ orders: HandoutOrder[], grades }`: the orders that are New or Ready, newest first, up to 200. `grade` is one of `grades` (every grade with an order waiting, whatever the filters), `fulfilment` `pickup` or `send_home`, `q` a student's (or the buyer's) name or the order number. |
| `PUT /api/shop/handout/orders/:orderId/handed-over` `{ lines }` or `{ all: true }` | The office's hand-over (`fulfilment.handOver`: the same rules, lock and history, with the person's name), answering `HandoutOrder`. An order that isn't paid in full is refused: `409 NOT_PAID` "Not paid yet. The office takes payment." Also `409 TOO_MANY`, `409 CANCELLED`, `404 Order not found`. |

`HandoutOrder` (`officeView.toHandout`) is the order's number, when, status, how they get it, who it's for ("Noor Haddad", "Noor · Zayd", the typed student, else the buyer's name), every grade on it, `paid`, the counts, and each line's name, size, photo, quantity, handed over and child. It never carries prices or totals, the buyer's email or phone, or the family's or the office's notes. Everything else under `/api/shop` (the summary included) stays `403` for someone who holds only `shop.handout`.

**Counter sales (`shop`).** The office sells to someone in front of it (`services/shop/orders.js` `placeCounterOrder`, `services/shop/counter.js`):

| Route | What it does |
| --- | --- |
| `POST /api/shop/orders/quote` `{ items }` | `ShopQuote` by the counter's rules: open or closed, no "families only", no order-by date, no most per order; any product that isn't archived and has a price (drafts and hidden sizes too); stock still counts (`SOLD_OUT`, `LIMITED` "Only 5 left."). Problems are only `GONE`, `SOLD_OUT` and `LIMITED`. A line is at most 99 ("An order can have up to 99 of one item."). |
| `POST /api/shop/orders` `CounterOrder` | 201 `ShopOrderDetail` (200 with the first order when `clientKey` was used already). The same transaction as an online order (`saveOrder`: priced by the counter's rules, stock taken, its number, the order with its lines and history, its charge); always a pay-at-the-office order (`method: 'office'`, held for the shop's hold days), `channel: 'counter'`, `placed_by` the staff member. Cash, a cheque or other is recorded in the same transaction through the ledger (`charges.recordOfflineIn`), all of it or part (`amountCents`; the rest stays owed at the office; more than the total is `409 TOO_MUCH` with `data.owedCents`), its receipt to the buyer's email when there is one. `handover: 'now'` hands every line over in the same transaction (stored as `pickup`). `card_link` needs the school to take cards (`409 PAYMENTS_UNAVAILABLE` "Your school isn't taking card payments right now."). Who it's for: the school's students named on the lines (`items[].studentId`; a line without one is the only student's), else the typed `student`, else the buyer; with nobody named, `400` "Add who it's for." A buyer without a name takes the student's. `409 CART_CHANGED` and `OUT_OF_STOCK` answer `data.quote` (the counter's). |
| `GET /api/shop/orders/:orderId/pay-link` | `{ url, svg }`: the order's page (`FRONTEND_URL/pay/<token>`) and a QR code of it, for any order the family can pay by card now. `409 NOTHING_OWED`, `409 TOO_LITTLE` (under $0.50 left, too little for a card), `409 PAYMENTS_UNAVAILABLE`, `409 CANCELLED`. |
| `GET /api/shop/counter/people?q` | `{ students: [{ studentId, name, grade, guardians: [{ name, email }] }] }`: the office's student search (this school, the request's school year, 2 letters or more), up to 10, each with their guardians (the linked parent accounts, the link's name and email, the mother and father on the record; an email once each; `name` or `email` may be null). |

`ShopOrderRow` and `ShopOrderDetail` answer `channel` (`'online'` or `'counter'`) and `placedBy` (the staff member's name, counter orders only); `GET /orders` and `orders.csv` take `channel`, and the CSV gains "Placed at" and "Placed by". `ShopOrderDetail.can` gains `payByCard` (something of $0.50 or more is owed and the school takes cards now); `resendReceived` and `resendReady` are false for an order without an email, and resending one is `409 NO_EMAIL`. A counter order's history starts "Made at the counter by Sara Ahmed · 2 items, $56.00". `buyerEmail` may be null.

Emails for a counter order: never `shop_order_new` (nor a place in the daily summary): the office made it. `shop_order_received` goes only with an email on the order and says "Thank you for your order at the office."; none of the buyer's emails (ready, reminder, cancelled, the ledger's receipt when the office records a payment later) goes to an order without one. The received email of any unpaid office order the family can pay by card now says "You can pay by card on your order page." The low-stock email applies.

**Not sent yet: an "order ready" push.** The ready email (`shop_order_ready`) tells the family. A push beside it needs a new push category, and a new category needs an app store build: (1) a category in `services/push/categories.js` (say `shop`, "Shop orders", for `PARENT`); (2) its Android notification channel in the app (`src/platform/push.ts`), which only a store build delivers; (3) `orderEmails.readyHandler` returning `push: { category, title, body, path: '/pay/<token>', userId: order.parent_user_id }` for an order placed signed in, so the outbox queues it beside the ready email (`pushEvents.fromEmail`, as the grades and reminder emails do). Guest orders have no account to push to.
