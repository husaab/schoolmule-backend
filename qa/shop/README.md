# School Shop QA kit

This folder lets any computer check the whole School Shop on its own, with
fake data, and then walks a person through what to check by hand.

- **Automated checks** go through the shop's API (about 170 checks) and drive
  a real Chrome window through the website (about 45 steps).
- **The manual checklist** (below) is for a person in a browser, with a tick
  box per step and a place to write down the results.

You don't need to know the code. Follow the steps in order. If something
goes wrong, see [Troubleshooting](#troubleshooting).

## Safety rules (read this first)

Your backend's `.env` file points at the **real** SchoolMule (production).
This kit never uses it. It is built so that it can't touch production by
accident:

1. **Everything runs against a database on your own computer.** The kit
   makes its own database, `schoolmule_shop_qa`. Every script refuses a
   database that isn't on this computer (`localhost` or `127.0.0.1`), and
   refuses any database the kit didn't make.
2. **The backend's `.env` is never loaded.** The kit starts the backend with
   a fresh set of settings it builds itself, from a folder with no `.env` in
   it, and with the part of the backend that reads `.env` switched off.
3. **The kit's backend can only talk to this computer and Stripe's test
   system.** Every other connection (email, file storage, phones, AI,
   Google) is blocked before it leaves the computer. No email is ever sent.
4. **Live Stripe keys are refused.** Only Stripe *sandbox* (test) keys work:
   they start with `sk_test_` and `pk_test_`. No real money can move. A live
   key in the kit's settings stops the kit with a message; a live key in the
   backend's `.env` is never used (the kit says so and runs without cards).
5. **The browser checks block the website from calling anywhere else.** If
   the website were pointed at the real SchoolMule, the run stops at once.

Never start the backend the usual way (`npm run dev` or `node server.js`)
while doing this QA: that one reads `.env` and talks to production. Always
use `node qa/shop/start-backend.js`.

## What you need

- A Mac or Linux computer (Windows with WSL should work, but wasn't tried).
- **Node.js 20 or newer.** Check with `node -v`.
- **Git**, and the three SchoolMule repos cloned **side by side** in one folder:

  ```
  any-folder/
    schoolmule-backend/    ← this repo (the kit is in qa/shop)
    schoolmule/            ← the website
    schoolmule-mobile/     ← the app (only needed for the app part, section G)
  ```

  In each repo, check out the code you want to test (for example
  `git checkout shop-families`, then `git pull`).
- **Postgres** on this computer: either **Docker** (easiest), or a Postgres
  you already have (Postgres.app, Homebrew, ...).
- For the card checks (optional): the **Stripe sandbox** keys of the test
  platform. Without them everything else still runs, and the card checks
  say SKIPPED.

## One-time setup

Open a terminal in the backend folder (`schoolmule-backend`). Every command
below is run from there unless it says `cd` somewhere else.

**1. Check Node.**

```sh
node -v        # should say v20 or higher
```

**2. Install the backend's and the website's packages.**

If your computer's npm needs extra setup to run (some company laptops do),
do that first. On the laptop this kit was built on, npm and npx needed this
in each new terminal:
`export TEC_NPM_BIN_DIR="$(dirname "$(realpath "$(command -v node)")")"`.

```sh
npm install
cd ../schoolmule && npm install && cd ../schoolmule-backend
```

If an install can't download packages, try the public registry:
`npm_config_registry=https://registry.npmjs.org/ npm install`.

The backend's install also downloads a Chrome for the browser checks (about
150 MB). If it didn't (you'll see "Chrome couldn't start" later), run
`npx puppeteer browsers install chrome` in the backend folder.

**3. Start a local Postgres.** Pick one:

- **A. With Docker** (Docker Desktop running):

  ```sh
  docker compose -f docker-compose.test.yml up -d --wait
  ```

  That is a Postgres on port **5433**, user `test_user`, password
  `test_password`: the kit's defaults. **It forgets everything when the
  container stops** (after a restart, or `docker compose ... down`). Then
  run it again, and run step 6 again.

- **B. A Postgres you already have.** Note its port, a user and that
  user's password. The user must be allowed to create databases (a
  superuser, or `ALTER ROLE <user> CREATEDB;`). You'll put these in the
  settings file in the next step.

**4. Make the kit's settings file.**

```sh
cp qa/shop/qa.env.example qa/shop/qa.env
```

Open `qa/shop/qa.env` in a text editor. It is ignored by git, so what you
put in it stays on your computer.

- With Docker (3A): leave the `QA_PG_...` lines as they are.
- With your own Postgres (3B): set `QA_PG_PORT`, `QA_PG_USER` and
  `QA_PG_PASSWORD`. Keep `QA_PG_HOST=127.0.0.1`.

**5. (Optional) Add the Stripe sandbox values,** to test paying by card. In
the [Stripe Dashboard](https://dashboard.stripe.com), switch to the
**sandbox** (test mode) of the SchoolMule platform. Then:

- `QA_STRIPE_SECRET_KEY`: Developers → API keys → Secret key (starts with `sk_test_`).
- `QA_STRIPE_PUBLISHABLE_KEY`: the same page, Publishable key (`pk_test_`).
- `QA_STRIPE_ACCOUNT_ID`: Connected accounts → the test school → its id
  (`acct_...`). It must be a connected account **of that same sandbox**,
  with card payments turned on.

Leave them empty to skip card payments. If you put a live key (`sk_live_`,
`pk_live_`) the kit stops and tells you.

> On the laptop the kit was made on, `qa.env` has no secret key and the kit
> takes the sandbox key from the backend's own `.env`, but only if it starts
> with `sk_test_` (read with `grep`, never shown). Anywhere else, a live key
> in `.env` is ignored with a message, and card payments are simply off.

**6. Make the kit's database.**

```sh
node qa/shop/setup-db.js
```

It makes `schoolmule_shop_qa`, loads the app's tables (from the backend's
test schema, `__tests__/integration/setup/seed.sql`) and adds two schools
and the people in [Who's who](#whos-who-sign-in-details). It ends with
"Ready." and the list of people.

To throw everything away and start clean (stop the kit's backend first):

```sh
node qa/shop/setup-db.js --reset
```

If you add or change the Stripe values later, run `node qa/shop/setup-db.js`
again (no `--reset` needed) and restart the backend.

## Every QA session

Start Postgres first if it isn't running (with Docker: step 3A again; if
the Docker database was stopped since last time, also run
`node qa/shop/setup-db.js`). Then you need three terminal windows, all in
the backend folder.

**Window 1: the backend.**

```sh
node qa/shop/start-backend.js
```

Wait for `[qa-kit] Ready at http://localhost:4471`. Leave it open. It prints
where everything points (the database, Stripe yes or no) and nothing secret.
`Ctrl+C` stops it. Its messages are also saved in `qa/shop/out/backend.log`.

**Window 2: the website.**

```sh
node qa/shop/start-web.js
```

Wait for Next.js to say `Ready`. Leave it open. It points the website at the
kit's backend whatever the website's own `.env.local` says, and gives it the
Stripe sandbox publishable key from `qa.env` (or none). `node
qa/shop/start-web.js --print` only shows the command it runs.

**Window 3: the checks** (next section), and your own browser at
<http://localhost:3471>.

The first time you open each page, the website takes a while (it builds the
page then). After that it is quick.

## The automated checks

Run them in this order (the backend must be running; for the browser run,
the website too). Each prints one line per check:

- `PASS` it did what it should;
- `FAIL` it didn't (the reason is in brackets);
- `SKIPPED` it couldn't be checked here (the reason is in brackets, for
  example "no Stripe sandbox in qa.env").

At the end: the counts, and a list of what failed. The same text is saved
in `qa/shop/out/<name>-results.txt`. A script that had any FAIL ends with
exit code 1. If one stops before its first check (`STOPPED ...`), it says
why: usually the backend or the website isn't running.

**1. The API run** (about a minute):

```sh
node qa/shop/check-api.js
```

It signs in for real as each of the kit's people, then goes through the
whole shop as the website and the app would: the catalogue (categories,
products, sizes, prices, tax, photos and their limits, stock including
five changes at once), shop settings and opening the shop (and why it
can't open), the staff preview of a closed shop, what guests and parents
see, quotes with every problem, orders at the office and by card (the
total check, the same request twice, a bot, 30 orders in a row from one
network all taken (there is no limit per network), four people racing for
the last item, the hour to pay running out), the office's tools (the list,
ready, handing over, swapping a size, cash at the counter, cancelling,
emails again, slips, totals, both CSVs, the QR code), refunds with restock,
the reminder and expiry of unpaid office orders, the daily summary, the
parent's shop and My orders, permissions, the other school, the shop's
banner, the low-stock email (sent on the crossing, once, not when it is
off, again after a restock), the hand-out screen (what Hana sees and can't
see, an unpaid order refused, the other school), selling at the counter
(each way of paying, taking it now, a student and a typed person, stock
refused, the shop closed, no email), the pay link, options and limits
(slice 6: a polo in sizes and colours with a price and stock per
combination, two hidden, a colour added and removed, the 200 cap, the old
sizes body still read, a photo tied to "White", what families see, a
combination through an order, its charge, the stock list and a swap, the
same combination for two children, a product for Grades 1 to 3, at most 1
per student and 2 per family with three orders at once, a cancelled order
not counting, and the counter ignoring all of it), bundles (slice 7: a
Grade 1 starter kit of a polo, a kilt and two agendas with its saving, the
stock note per item and the checklist, the office's mistakes, what families
see, quotes with an item to choose, sold out and limited by an item's stock,
an order of two kits and a polo on its own with its lines, stock and the
charge's one line, the office's, the family's, hand out's and the slips'
shapes, handing over item by item, a swap whatever the price, cancelling
and refunding with restock, totals and both CSVs, the counter, and a
product in a bundle that can't be deleted and takes it off sale when
archived), discounts (slice 8: staff prices in the catalogue, refused when
not lower than the price, and "no discounts"; the sibling percent in Shop
settings; Tom, the teacher, seeing staff prices and ordering as himself
with no student, read by the office as "Staff"; Tom linked for a moment to
two students and switching to his parent view for real, where a child's
cap at the sibling price beats its staff price; Layla's sibling price
(which child pays full, a tie, one child, a second child with only "no
discounts"); codes as a percent and as an amount spread to the cent, on
chosen products, after a staff price, with a smallest order, every reason
one is refused, three orders at once for the last use and a cancelled order
giving it back, tax included, a bundle, a swap of a discounted line, the
counter's code and "Staff price", the office's Discount codes routes, and
with Stripe a discounted card order paid and refunded), and the emails each
of these queues.

Each run makes its own products named `QA <4 letters> ...`, archives them at
the end and puts the shop's settings back. The orders stay, like in a real
shop. You can run it again and again.

With Stripe set up, it also **pays one order on Stripe's own page** with the
test card, in a hidden Chrome window (a picture of that page is saved as
`qa/shop/out/api-stripe-page.png`).

**2. The browser run** (2 to 3 minutes; the first time up to 10, while the
website builds its pages):

```sh
node qa/shop/check-browser.js
```

A real Chrome, signing in through the real sign-in page:

- A. a guest on a phone-sized screen browses, adds to the cart, checks out
  and **pays by card inside the page** (Stripe sandbox; SKIPPED without it);
- B. a guest orders to pay at the office;
- C. a parent finds Shop in her menu, orders the families-only agenda for
  her child, and finds it in My orders;
- D. the office's screens: Products, the product editor with a photo
  upload, Stock, Settings (switch, link, Copy, QR, preview of a closed
  shop), Orders, one order (ready, cash, handed over), slips, totals, poster;
- E. the Finance person refunds the card order in Finance → Payments and
  puts the items back in stock;
- F. a teacher without the Shop permission is kept out;
- G. Hana, who only hands orders out, finds an order on the Hand out screen
  on a phone, marks it handed over, and is kept out of Orders;
- H. the office opens **New order** (the counter) from Orders;
- I. a guest on a phone buys a polo in sizes and colours: a row of choices
  per option, the sold-out colour greyed, "Choose a colour" until one is
  chosen, the cart and the order line saying "Youth M / Navy";
- J. a guest on a phone buys a bundle (the run's polo and agenda for $35):
  its card says "Bundle" and "Save $5.00", its page lists both items and asks
  for the polo's size before Add to cart, the cart shows the items under it,
  and the order has the bundle and its two items; then the office opens the
  order and hands it over item by item;
- K. a guest on a phone puts the run's polo in the cart, opens **Have a
  code?**, is told "We couldn't find that code." for a wrong one, applies the
  run's own code (10% off, typed in lower case) and sees it as a chip with
  Remove, the polo's $28.00 crossed out, $2.80 off and a Discounts line;
  checkout keeps the code and the order at the office has it; then the
  office's order screen names the code and what came off.

*G and H were added with slice 5 and have not been run yet on the laptop
the kit was made on (the website's screens for them were being built at
the same time). I (slice 6), and D's step "Options and stock" (it was
"Sizes"), were written before the website's screens for options existed
and have never been run. J (slice 7), and D's "New product" step (it now
taps "A product" first when New product asks "A product or a bundle"), were
written before the website's bundle screens existed and have never been
run either. K (slice 8) was written to the spec's words ("Have a code?",
Apply, Remove, Discounts) before the website's discount screens existed and
has never been run. If one fails, look at its screenshot first: the step may
need the screen's exact words.*

Every step saves a screenshot in `qa/shop/out/screens/` (look at them!) and
says whether the page logged any errors. To watch it happen, set
`QA_HEADLESS=false` in `qa.env`.

**3. The emails** (nothing is ever sent, so look at them here):

```sh
node qa/shop/render-emails.js
```

It builds the newest of each shop email exactly as it would be sent, and
saves it as a web page and a picture in `qa/shop/out/emails/`. Open
`qa/shop/out/emails/index.html` in your browser.

**4. The backend's own tests** for the shop and payments (3 to 6 minutes):

```sh
node qa/shop/run-tests.js
```

They run on another database of the kit's own, `schoolmule_shop_qa_test`
(wiped and rebuilt by every run, never anything else). At the end it prints
the commands for the website's and the app's own tests: run those too.

**5. The timed jobs by hand.** The shop has jobs that run on a clock: every
five minutes (card orders not paid within the hour are cancelled), every
hour (unpaid pay-at-the-office orders get a reminder two days before their
hold ends, and are cancelled after it), and at 4 p.m. (the daily summary).
You can't wait for them, so `jobs.js` runs them now, and moves an order's
clock so they have something to do:

```sh
node qa/shop/jobs.js sweep                        # the five-minute pass
node qa/shop/jobs.js hourly                       # the hourly pass (and the summary if due)
node qa/shop/jobs.js summary                      # the daily summary, as if it were 4:05 p.m.
node qa/shop/jobs.js expire-card 1012             # card order #1012: its hour to pay is over
node qa/shop/jobs.js age-office 1013 --reminder   # office order #1013: 2 days old, 1 day of hold left
node qa/shop/jobs.js age-office 1013 --expired    # office order #1013: its hold ended an hour ago
node qa/shop/jobs.js emails 1013                  # the emails queued for #1013 (or all, without a number)
```

**A second kit on the same computer.** One kit's backend can keep running
(on 4471, with its database) while another checks a different branch: give
the second one its own databases and folder with `QA_DB_SUFFIX` (lower-case
letters and digits) and its own ports, in the terminal, for every command:

```sh
export QA_DB_SUFFIX=two QA_API_PORT=4481 QA_WEB_PORT=3481
node qa/shop/setup-db.js                 # makes schoolmule_shop_qa_two
node qa/shop/start-backend.js            # in its own window
node qa/shop/check-api.js                # results in qa/shop/out/two/
node qa/shop/run-tests.js                # on schoolmule_shop_qa_test_two
```

## Who's who (sign-in details)

Sign in at <http://localhost:3471/login>. **Everyone's password is
`ShopQA-2026!`** (only in the kit's own database).

| Email | Who | Use for |
|---|---|---|
| `sara.admin@maple.example` | Sara Ahmed, full admin of Maple Grove Academy | building the shop, everything |
| `nadia.shop@maple.example` | Nadia Rahman, office, **only the Shop permission** | running orders (no Finance) |
| `farid.finance@maple.example` | Farid Malik, **only the Finance permission** | refunds in Finance → Payments (no Shop) |
| `tom.teacher@maple.example` | Tom Okafor, teacher, neither permission | "can't get in" checks |
| `layla.parent@maple.example` | Layla Haddad, parent of **Noor (Grade 5)** and **Zayd (Grade 2)** | a parent with two children |
| `karim.parent@maple.example` | Karim Saleh, parent of **Mina (Grade 3)** | a parent with one child |
| `grace.admin@cedar.example` | Grace Lee, admin of **another school**, Cedar Hill | "another school can't see it" checks |
| `hana.door@maple.example` | Hana Yusuf, **only "Hand out shop orders"** | handing orders out at a classroom door (no prices, nothing else of the shop) |

- The test school's shop: <http://localhost:3471/maple-grove/shop>. The
  other school's: <http://localhost:3471/cedar-hill/shop>.
- The website calls the test school "Al Haadi Academy" at the top of staff
  pages (the website names a school by its code), while the shop and its
  emails say "Maple Grove Academy". Both are the kit's test school.
- When a staff member signs in, a "Daily check-in" box may pop up. Press
  "I'll check in later".
- Any email address works at checkout. Nothing is sent; see the emails with
  `render-emails.js` or `jobs.js emails`.
- The test card: **4242 4242 4242 4242**, any future date (for example
  12/34), any CVC (123), any postal code.

## The manual checklist

Use a normal browser window for the office, and **private (incognito)
windows** for families, so two people can be signed in at once. For a
phone-sized screen in Chrome: View → Developer → Developer Tools, then the
phone-and-tablet button at the top left, and pick a phone.

For a clean start: stop the backend, run `node qa/shop/setup-db.js --reset`,
start the backend again. (Otherwise you will see archived `QA ...` products
and orders left by the automated checks, which is fine.)

Tick each box when what you see matches. If it doesn't, write the step
number and what you saw under [Results](#results).

### A. The office builds the shop (sign in as Sara)

- [ ] **A1.** Sign in as `sara.admin@maple.example`. **You should see** the
  dashboard, and **Shop** in the left menu between Forms and Finance, with
  Orders, Products, Stock and Settings under it.
- [ ] **A2.** Shop → **Settings**. **You should see** "Your shop is closed",
  an open/closed switch, the **Shop link** with **Copy link** and **View
  shop**, a **QR code** with **Download** and **Print poster**, and
  Categories at the bottom. Without Stripe there is also a notice "Your
  school can't take card payments yet."
- [ ] **A3.** Fill in: leave Name empty (the shop is then called "Maple
  Grove Academy Shop"), a few words for families, Who can order "Anyone
  with the link", both ways to get an order, pickup instructions
  "Front office, 8 to 4", "Families can choose to pay at the office" on
  with 7 days, "An email for every order", Also tell `orders@maple.example`,
  Tax "Added on top of the price". Press **Save settings**. **You should
  see** "Shop settings saved". Reload: everything is still there.
- [ ] **A4.** Try to turn the switch **on** now. **You should see** that it
  can't open yet: "Put at least one product on sale first."
- [ ] **A5.** Categories: add "Uniforms" and "Spirit wear". Add "uniforms"
  again. **You should see** "You already have a category called Uniforms".
  Rename one, move it up, remove "Spirit wear".
- [ ] **A6.** Shop → **Products** → **New product** → "Polo shirt, navy" →
  Enter. **You should see** its editor, a "Draft" label, and on the right
  "Before it can go on sale" with "A price..." not ticked.
- [ ] **A7.** Price 28, a description, category Uniforms, Tax "HST 13%",
  Most per order 10.
- [ ] **A8.** Photos: choose two photos from your computer. **You should
  see** each upload with progress, the first marked **Cover**. Move the
  second to the front with its arrow, give one a description (the speech
  bubble), remove one. Then choose a PDF or a text file. **You should see**
  "Use a JPEG, PNG or WebP photo." (More than 6 photos: "A product can have
  up to 6 photos.")
- [ ] **A9.** Sizes: choose "It comes in sizes", then the preset **Youth
  XS–XL**. Stock: Youth XS **0**, Youth S **10**, Youth M **2**, leave
  Youth L empty (empty means "not counted": always available), give
  Youth XL its own price 32. Add a size "Old size" with stock 4 and hide it.
  Name two sizes the same: **you should see** "You have two sizes called ...".
  Fix it.
- [ ] **A10.** **Save and put on sale.** **You should see** "On sale", and
  **View in shop** and **Copy link** in the header. Change something and
  press Back to products: **you should be warned** about unsaved changes.
- [ ] **A11.** A second product, "Agenda": price 12, one size, stock 50,
  Who can order **Signed-in families only**, Most per order **3**. On sale.
- [ ] **A12.** A third, "Field trip T-shirt": price 15, **Order by**
  yesterday's date, an availability note. On sale.
- [ ] **A13.** Products list: tabs On sale / Drafts / Archived with counts,
  the search box, move up / move down, and each row's menu (Edit,
  Duplicate, View in shop, Copy link, Take off sale, Archive, and Delete
  for a product never ordered). Duplicate the
  Agenda: **you should see** a draft "Copy of Agenda" with no photos. Delete
  it (only products never ordered can be deleted).
- [ ] **A14.** Shop → **Stock**. **You should see** every size, "Not
  counted" on Youth L, "Sold out" on Youth XS, low stock called out on
  Youth M. A product's name opens its editor. **Adjust** Youth S: "Add or
  remove", 5, a delivery → it has 15. **History** shows it with your name.
  Adjust again with −50: **you should see** "That would take it below zero.
  It has 15." "Set after a count" and "Stop counting" are the other two.
- [ ] **A15.** Settings: turn the switch **on**. **You should see** "Your
  shop is open". **Copy link** says "Copied". **View shop** opens the shop in
  a new tab. **Print poster** shows a page with the shop's name, the QR code
  and the link. **Download** saves an SVG file.
- [ ] **A16.** Products header: **View shop** and **Copy shop link** work.

### B. A family buys (a guest, private window, phone-sized)

- [ ] **B1.** Open <http://localhost:3471/maple-grove/shop>. **You should
  see** the shop's name and words, category chips, product cards with a
  photo and a price ("From $28.00" for the polo), "Sign in to order" on the
  Agenda, "Ordering closed" on the field trip shirt, a Cart button, and,
  with Stripe set up, a "Test mode" badge.
- [ ] **B2.** Open the polo. **You should see** the photos, "plus HST", the
  sizes: Youth XS can't be chosen, Youth M says only 2 left, Old size isn't
  there. Choose Youth S, press + once, **Add to cart**, then **View cart**.
- [ ] **B3.** Cart: change the quantity: the totals follow at once, with no
  spinner over the page. **Keep shopping** goes back. Subtotal, HST and
  total are shown. **Checkout**.
- [ ] **B4.** Press **Place order** with nothing filled in: **you should
  see** what is missing ("Add your name." ...). Fill in a name, any email,
  a phone, the student's name and grade. **Pick up at the office** (it shows
  the pickup note). **Pay now by card**. **Place order**.
  *(Without Stripe, do B6 instead.)*
- [ ] **B5.** The payment form appears inside the page. Pay with the test
  card. **You should see** the order page: "Order #10..", "Paid", the steps
  Received → Ready → Picked up, the items with their photo, the totals,
  "Paid with Visa 4242", and **Back to the shop**. The cart is now empty.
- [ ] **B6.** A new private window: add two sizes of the polo (for example
  Adult L and Youth S), checkout, **Send it home with the student**, **Pay
  at the office** (it says
  "The office holds your order for 7 days."), **Place order**. **You should
  see** "Pay $... at the office by <a day a week from now>."
- [ ] **B7.** Emails: `node qa/shop/jobs.js emails`. **You should see**
  `shop_order_received` to the email you typed, and `shop_order_new` to
  Sara, Nadia and `orders@maple.example` (not to Farid or Tom). Then
  `node qa/shop/render-emails.js` and open `qa/shop/out/emails/index.html`:
  check the words, the items and totals, how it is paid and collected, the
  tax number, and the "See your order" button.
- [ ] **B8.** *(With Stripe set up. Needs the website branch that has the
  page `/pay/<token>/app`.)* The payment form the app shows inside its own
  screen. On the order page from B6, press **Pay online instead**, then stop:
  don't pay. In the address bar, add `/app` to the end of the page's address
  (`http://localhost:3471/pay/<a long code>/app`) and open it. **You should
  see** only what is needed to pay: one line with the order and the amount,
  "Test mode: no real card is charged.", and Stripe's card form. No
  SchoolMule header, no menu, no footer, nothing scrolling sideways on a
  phone-sized window. Pay with the test card. **You should see** the normal
  order page, now "Paid". Open the `/app` address again: it goes straight
  back to the order page, because nothing is owed.

### C. A signed-in parent (private window)

- [ ] **C1.** Sign in as `layla.parent@maple.example`. **You should see**
  the parent portal with **Shop** (a shopping bag) in the menu.
- [ ] **C2.** Open **Shop**. **You should see** the shop's card with **Open
  the shop**, and My orders ("You haven't ordered anything yet" the first
  time).
- [ ] **C3.** **Open the shop.** **You should see** **My orders** and
  **Back to SchoolMule** at the top, and the Agenda can be ordered now.
- [ ] **C4.** Agenda: you can't go above 3. Add 2. Checkout: **you should
  see** her name and email filled in, and "Who it's for" with Noor and
  Zayd. Choose Noor, **Send it home with my child**, **Pay at the office**,
  **Place order**. The order page offers **My orders**.
- [ ] **C5.** **My orders**: the order with "Received", "For Noor", and
  "Pay $24.00 at the office by ...". It opens its order page.
- [ ] **C6.** Sign in as `karim.parent@maple.example` (one child): his items
  are for Mina without him choosing.
- [ ] **C7.** *(Stripe)* Layla orders something by card and closes the page
  without paying. My orders shows "Waiting for payment" and **Finish
  paying**, which opens the payment again.

### D. The office runs orders (sign in as Nadia: Shop only)

- [ ] **D1.** Sign in as `nadia.shop@maple.example`. **You should see** Shop
  in the menu with a number: the count of New orders. There is no Finance.
- [ ] **D2.** Shop → **Orders**. **You should see** four tiles (New orders;
  Ready, waiting; To collect at the office; Sold this month), tabs New /
  Ready / Handed over / Cancelled / All with counts, and search. Search for
  an order number (`#1001`), a buyer's name, a student's name. The card
  order Layla didn't pay (C7) is **not** listed.
- [ ] **D3.** Open the pay-at-the-office order from B6. **You should see**
  who ordered (email and phone are links), who it's for, the items, "To
  pay at the office", and the history.
- [ ] **D4.** **Mark ready** (with "Email the family" ticked). The history
  says "Marked ready by Nadia Rahman" and that the family was emailed.
  **Back to new**, then Mark ready again with the email unticked.
- [ ] **D5.** On the same order, tick one item as handed over: **you should
  see** "1 of 2 handed over". Untick it. **Mark the rest handed over** (it
  reads "Mark all handed over" while nothing is): the order is **Handed
  over**.
- [ ] **D6.** On a New order with a polo that nothing was handed over from
  (place one more as a guest if you need one), **Swap size** on the polo
  line. **You
  should see** the sizes, with "Current size", "Sold out" and "Different
  price" on the ones that can't be chosen. Swap Youth S → Youth M. In
  Stock, Youth S went up by one and Youth M down by one.
- [ ] **D7.** **Record a payment**: cash, the amount is filled in. Type more
  than is owed: **you should see** "That's more than is still owed. They
  owe $...". Record the exact amount: the order reads **Paid**. (`jobs.js
  emails <number>` shows the family's `payment_receipt`.)
- [ ] **D8.** On an unpaid order: More → **Cancel order**, with a note, "Put
  the items back in stock" and "Email the family" ticked. **You should see**
  Cancelled, the stock back, and on the family's order page "The school
  cancelled this order." with your note.
- [ ] **D9.** Try to cancel a paid order. **You should see** "This order has
  been paid. Refund it in Finance → Payments; a full refund cancels the
  order."
- [ ] **D10.** Type an office note and click somewhere else: it says Saved.
- [ ] **D11.** More → **Email the order again**: it is queued (`jobs.js emails <number>`).
- [ ] **D12.** In the list, tick two New orders → **Mark ready and email**:
  both move to Ready. Tick some → **Print slips**.
- [ ] **D13.** **Packing slips**: one order per sheet, sorted by grade, each
  item with a tick box, paid or how much to collect, the family's note.
- [ ] **D14.** **Totals by item**: This week / This month / the last 30 days
  / Two dates. The numbers add up. **Download CSV** opens in a spreadsheet.
- [ ] **D15.** **Export** (Orders header) downloads a CSV, one row per item.
- [ ] **D16.** *(Stripe)* Sign in as `farid.finance@maple.example`. Finance →
  Payments → the **Payments** tab: the card order reads "Shop · Order #...".
  Open it: **View order page**. **Refund** $1.00 (a part refund): the order
  stays as it was. Refund the rest with **Put the items back in stock**
  ticked: the order is Cancelled, the stock is back, and the family's page
  says "This order was refunded and cancelled."

### E. The edges

- [ ] **E1. The last one.** As Sara, set a product's stock to 1 (Stock →
  Adjust → set after a count). Use **two different browsers** (for example
  Chrome's private window and Safari or Firefox: Chrome's private windows
  share one cart). In both, add it to the cart and fill in checkout, without
  placing the order. Place the order in the first, then in the second.
  **You should see**, in the second, that nothing was ordered: "Something in
  your cart changed. Check it and place your order again." (or "Someone just
  bought the last of something in your cart.") with the item marked Sold out.
  In the shop it now says Sold out.
- [ ] **E2. A price changed in the cart.** A guest adds the polo to the
  cart, opens checkout and fills it in, without placing the order. Sara
  changes the polo's price (28 → 30) and saves. Now the guest presses
  **Place order**. **You should see** "Something in your cart changed. Check
  it and place your order again." with the new total, and **Confirm and
  place order**, which places it at the new price.
- [ ] **E3. Closed, and the staff preview.** Sara turns the shop off. A
  guest reloads the shop: only its name and the closed message ("Back in
  September." or yours), no products. Sara opens the shop: **you should see**
  "Preview: your shop is closed. Only staff can see this." with the
  products, and she can't place an order. Turn it back on.
- [ ] **E4. Time ran out** *(Stripe)*. A guest orders by card and doesn't
  pay. Note the order number. Run `node qa/shop/jobs.js expire-card <number>`
  and reload the order page. **You should see** "This order was cancelled
  because it wasn't paid in time. Nothing was charged." It never appears in
  Orders, and its stock is back. (Or run `node qa/shop/jobs.js sweep` instead
  of reloading.)
- [ ] **E5. An unpaid office order.** Place a pay-at-the-office order. Run
  `node qa/shop/jobs.js age-office <number> --reminder`, then
  `node qa/shop/jobs.js hourly`: "1 reminder(s) queued" (`jobs.js emails
  <number>` shows `shop_order_reminder`; running hourly again sends no
  second one). Then `age-office <number> --expired` and `hourly`: the order
  is Cancelled, its stock is back, and its page says "This order was
  cancelled because it wasn't paid for at the office in time."
- [ ] **E6. The daily summary.** Settings → Who hears about new orders →
  "One summary a day, at 4 p.m." → Save. Place an office order: it gets no
  `shop_order_new` email. Run `node qa/shop/jobs.js summary`: one
  `shop_daily_summary` to Sara, Nadia and the extra address
  (`render-emails.js` to look at it). Set it back to "An email for every
  order".
- [ ] **E7. Permissions.** As `tom.teacher@maple.example`: no Shop in the
  menu, and <http://localhost:3471/admin-panel/shop/orders> sends him back
  with "You don't have access to that page". As Farid: no Shop, Finance →
  Payments works. As Nadia: Shop works, no Finance → Payments.
- [ ] **E8. Another school.** As `grace.admin@cedar.example`: her Products
  and Orders have nothing of Maple Grove's. Paste the address of a Maple
  Grove order (`/admin-panel/shop/orders/<id>` from Sara's window): "Order
  not found".
- [ ] **E9. Families only.** Settings → Who can order → "Signed-in families
  only". A guest sees "Sign in to order" on everything. Set it back.
- [ ] **E10. Tax included.** Settings → Tax → "Included in the price". The
  cart shows HST as included, and the total equals the prices. Set it back.

### F. Printing

- [ ] **F1.** Packing slips → **Print**: in the print preview, only the
  slips, one order per page.
- [ ] **F2.** Settings → **Print poster**: the name, the QR code and the link
  fit on one page.
- [ ] **F3.** Totals by item → **Print**: a clean table.

### G. The app

- [ ] **G1. Its automated tests.** Run the app commands that
  `node qa/shop/run-tests.js` prints at the end (`npx tsc --noEmit`,
  `npx vitest run`, `npx jest test/screens/shop test/screens/payments.shop`,
  then `npx jest` for all). They should all pass.
- [ ] **G2. (Optional, only with an iOS simulator, an Android emulator or a
  phone.)** Start the app pointed at the kit, ignoring the app's own `.env`:

  ```sh
  cd ../schoolmule-mobile
  EXPO_NO_DOTENV=1 EXPO_PUBLIC_BASE_URL=http://localhost:4471/api EXPO_PUBLIC_WEB_URL=http://localhost:3471 \
    EXPO_PUBLIC_SUPABASE_URL=https://mock.supabase.co npx expo start
  ```

  Press `i` (iOS simulator) or `a` (Android emulator; there use
  `10.0.2.2` instead of `localhost`). A real phone needs this computer's
  network address instead of `localhost`, on the same Wi-Fi. Then:
  as Sara, Shop in the staff menu: Orders (tiles, tabs, one order: hand over, mark
  ready, record a payment), Products (a photo from the library), Stock,
  Settings (the switch, Copy and Share link); as Layla, More → Shop: the
  shop, a product, the cart, checkout (pay at the office, then by card), My
  orders. **Paying by card is the part most worth trying on a real phone:**
  a sheet titled "Pay by card" should open inside the app with Stripe's card
  form in it (not Stripe's own page in a browser). Pay with the test card
  `4242 4242 4242 4242`: the sheet closes and the order shows Paid. Try the
  card `4000 0027 6000 3184` too: the bank's extra check should appear
  inside the sheet and the payment still finish. Check the keyboard doesn't
  cover the card fields. If the form can't open, the app should say so in
  one sentence and open Stripe's page in the in-app browser instead; write
  down if that happens. Pay for a form the same way (a form with a payment
  on it, opened in the app). *The kit doesn't check this part for you, and
  none of it was tried on a phone on the laptop the kit was made on.*

### H. Office extras (slice 5)

Run `node qa/shop/setup-db.js` once after pulling this (it adds Hana).

- [ ] **H1. No limit per network.** In one browser, place more than 20
  orders in a row (pay at the office; an item not counted, such as the
  polo's Adult L). **You should see** every one placed: no "Too many
  orders from this network".
- [ ] **H2. The banner.** As Sara, Shop → **Settings** → Banner. **You
  should see** a dashed area with "A wide picture works best, about 1800 by
  600." Choose a wide photo: progress while it uploads, then the picture.
  Open the shop: the banner is at the top, above the name and the words
  (on a phone-sized window too, the smaller copy). Not on a product, the
  cart or checkout. **Replace** with another picture, then **Remove**: the
  shop is as before. A PDF or text file: "Use a JPEG, PNG or WebP photo."
- [ ] **H3. Low stock.** Settings → under "Who hears about new orders",
  "Email us when a size is running low" is ticked, "when it has 3 or fewer
  left". Set a size's stock to 4 (Stock → Adjust), and as a guest order 1
  of it. `node qa/shop/jobs.js emails <number>` shows `shop_low_stock` to
  Sara, Nadia and the extra address (not to Hana); `render-emails.js` shows
  "Running low: … (3 left)" with a link to the product and **Open stock**.
  Order one more: no second one. Adjust it back to 10 and order 7: it comes
  again. Untick the setting and repeat: none. Set the mark to 10: the
  Products and Stock screens and the summary call sizes with 10 or fewer
  "low"; families still see "Only 2 left" only from 3.
- [ ] **H4. Hand out.** In a private window, sign in as
  `hana.door@maple.example`. **You should see** in the menu only **Hand
  out** under Shop (no Orders, Products, Stock or Settings, no count).
  It lists the New and Ready orders with grade chips, Pickup / Sent home
  chips and a search. **No prices, totals, emails, phones or notes**
  anywhere. Tick an item of a paid order (it answers at once), **Mark the
  rest handed over**, untick one. An unpaid order says "Not paid yet. The
  office takes payment." and can't be ticked. As Sara, that order's
  history says "Handed over by Hana Yusuf". Hana opening
  `/admin-panel/shop/orders` is sent back. As Grace (the other school) the
  Hand out screen has none of Maple Grove's orders. As Nadia, Orders has a
  **Hand out** link to the same screen.
- [ ] **H5. Roles.** As Sara, Users → Roles: the permission list has
  "Hand out shop orders" with its description, in Operations. It isn't in
  the Office Staff template.
- [ ] **H6. New order at the counter.** As Nadia, Orders → **New order**.
  Close the shop first (Settings) to see it still works. Pick the
  families-only agenda (more than its "most per order"), a polo size, and
  the field trip T-shirt (its order-by date passed): all are taken; a sold-
  out size can't be. Who it's for: search "noor": Noor Haddad (Grade 5)
  with Layla Haddad and her email offered as the buyer. **They're taking
  it now**, **Cash**, the amount filled in, **Place order**. **You should
  see** the order: Handed over, Paid, a "Counter" chip and "by Nadia
  Rahman". In Orders: the Counter chip and the **Counter** filter. Open the
  shop again.
- [ ] **H7. The other ways of paying.** New order again: part cash (less
  than the total: the rest is owed at the office); a cheque; more cash than
  the total ("That's more than the total…", nothing saved); **Pay later at
  the office** with **Sent home** (held like any office order); and a
  typed person with no email (a visitor's name only): `jobs.js emails
  <number>` shows nothing for that order. No `shop_order_new` for any
  counter order.
- [ ] **H8. Card on their phone.** *(Stripe)* New order, **Card on their
  phone**. **You should see** the order with a QR code and **Copy link** in
  front. Open the copied link in a phone-sized private window and pay with
  the test card. Reload the office's order: Paid. Without Stripe the
  choice is refused: "Your school isn't taking card payments right now."
- [ ] **H9. The pay link on any order.** Open an unpaid online
  pay-at-the-office order (from B6): **Pay by card on their phone** with
  the QR code, Copy link and Email the link. A paid order has none.

### I. Options, and limits on who can buy (slice 6)

A kit database made before slice 6 doesn't have its columns (the kit's
backend then fails on every product). After pulling this, stop the kit's
backend, run `node qa/shop/setup-db.js --reset`, and start it again (or, to
keep that database's orders, apply
`database/migrations/shop_options_migration.sql` to it with psql).

- [ ] **I1. Options in the editor.** As Sara, open the polo from A9. Its
  "Options and stock" shows one option, **Size**, with the sizes as its
  choices, and the same table as before. Add a second option **Colour** with
  Navy and White (type, Enter). **You should see** a row per combination
  ("Youth S / Navy", "Youth S / White", …), each with its own price, in
  stock and hide. Give "Youth M / White" stock 0, hide every "Youth XL"
  row, give "Youth S / Navy" its own price 30. Save. Reload: all of it is
  still there.
- [ ] **I2. The office's mistakes.** Add an option called "colour" (lower
  case): **you should see** "You have two options called Colour." Add Navy
  twice to Colour: "Colour has Navy twice." Add choices until there would
  be more than 200 combinations: "A product can have up to 200
  combinations. This would make …". Fix it.
- [ ] **I3. A choice added, removed, renamed.** Add Red to Colour: its rows
  appear with no own price and not counted. Remove Red and save: they go.
  Rename White to Ivory: the rows say "… / Ivory"; an order placed before
  with White still says White (Orders → that order).
- [ ] **I4. A photo for a choice.** Upload a white photo, choose "This
  shows… White" (Ivory) on its tile: a small chip says so. In the shop, on
  the polo, choosing White shows that photo.
- [ ] **I5. The family's product page.** As a guest on a phone: one row of
  choices for Size and one for Colour; Youth XL isn't offered (all hidden);
  with Youth M chosen, White is greyed "Sold out". Add to cart says "Choose
  a colour" until a colour is chosen. The price follows the combination
  ($30 for Youth S / Navy). The cart line says "Youth M / Navy".
- [ ] **I6. Who can buy it.** On the Agenda (or a new product): "Only for
  certain grades" → 1, 2, 3; "Limit how many" → 1 per student. The line
  under it reads "For Grades 1 to 3 · 1 per student" and says families must
  sign in. Products shows that line. A guest sees "For Grades 1 to 3" and
  "Sign in to order".
- [ ] **I7. A parent and her two children.** As Layla: add the product for
  Noor (Grade 5): **you should see** "This is for Grades 1 to 3. Noor is in
  Grade 5." For Zayd (Grade 2): it goes in. Place the order. Try again for
  Zayd: "You can order 1 per student. Zayd already has one." Cancel that
  order as Nadia: Zayd can order it again.
- [ ] **I8. Splitting a line.** As Layla, 2 polos (same size and colour) at
  checkout: split them "1 for Noor, 1 for Zayd". The order shows two lines,
  one for each, and Stock went down by 2 for that combination.
- [ ] **I9. Per family.** A product limited to 2 per family: 1 for Noor
  ordered, then 2 for Zayd says "Only 1 more for your family."
- [ ] **I10. The counter, the swap, Stock.** As Nadia, New order: the
  limited product shows "For Grades 1 to 3 · 1 per student" and can still be
  sold to Noor (the counter says no itself). The polo is chosen by its
  options (a row of choices each). On an order with the polo, **Swap**
  offers the other combinations at the same price, chosen by their options.
  Stock lists each combination by its label.
- [ ] **I11. The app before it is updated.** *(Optional, a phone with the
  published app.)* Edit a sized product's stock in the app: it saves. Edit
  the two-option polo's stock there: it saves; adding a size there is
  refused with "This product has more than one option. Change its options
  on the website, or update the app."

### J. Bundles (slice 7)

A kit database made before slice 7 doesn't have its columns (the kit's
backend then fails on every product). After pulling this, stop the kit's
backend, run `node qa/shop/setup-db.js --reset`, and start it again (or, to
keep that database's orders, apply
`database/migrations/shop_bundles_migration.sql` to it with psql).

- [ ] **J1. A new bundle.** As Sara, Products → **New product**. **You
  should see** two choices, "A product" and "A bundle", each with a line
  saying what it is. Choose **A bundle**, name it "Grade 1 starter kit". The
  editor has **What's in it** where options and stock were, and a line that
  stock comes from the items (with a link to Stock). The checklist says
  "Give it a price." and "Add at least one item."
- [ ] **J2. What's in it.** **Add an item**: search finds the school's
  products, but no bundles and no archived ones. Add the polo from A9, a
  draft kilt (sizes 6 and 8) and the agenda; set the agenda to 2. Each row
  shows the photo, the name, how many (a stepper), what the family will
  choose ("Size: Youth S, Youth M…", the hidden sizes left out), a stock note
  ("Youth M low", "Not counted"…) and the product's status with a link.
  Move one up and down, remove one and add it back. Set the price to $70:
  **you should see** what the items cost on their own and "Save $…". Put it
  on sale.
- [ ] **J3. The office's mistakes.** Add the polo twice: "Add Polo shirt
  once and set how many." Try 11 of one: refused. An archived product isn't
  offered. Products: the bundle has a "Bundle" chip and "3 items"; the
  **Bundles** filter shows only bundles; the polo's editor says "In 1
  bundle: Grade 1 starter kit" with a link. Stock doesn't list the bundle.
- [ ] **J4. The family's side.** As a guest on a phone: the bundle's card
  says "Bundle" and "Save $…". Its page lists what's in it, each item with
  its photo and how many, a row of choices for the polo's and the kilt's
  sizes (sold out greyed), nothing to choose for the agenda. **Add to cart**
  says "Choose a size for Polo shirt" until both are chosen. The cart and
  checkout show the items under the bundle. Lower the agenda's stock to 1
  (two a bundle): the bundle shows "Sold out"; put it back.
- [ ] **J5. An order of two.** Order 2 bundles and a polo on its own, pay at
  the office. As Nadia, the order shows the bundle with its price and "0 of
  2 handed over", its items indented under it with their sizes and
  quantities (2 polos, 2 kilts, 4 agendas) and no price, then the polo. Stock
  went down for each item's size. `jobs.js emails <number>` and
  `render-emails.js`: the email lists "2 × Grade 1 starter kit $140.00" with
  its items under it.
- [ ] **J6. Handing over and swapping.** Tick the items: the bundle's row
  says "1 of 2 handed over" once each item has one bundle's worth, and the
  order is Handed over when all are. On a new bundle order, **Swap** the
  polo to another size (even one with its own price): stock moves both ways
  and the price doesn't change. Packing slips and Hand out (as Hana, once
  paid) show the bundle with its items indented, ticks on the items.
- [ ] **J7. Cancel and refund.** Cancel an unpaid bundle order with "Put
  the items back in stock": each item's stock comes back. *(Stripe)* Pay one
  by card, refund it in full from Finance → Payments with the tick: the same.
- [ ] **J8. Archive and delete.** Add a product nobody has ordered yet (a
  new pencil case) to the bundle, then try to delete it: "It is part of
  Grade 1 starter kit. Take it out of the bundle first." (A product already
  ordered, in a bundle or not, can only be archived.) Archive the kilt: the
  screen says the bundle goes back to drafts, before and after; the bundle
  is a draft and its checklist says "Kilt is archived. Restore it or take it
  out."
- [ ] **J9. Totals, CSV, the counter.** Totals by item: a short "Bundles
  sold" table above the items, and the items counted under their own
  products. Orders → CSV: each item of a bundle on its own row with the
  bundle's name in "In bundle". New order: pick the bundle, choose each
  item's size, place it.

### K. Discounts (slice 8)

A kit database made before slice 8 doesn't have its tables (the kit's
backend then fails on every product and order). After pulling this, stop
the kit's backend, run `node qa/shop/setup-db.js --reset`, and start it
again (or, to keep that database's orders, apply
`database/migrations/shop_discounts_migration.sql` to it with psql and run
`node qa/shop/setup-db.js` once more for the code below). The kit's seed
makes one code to try by hand: **WELCOME10**, 10% off everything that can be
discounted, no limits (setup-db puts it back that way each time).

- [ ] **K1. Staff prices.** As Sara, make a new product "Staff polo" at
  $28.00 in sizes S, M and L, and put it on sale: a **Staff price** box
  beside Price ("Optional. What signed-in staff pay."). Set $28.00 or more:
  "The staff price must be lower than the price."; set $20.00. Once it has
  one, the combinations grid shows a staff price column; give L its own
  $22.00. Make a "Hoodie" at $45.00 and tick **No discounts on this** (under
  Who can buy it, with a line saying what it skips).
- [ ] **K2. The sibling price.** Shop settings → **Sibling price**: tick it,
  10%, and read the sentence families will see. 0 or 95: "Choose a percent
  from 1 to 90."
- [ ] **K3. Discount codes.** Shop → **Discount codes** (after Stock): WELCOME10
  is listed with "10% off everything", on, used 0 times. **New code**: an
  amount ($5.00) on two chosen products (the product search), with a limit
  added ("Add a limit"): a smallest order of $50.00. Its summary reads "$5.00
  off 2 products, on orders of $50.00 or more". Make WELCOME10 again in lower
  case: "You already have a code called WELCOME10." Turn one off and on; a
  code never used can be deleted.
- [ ] **K4. A staff member shops.** Sign in as Tom (the teacher) and open the
  shop: the staff polo shows "Staff price $20.00" with $28.00 crossed out, on its
  card and its page. The families-only agenda says "For families" and can't
  be added. Check out: his name and email are filled in, nothing asks for a
  student, "Ordering as staff". As Nadia, the order has a "Staff" chip and
  says "Staff" where it would name a student; each line shows $28.00 crossed
  out and "Staff price".
- [ ] **K5. A family with two children.** As Layla: the shop's home page says
  "10% off for your second child, when you order for your children
  together". A staff polo for Noor and two for Zayd: Zayd's (the most) are full
  price, Noor's has 10% off with "Sibling 10%", and the totals have a
  Discounts line. A hoodie (no discounts) for Noor changes nothing of hers.
- [ ] **K6. A code at checkout (a phone-sized window).** As a guest, cart →
  **Have a code?**: type "nope", Apply: "We couldn't find that code." Type
  welcome10: it shows as a chip with Remove, each line its ordinary price
  crossed out and what came off, a Discounts line in the totals. Go to
  checkout: the code is still there. Place the order at the office. The
  order page, the confirmation email (`jobs.js emails <number>`,
  `render-emails.js`) and Nadia's order screen show what came off and why;
  packing slips too.
- [ ] **K7. Every reason a code is refused.** Make codes that are off, start
  next week, ended yesterday, used up (one use, used once), "once per
  family" (as a guest: "Sign in to use that code."; as Layla after one
  order: "Your family has already used that code."), need a bigger order,
  apply only to a product not in the cart, and $100 off a $15 scarf ("This
  code would make the order free. Ask the office."). Each reason shows under
  the code box, and the cart is priced without it.
- [ ] **K8. Uses.** A code with one use: use it, then as Nadia cancel that
  order: the code's uses go back to 0 and it can be used again. "Used on 1
  order" opens the list with a link to the order. A code that was used can't
  be deleted ("This code has been used, so it can only be turned off."); turn
  it off.
- [ ] **K9. The counter and the CSV.** New order: a code box and a **Staff
  price** tick; with both, the lines show the staff price and the code's
  share. Noor and Zayd on one counter order get the sibling price; Noor and
  Adam (another family) don't. Orders → CSV: "List amount", "Discount",
  "Why" and the order's "Code" at the end of each row; "Amount" is what was
  paid.
- [ ] **K10. Swaps and refunds.** On Tom's order, **Swap** the staff polo: S to
  M works (the same price and staff price), L (its own staff price) is
  refused with "That size has a different price…"; the line still shows
  what was paid. *(Stripe)* Pay a discounted order by card and refund
  it in full: the refund is what was paid.
- [ ] **K11. The app before it is updated.** *(Optional, a phone with the
  published app.)* As Layla in the app's shop, a polo for each child: the
  cart and the order come to the discounted total (the published app doesn't
  say why). The office's order in the app shows the amounts paid.

## Results

Copy this into your notes, or fill it in here.

| | |
|---|---|
| Date | |
| Who did the QA | |
| Backend commit (`git -C . rev-parse --short HEAD`) | |
| Website commit (`git -C ../schoolmule rev-parse --short HEAD`) | |
| App commit (`git -C ../schoolmule-mobile rev-parse --short HEAD`) | |
| Stripe sandbox used? | yes / no |

| Part | PASS / FAIL / SKIPPED | Notes |
|---|---|---|
| `check-api.js` (counts) | | |
| `check-browser.js` (counts) | | |
| `render-emails.js` (looked at all of them?) | | |
| `run-tests.js` | | |
| Website tests | | |
| App tests | | |
| A. The office builds the shop | | |
| B. A family buys | | |
| C. A signed-in parent | | |
| D. The office runs orders | | |
| E. The edges | | |
| F. Printing | | |
| G. The app | | |
| H. Office extras (slice 5) | | |
| I. Options and limits (slice 6) | | |
| J. Bundles (slice 7) | | |
| K. Discounts (slice 8) | | |

Notes (step number, what you did, what you saw, a screenshot if you can):

```
```

## Known limits

What the kit can't check, so nobody thinks it did:

- **Real email delivery.** No email is ever sent. The kit checks that each
  one is queued, and shows what it would look like (`render-emails.js`), not
  that it arrives or how a mail app shows it.
- **Real money.** Only Stripe's sandbox: no real card, no real payout, no
  Stripe fees on a real account, and no live-mode settings.
- **Stripe's webhooks**, unless you run `stripe listen` (below). Without
  them, a card payment is recorded when the family's page comes back from
  Stripe (as when a webhook is late in real life), a refund is recorded when
  it is made, and a refund made in the Stripe Dashboard is not seen.
- **A real phone.** The browser checks use a phone-sized window, not a phone.
  The app is checked by its own tests; using it on a device is optional (G2).
  The QR code points at `localhost`, which a phone can't open.
- **The clock.** The five-minute, hourly and 4 p.m. jobs only run when you
  run `jobs.js` (or, for the first two, while the backend runs with a Stripe
  key: its payments worker does them on its own). The daily summary at the
  real 4 p.m. isn't waited for. `jobs.js summary` acts as if it were the next
  4 p.m. with no summary yet, so after it the shop won't send another
  summary until that time has really passed.
- **Production's own settings and data**: real schools, real photos storage
  (photos here go to `qa/shop/out/shop-images`), push notifications (off),
  and the website as deployed (this is the development server).
- **Speed under load**: one computer, a handful of people.

### Optional: Stripe webhooks with the Stripe CLI

If you have the [Stripe CLI](https://docs.stripe.com/stripe-cli) and are
signed in to the sandbox (`stripe login`):

```sh
stripe listen --print-secret
```

Put the `whsec_...` it prints in `qa.env` as `QA_STRIPE_WEBHOOK_SECRET` and
restart the backend. Then, in a fourth window, leave this running (the
school's payments are on its own Stripe account, so its events are "Connect"
events):

```sh
stripe listen --forward-to localhost:4471/api/payments/stripe/webhook \
  --forward-connect-to localhost:4471/api/payments/stripe/webhook
```

If `stripe login` doesn't work for you, that's fine: everything above works
without it. (This part wasn't tried on the laptop the kit was made on: its
Stripe CLI couldn't sign in.)

## Troubleshooting

**"Something is already using port 4471" (or 3471).** Another program is on
that port: often a backend or website you started earlier. See what it is
with `lsof -nP -iTCP:4471 -sTCP:LISTEN`, and stop it (`Ctrl+C` in its window,
or `kill <PID>`). Or choose other ports in `qa.env` (`QA_API_PORT`,
`QA_WEB_PORT`) and restart both the backend and the website.

**The website says "Another next dev is already running", or "Unable to
acquire lock".** Only one `next dev` can run per copy of the website. Find it
with `ps -axo pid,command | grep "next dev"` and stop it. If none is running
and it still says so, delete the folder `../schoolmule/.next/dev` and try
again.

**Pages still call the wrong address, or look out of date.** A website that
was already running (from before) keeps its old settings. Stop it, delete
`../schoolmule/.next`, and start it with `node qa/shop/start-web.js`.
`check-browser.js` stops at once if the website calls any backend other than
the kit's.

**"STOPPED before any check: The server at http://localhost:4471 doesn't
accept the kit's sign-in" (or "is not using the kit's database").** Something
other than the kit's backend is on port 4471, perhaps a backend started with
`npm run dev`. Stop it and start `node qa/shop/start-backend.js`.

**"Nothing answers at 127.0.0.1:5433" / "Postgres ... refused".** Postgres
isn't running, or `qa.env` has the wrong port, user or password. With
Docker: `docker compose -f docker-compose.test.yml up -d --wait`, then
`node qa/shop/setup-db.js` again (the Docker database forgets everything when
it stops).

**"The kit's database isn't there yet".** Run `node qa/shop/setup-db.js`.

**A check fails after you pulled new code.** The app's tables may have
changed. Stop the backend, run `node qa/shop/setup-db.js --reset`, start it
again.

**Card checks say SKIPPED.** There's no Stripe sandbox key (start-backend
says "no key: card payments are off"), or no `QA_STRIPE_ACCOUNT_ID` when the
database was made. Fill in `qa.env` (step 5), run `node qa/shop/setup-db.js`,
restart the backend. If start-backend says the `.env` holds a live key, that
is the kit refusing it, as it should: put the sandbox key in `qa.env`.

**The card form doesn't appear in the page.** The website has no Stripe
publishable key: set `QA_STRIPE_PUBLISHABLE_KEY` (a `pk_test_` key from the
same sandbox as the secret key) and restart `start-web.js`.

**"Chrome couldn't start".** In the backend folder:
`npx puppeteer browsers install chrome`.

**The Stripe CLI won't sign in.** You don't need it. Without webhooks, a
card payment is recorded when the page comes back from Stripe.

**A browser step fails.** Look at its screenshot in `qa/shop/out/screens/`
(the file name starts with `FAILED`), and run it again with
`QA_HEADLESS=false` in `qa.env` to watch. The first run after starting the
website can time out while pages are built, and a step can fail if someone
changes the website's code while it runs (the dev server rebuilds the page
under it): run it once more.

**I want to see what the backend did.** `qa/shop/out/backend.log` has every
request and message. Lines with `"level":50` are errors.

## What's in this folder

| File | What it does |
|---|---|
| `README.md` | This sheet. |
| `qa.env.example` | The settings, to copy to `qa.env` (ignored by git). |
| `setup-db.js` | Makes (or with `--reset`, remakes) the kit's database and its people. |
| `start-backend.js` | Starts the backend for QA: the kit's database only, no `.env`, network limited. |
| `start-web.js` | Starts the website pointed at the kit's backend. |
| `check-api.js` | The automated run through the API. |
| `check-browser.js` | The automated run in Chrome, with screenshots. |
| `render-emails.js` | Every shop email as a web page and a picture. |
| `run-tests.js` | The backend's shop and payments tests, on the kit's test database. |
| `jobs.js` | The timed jobs by hand, and moving an order's clock. |
| `lib/config.js` | Reads `qa.env` and holds the safety rules. |
| `lib/guard.js` | Loaded first in the kit's backend: no `.env`, no network beyond this computer and Stripe. |
| `lib/seed.js` | The schools and people. |
| `lib/db.js`, `lib/api.js`, `lib/report.js`, `lib/fixtures.js`, `lib/stripePay.js` | Shared pieces of the scripts. |
| `out/` | Everything the kit writes: results, screenshots, emails, photos, the backend's log (ignored by git). |
