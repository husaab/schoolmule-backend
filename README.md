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

The School Shop's catalogue (`services/shop`, `/api/shop`): shop settings, categories, products with photos, sizes, prices, tax and stock. Every route needs the `shop` permission (full admins hold it; it is not in the teacher default). Apply `database/migrations/shop_catalogue_migration.sql`. Product photos go to the public Supabase Storage bucket `shop-products` (create it before the first upload), as two WebP copies per photo at `<school>/<productId>/<imageId>.webp` and `<imageId>-thumb.webp`. For local development and tests, set `SHOP_IMAGES_LOCAL_DIR` to a folder: photos are then written there instead of the bucket and served without a token at `GET /api/shop/local-images/<path>` (with `BACKEND_URL` in front of the URLs). Never set it in production.

### The storefront (families order)

Apply `database/migrations/shop_orders_migration.sql` after the catalogue's and before deploying this code: it adds `shop_orders`, `shop_order_lines` and `shop_order_events`, the ledger's third source (`charges.source_type = 'shop_order'`, `charges.shop_order_id`) and `charge_lines.quantity`, `unit_amount_cents` and `image_path` (existing lines read as one of their amount). Every ledger query joins `shop_orders`, so the ledger stops working until it is applied.

The shop is public at `schoolmule.ca/<school slug>/shop` once the office opens it in Shop settings (`PUT /api/shop/settings { isOpen, closedMessage }`). It opens only with a product on sale and a way to be paid (Stripe, or paying at the office): otherwise `409 CANT_OPEN` with `data.problems`. While it is open without cards, paying at the office can't be turned off (`409 NO_WAY_TO_PAY`). Shop settings also answer `shopPath` and `productsOnSale`; `GET /api/shop/products` and `GET /api/shop/summary` answer `shop: { path, open }`. A form can no longer take the link name `shop`.

Public routes, no sign-in (`routes/shopPublic.routes.js`, mounted ahead of the token guard, limited per network: reads 120 a minute, quotes 60 a minute, orders 20 an hour; the order route runs the forms' honeypot):

| Route | What it does |
| --- | --- |
| `GET /api/shop/public/:schoolSlug` | The shop (`PublicShop`): its name and words, how families get and pay for an order, and its products on sale with their visible sizes. Stock is never shown as a number above 3. A closed shop shows no products, except to the school's own staff holding `shop` (`preview: true`; nothing can be ordered). |
| `POST /api/shop/public/:schoolSlug/quote` | Prices a cart `{ items: [{ variantId, quantity }] }` from the catalogue and names each line's problem (`GONE`, `CLOSED`, `SIGN_IN`, `SOLD_OUT`, `LIMITED`). `403 SHOP_CLOSED` when closed, except in a staff preview. |
| `POST /api/shop/public/:schoolSlug/orders` | Places an order in one transaction (`services/shop/orders.js`): who may order, every line priced, stock taken ("subtract if enough", sizes by id), the order's number (from 1001 per school, `shop_settings.next_order_number`), the order with its lines and history, and its charge with the same lines. The family's `expectedTotalCents` must match (`409 CART_CHANGED` with the fresh quote); losing a race for the last one is `409 OUT_OF_STOCK`. The same `clientKey` again answers with the first order (200). |

An optional bearer token: a signed-in parent with a child at the school this year can order "signed-in families" products and say which child each line is for; anyone else is a guest.

A card order waits for its payment for an hour (`awaiting_payment`, `pay_by`; its Stripe page closes then). Paid, it becomes `new` and the two order emails go (`shop_order_received` to the buyer, `shop_order_new` to everyone with `shop` and the shop's extra addresses); the ledger sends no receipt of its own. Not paid in time, it is cancelled in one place (`services/shop/lifecycle.js`, `cancelUnpaid`): its Stripe page is closed and checked first, its stock comes back (movement `expire`), and its charge is deleted, from Stripe's `expired` event for the current page, from the payments worker's five-minute sweep, or when the family opens its link. Nothing is emailed for it. A pay-at-the-office order is `new` at once, held for the shop's hold days, and emailed at once. The family's order page is the ledger's `/pay/<token>` (`GET /api/registration/public/payments/:token` answers `order` for a shop order, and still answers for a cancelled one).

The ledger knows its sources through `services/payments/sources.js`; the shop registers its hooks there (`services/shop/ledgerSource.js`, required by `server.js`), so `charges.js` never requires the shop. Staff see Shop as a source (`?source=shop`), with `orderNumber`, `publicToken` (the order page) and each line's `quantity`, `unitAmountCents` and `imageUrl`.
