#!/usr/bin/env node
// qa/shop/check-browser.js
//
// The School Shop in a real browser (Chrome, through puppeteer), against the
// website's dev server and the kit's backend: a guest buys on a phone-sized
// window and pays by card inside the page, a guest orders to pay at the
// office, a signed-in parent orders for her child and finds it in My orders,
// the office's screens (products, the editor with a photo upload, stock,
// settings with the switch and links, orders, one order, slips, totals, the
// poster), a refund from Finance → Payments, the hand-out screen on a phone
// (someone with only "Hand out shop orders"), the counter's New order
// screen, (slice 6) a product in sizes and colours bought on a phone, and
// (slice 7) a bundle bought on a phone, choosing its polo's size, then
// handed over by the office item by item, and (slice 8) a code applied at
// checkout on a phone, then the office's order screen showing what came off.
// Everyone signs in through the real sign-in page.
//
//   node qa/shop/check-browser.js
//
// Needs the kit's backend (start-backend.js) and the website (start-web.js).
// Screenshots go to qa/shop/out/screens/. Each step says PASS, FAIL or
// SKIPPED, with the page's console errors. Exit code 1 when anything FAILED.
//
// Safety: every request the browser makes to anywhere but this computer,
// Stripe's sandbox and a font is blocked; if the website calls an API
// somewhere else (its .env.local pointing at production), the run stops.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./lib/config');
const { pool } = require('./lib/db');
const { Api, assertKitBackend } = require('./lib/api');
const { Report, Skip, expect } = require('./lib/report');
const { launch, fillAndPay } = require('./lib/stripePay');
const fixtures = require('./lib/fixtures');
const { SCHOOL, TAX, PASSWORD, person } = require('./lib/seed');

const cfg = config.load();
const api = new Api(cfg);
const db = pool(cfg);
const r = new Report('check-browser', cfg.outDir);
const RUN = crypto.randomBytes(2).toString('hex');
const NAME = (n) => `QA-B ${RUN} ${n}`;
const SHOTS = path.join(cfg.outDir, 'screens');
const FILES = path.join(cfg.outDir, 'browser-files');
const WEB = cfg.webUrl;
const SHOP = `${WEB}/${SCHOOL.slug}/shop`;
const PHONE = { width: 400, height: 860, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESKTOP = { width: 1440, height: 1200 };
const LONG = 180000; // the dev server builds each page the first time it is opened

const pause = (ms) => new Promise((res) => setTimeout(res, ms));
const state = { products: [], consoleErrors: [], blocked: new Set(), shotCount: 0, stop: null };

// ─── Pages that can only reach this computer and Stripe ──────────────

const STRIPE_HOSTS = /(^|\.)(stripe\.com|stripe\.network|stripecdn\.com|hcaptcha\.com|link\.com)$/;
const FONT_HOSTS = /(^|\.)(fonts\.googleapis\.com|fonts\.gstatic\.com)$/;

async function guardedPage(context, viewport, who) {
  const page = await context.newPage();
  await page.setViewport(viewport);
  page.qa = { who, errors: [], pending: [] };
  // Errors logged as objects print as "JSHandle@error": write them out as words first.
  await page.evaluateOnNewDocument(() => {
    const original = console.error;
    const words = (a) => {
      if (a instanceof Error) return `${a.name}: ${a.message}`;
      if (a && typeof a === 'object') { try { return JSON.stringify(a).slice(0, 300); } catch { return String(a); } }
      return String(a);
    };
    console.error = (...args) => original.call(console, args.map(words).join(' '));
  });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    let host = '';
    try { host = new URL(req.url()).hostname; } catch { /* data: and blob: */ }
    if (!host || config.LOCAL_HOSTS.has(host) || /^127\./.test(host) || STRIPE_HOSTS.test(host)) return req.continue();
    if (FONT_HOSTS.test(host) && req.method() === 'GET') return req.continue();
    state.blocked.add(host);
    if (['xhr', 'fetch'].includes(req.resourceType()) && /\/api\//.test(req.url())) {
      state.stop = `The website called an API at ${host}, not the kit's backend. Stop the website and start it with: node qa/shop/start-web.js`;
    }
    return req.abort('blockedbyclient');
  });
  page.on('pageerror', (e) => page.qa.errors.push(`page error: ${String(e.message || e).slice(0, 200)}`));
  // What a "Failed to fetch" was: the requests that never got an answer (other than the ones the kit blocks).
  page.on('requestfailed', (req) => {
    const why = req.failure() ? req.failure().errorText : '';
    // ERR_ABORTED: the page was left while it was still loading (the run moves on quickly); not a fault.
    if (/ERR_BLOCKED_BY_CLIENT|ERR_ABORTED/.test(why) || !['fetch', 'xhr'].includes(req.resourceType())) return;
    page.qa.errors.push(`request failed: ${req.method()} ${req.url().replace(/[0-9a-f-]{36}/g, ':id').slice(0, 160)} (${why})`);
  });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // An Error object prints as "JSHandle@error": read its message instead.
    const read = Promise.all(m.args().map((a) => a.evaluate((v) => (v instanceof Error ? `${v.name}: ${v.message}` : typeof v === 'object' ? JSON.stringify(v) : String(v))).catch(() => '')))
      .then((parts) => {
        const said = parts.filter(Boolean).join(' ') || m.text();
        if (/Failed to load resource|ERR_BLOCKED_BY_CLIENT|stripe/i.test(said)) return;
        page.qa.errors.push(`console: ${said.replace(/\s+/g, ' ').slice(0, 220)}`);
      });
    page.qa.pending.push(read);
  });
  return page;
}

const text = (page, sel = 'body') => page.evaluate((s) => (document.querySelector(s)?.innerText || '').replace(/\s+/g, ' '), sel);
const waitText = (page, re, { sel = 'body', timeout = 60000 } = {}) => page.waitForFunction((src, flags, s) => new RegExp(src, flags).test(document.querySelector(s)?.innerText || ''), { timeout }, re.source, re.flags, sel);
/**
 * Presses the visible, enabled button, link, tab or label whose words start
 * with `label` (or whose aria-label is it), waiting up to `wait` ms for one
 * (a button is often off for a moment while the page re-checks the cart).
 */
async function press(page, label, scope = 'body', wait = 10000) {
  const until = Date.now() + wait;
  for (;;) {
    const done = await page.evaluate((t, s) => {
      const el = [...document.querySelectorAll(`${s} button, ${s} a, ${s} [role="menuitem"], ${s} [role="tab"], ${s} [role="switch"], ${s} label`)]
        .filter((x) => x.offsetParent !== null || x.getClientRects().length)
        .find((x) => ((x.getAttribute('aria-label') || '') === t || x.textContent.trim().startsWith(t)) && !x.disabled && x.getAttribute('aria-disabled') !== 'true');
      if (!el) return false;
      el.click();
      return true;
    }, label, scope);
    if (done) return;
    if (Date.now() > until) throw new Error(`Nothing to press called "${label}"`);
    await pause(300);
  }
}
const setValue = async (page, sel, value) => {
  await page.click(sel, { clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.type(sel, value);
};
const shot = async (page, name) => {
  await pause(400);
  state.shotCount += 1;
  const file = path.join(SHOTS, `${String(state.shotCount).padStart(2, '0')}-${name}.png`);
  await page.screenshot({ path: file });
  return path.basename(file);
};

/** Signs in through the website's own sign-in page. */
async function signIn(page, key) {
  const p = person(key);
  await page.goto(`${WEB}/login`, { waitUntil: 'domcontentloaded', timeout: LONG });
  await page.waitForSelector('#email', { timeout: LONG });
  await page.type('#email', p.email);
  await page.type('#password', PASSWORD);
  await Promise.all([
    page.waitForFunction(() => !/\/login/.test(location.pathname), { timeout: 90000 }),
    page.click('button[type="submit"]'),
  ]);
  // Let the first page finish loading before going on, so its requests aren't cut off.
  await page.waitForNetworkIdle({ idleTime: 800, timeout: 60000 }).catch(() => {});
}

/**
 * Runs a flow's steps in order. A step that fails stops the flow: the steps
 * after it say SKIPPED. Each step takes a screenshot and reports the page's
 * console errors since the step before.
 */
async function flow(title, page, steps) {
  r.section(title);
  let broken = null;
  for (const [name, run] of steps) {
    if (state.stop) { r.skip(name, 'stopped (see above)'); continue; }
    if (broken) { r.skip(name, `an earlier step failed (${broken})`); continue; }
    await Promise.allSettled(page.qa.pending.splice(0));
    page.qa.errors.length = 0;
    try {
      const detail = await run();
      await Promise.allSettled(page.qa.pending.splice(0));
      const picture = await shot(page, name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40));
      const errs = page.qa.errors.splice(0);
      state.consoleErrors.push(...errs.map((e) => `[${title} / ${name}] ${e}`));
      r.pass(name, [detail, picture, errs.length ? `${errs.length} console error(s): ${errs[0]}` : 'no console errors'].filter(Boolean).join('; '));
    } catch (error) {
      if (error instanceof Skip) { r.skip(name, error.message); continue; }
      await Promise.allSettled(page.qa.pending.splice(0));
      const picture = await shot(page, `FAILED-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30)}`).catch(() => '');
      const errs = page.qa.errors.splice(0);
      state.consoleErrors.push(...errs.map((e) => `[${title} / ${name}] ${e}`));
      r.fail(name, `${state.stop || error.message.split('\n')[0]}; ${picture}${errs.length ? `; console: ${errs[0]}` : ''}`);
      broken = name;
    }
  }
  return !broken;
}

// ─── Setting up the shop through the API ─────────────────────────────

async function setUp() {
  r.section('Before anything');
  await assertKitBackend(cfg, db);
  r.pass('The backend on the kit\'s port uses the kit\'s database and the kit\'s sign-in', cfg.apiUrl);
  for (const key of ['admin', 'finance', 'parent', 'door']) await api.login(key);
  const s = await api.ok('GET', '/shop/settings', { as: 'admin' });
  state.stripe = s.canTakeCards;
  state.settingsBefore = s;
  await fixtures.archiveEarlierRuns(api, 'admin');
  const polo = await fixtures.makeProduct(api, {
    name: NAME('Polo shirt'), priceCents: 2800, taxRateId: TAX.taxRateId,
    variants: [
      { label: 'Youth XS', priceCents: null, stockQty: 0, hidden: false },
      { label: 'Youth S', priceCents: null, stockQty: 10, hidden: false },
      { label: 'Youth M', priceCents: null, stockQty: 2, hidden: false },
      { label: 'Adult L', priceCents: 3200, stockQty: null, hidden: false },
    ],
  });
  const agenda = await fixtures.makeProduct(api, { name: NAME('Agenda'), priceCents: 1200, variants: [{ label: 'One size', priceCents: null, stockQty: 40, hidden: false }], extra: { whoCanOrder: 'families', maxPerOrder: 3 }, colour: '#f2a516' });
  // Slice 6: two options; Youth M in White is sold out, so White can't be chosen once Youth M is.
  const colours = await fixtures.makeProduct(api, {
    name: NAME('Polo in colours'), priceCents: 2800, taxRateId: TAX.taxRateId, colour: '#2bb3a0',
    options: [{ name: 'Size', values: ['Youth S', 'Youth M'] }, { name: 'Colour', values: ['Navy', 'White'] }],
    variants: [
      { optionValues: ['Youth S', 'Navy'], stockQty: 10 }, { optionValues: ['Youth S', 'White'], stockQty: 10 },
      { optionValues: ['Youth M', 'Navy'], stockQty: 10 }, { optionValues: ['Youth M', 'White'], stockQty: 0 },
    ],
  });
  // Slice 7: a bundle of the polo (a size to choose) and the agenda (nothing to choose), $35 for $40 of things.
  const made = await api.ok('POST', '/shop/products', { body: { name: NAME('Starter kit'), kind: 'bundle' }, as: 'admin' });
  await api.ok('PATCH', `/shop/products/${made.productId}`, { body: { priceCents: 3500, taxRateId: TAX.taxRateId, description: 'A polo and an agenda, made by the QA kit.' }, as: 'admin' });
  await api.ok('PUT', `/shop/products/${made.productId}/items`, { body: { items: [{ productId: polo.productId, quantity: 1 }, { productId: agenda.productId, quantity: 1 }] }, as: 'admin' });
  const kit = await api.ok('POST', `/shop/products/${made.productId}/status`, { body: { status: 'active' }, as: 'admin' });
  state.products.push(polo.productId, agenda.productId, colours.productId, kit.productId);
  Object.assign(state, {
    polo, agenda, colours, kit,
  });
  // Slice 8: a code of this run's own, 10% off everything (deleted, or turned off once used, at the end).
  const madeCode = await api.call('POST', '/shop/discounts', { body: { code: `QAB-${RUN.toUpperCase()}`, kind: 'percent', percent: 10 }, as: 'admin' });
  if (madeCode.status === 201) state.code = madeCode.data;
  await api.ok('PUT', '/shop/settings', {
    as: 'admin',
    body: { offerPickup: true, offerSendHome: true, allowOffline: true, whoCanOrder: 'anyone', notifyMode: 'each', pickupNote: 'Pick up at the front office, 8 to 4.', closedMessage: 'Back in September.', isOpen: true },
  });
  r.pass('Products for this run are on sale and the shop is open', `"${polo.name}", "${agenda.name}"; cards ${state.stripe ? 'on (Stripe sandbox)' : 'off'}`);

  fs.mkdirSync(SHOTS, { recursive: true });
  fs.mkdirSync(FILES, { recursive: true });
  for (const f of fs.readdirSync(SHOTS)) fs.rmSync(path.join(SHOTS, f));
  const sharp = require('sharp');
  await sharp({ create: { width: 2400, height: 1800, channels: 3, background: '#1f8fb0' } }).jpeg().toFile(path.join(FILES, 'polo-front.jpg'));
  await sharp({ create: { width: 900, height: 1200, channels: 3, background: '#2bb3a0' } }).png().toFile(path.join(FILES, 'polo-back.png'));
  fs.writeFileSync(path.join(FILES, 'notes.txt'), 'not a photo');
}

// ─── The flows ───────────────────────────────────────────────────────

async function webPreflight(browser) {
  r.section('Is the website using the kit\'s backend?');
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, DESKTOP, 'guest');
  const seen = [];
  page.on('request', (req) => { if (/\/shop\/public\//.test(req.url())) seen.push(req.url()); });
  try {
    await page.goto(SHOP, { waitUntil: 'domcontentloaded', timeout: LONG });
    const until = Date.now() + 120000;
    while (!seen.length && !state.stop && Date.now() < until) await pause(300);
  } catch (error) {
    throw new config.SafetyError(`The website doesn't answer at ${WEB} (${error.message.split('\n')[0]}). Start it: node qa/shop/start-web.js`);
  } finally {
    await context.close();
  }
  if (state.stop) throw new config.SafetyError(state.stop);
  if (!seen.length) throw new config.SafetyError(`The shop page at ${SHOP} never asked for the shop. Is the website at ${WEB} the SchoolMule website? Start it: node qa/shop/start-web.js`);
  if (!seen[0].startsWith(`${cfg.apiUrl}/api/`)) throw new config.SafetyError(`The website asks ${new URL(seen[0]).origin} for the shop, not the kit's backend at ${cfg.apiUrl}. Start it with: node qa/shop/start-web.js`);
  r.pass('The website asks the kit\'s backend for the shop', new URL(seen[0]).origin);
}

async function guestCard(browser) {
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, PHONE, 'guest');
  const { polo } = state;
  await flow('A. A guest buys on a phone and pays by card inside the page', page, [
    ['The shop opens on a phone, hidden from search engines', async () => {
      await page.goto(SHOP, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, new RegExp(polo.name), { timeout: LONG });
      const robots = await page.evaluate(() => document.querySelector('meta[name="robots"]')?.content || '');
      expect(/noindex/.test(robots), `robots meta is "${robots}"`);
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(width <= 400, `the page is ${width}px wide on a 400px phone`);
      return `robots "${robots}"`;
    }],
    ['A product: sizes (sold out can\'t be chosen), quantity, Add to cart, View cart', async () => {
      await page.evaluate((n) => [...document.querySelectorAll('a')].find((a) => a.textContent.includes(n)).click(), polo.name);
      await waitText(page, /Add to cart|Choose a size/, { timeout: LONG });
      const xs = await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith('Youth XS'))?.disabled);
      expect(xs === true, 'the sold-out size Youth XS can be chosen');
      await press(page, 'Youth S');
      await pause(300);
      await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /^One more/.test(b.getAttribute('aria-label') || '') && b.offsetParent !== null).click());
      await press(page, 'Add to cart');
      await waitText(page, /View cart/, { timeout: 20000 });
      await press(page, 'View cart');
      await page.waitForFunction(() => /\/shop\/cart/.test(location.pathname) && /Total/.test(document.body.innerText), { timeout: LONG });
      const cart = await text(page);
      expect(/Keep shopping/.test(cart), 'no "Keep shopping" in the cart');
      return cart.match(/Total[^A-Za-z]*\$[\d.,]+/)?.[0];
    }],
    ['Checkout asks for what is missing, then takes the details', async () => {
      await press(page, 'Checkout');
      await page.waitForFunction(() => /\/shop\/checkout/.test(location.pathname) && /Place order/.test(document.body.innerText), { timeout: LONG });
      await pause(500);
      await press(page, 'Place order').catch(() => {});
      await pause(600);
      const asked = await page.evaluate(() => [...document.querySelectorAll('[role="alert"]')].map((e) => e.innerText.trim()).filter(Boolean));
      await page.type('#co-name', 'Dana Guest');
      await page.type('#co-email', 'dana.guest@example.com');
      await page.type('#co-phone', '416 555 0100');
      await page.type('#co-student', 'Sam Guest');
      await page.type('#co-grade', '4');
      await page.type('#co-note', 'Please pack it flat.');
      await press(page, 'Pick up at the office');
      return asked.length ? `asked: ${asked.slice(0, 3).join(' | ')}` : 'Place order stayed off until the form was filled';
    }],
    ['Pays by card inside the page (Stripe sandbox, 4242 4242 4242 4242)', async () => {
      if (!state.stripe) throw new Skip('no Stripe sandbox in qa.env');
      await press(page, 'Pay now by card');
      await press(page, 'Place order');
      await page.waitForFunction(() => /^\/pay\//.test(location.pathname), { timeout: 90000 });
      state.cardToken = (await page.evaluate(() => location.pathname)).split('/').pop();
      await fillAndPay(page);
      await page.waitForFunction(() => /session_id=/.test(location.search) || /Paid/.test(document.body.innerText), { timeout: 120000 });
      await waitText(page, /Order #\d+/, { timeout: 90000 });
      await waitText(page, /Paid|Received/, { timeout: 60000 });
      const row = await db.query('SELECT o.order_number, o.status, c.status AS paid FROM shop_orders o JOIN charges c ON c.charge_id = o.charge_id WHERE o.public_token = $1', [state.cardToken]);
      expect(row.rows[0] && row.rows[0].status === 'new' && row.rows[0].paid === 'paid', `the order is ${JSON.stringify(row.rows[0])}`);
      state.cardOrder = row.rows[0].order_number;
      return `#${state.cardOrder} paid`;
    }],
    ['After ordering, the cart is empty and the order page has "Back to the shop"', async () => {
      if (!state.stripe) throw new Skip('no card order was placed');
      const t = await text(page);
      expect(/Back to the shop/.test(t), 'no "Back to the shop" on the order page');
      await page.goto(`${SHOP}/cart`, { waitUntil: 'networkidle2', timeout: LONG });
      await pause(800);
      const cart = await text(page);
      expect(/empty/i.test(cart), `the cart reads "${cart.slice(0, 120)}"`);
    }],
  ]);
  await context.close();
}

async function guestOffice(browser) {
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, DESKTOP, 'guest');
  const { polo } = state;
  await flow('B. A guest orders to pay at the office (desktop)', page, [
    ['A product into the cart', async () => {
      await page.goto(`${SHOP}/${polo.productId}`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /Add to cart|Choose a size/, { timeout: LONG });
      await press(page, 'Adult L');
      await press(page, 'Add to cart');
      await waitText(page, /View cart/, { timeout: 20000 });
      await press(page, 'View cart');
      await page.waitForFunction(() => /\/shop\/cart/.test(location.pathname) && /Total/.test(document.body.innerText), { timeout: LONG });
    }],
    ['Checkout: sent home, pay at the office, Place order', async () => {
      await press(page, 'Checkout');
      await page.waitForFunction(() => /Place order/.test(document.body.innerText), { timeout: LONG });
      await page.type('#co-name', 'Omar Ali');
      await page.type('#co-email', 'omar.family@example.com');
      await page.type('#co-student', 'Omar Ali Jr');
      await page.type('#co-grade', '6');
      await press(page, 'Send it home with the student');
      await press(page, 'Pay at the office');
      const holds = await text(page);
      await press(page, 'Place order');
      await page.waitForFunction(() => /^\/pay\//.test(location.pathname), { timeout: 90000 });
      await waitText(page, /Order #\d+/, { timeout: 90000 });
      state.officeToken = (await page.evaluate(() => location.pathname)).split('/').pop();
      state.officeOrder = Number((await text(page)).match(/Order #(\d+)/)[1]);
      return holds.match(/The office holds your order[^.]*\./)?.[0];
    }],
    ['The order page says what to pay at the office and by when', async () => {
      const t = await text(page);
      const line = t.match(/Pay \$[\d.,]+ at the office by [^.]+\./)?.[0];
      expect(line, 'no "Pay $… at the office by …" line');
      return `#${state.officeOrder}: "${line}"`;
    }],
  ]);
  await context.close();
}

async function parent(browser) {
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, PHONE, 'parent');
  const { agenda } = state;
  await flow('C. A signed-in parent: Shop in the menu, families-only, a child, My orders', page, [
    ['Signs in on the real sign-in page; Shop is in her menu', async () => {
      await signIn(page, 'parent');
      await page.goto(`${WEB}/parent/shop`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /Open the shop|My orders/, { timeout: LONG });
      const inMenu = await page.evaluate(() => [...document.querySelectorAll('a[href="/parent/shop"]')].map((a) => a.textContent.trim()).filter(Boolean));
      expect(inMenu.some((t) => /Shop/.test(t)), 'no Shop link to /parent/shop in the menu');
      return `landed in the parent portal; menu: ${inMenu.join(', ')}`;
    }],
    ['Open the shop: My orders and Back to SchoolMule in the header', async () => {
      await press(page, 'Open the shop');
      await page.waitForFunction((slug) => location.pathname === `/${slug}/shop`, { timeout: LONG }, SCHOOL.slug);
      await waitText(page, new RegExp(agenda.name), { timeout: LONG });
      const header = await text(page, 'header');
      expect(/My orders/.test(header) && /Back to SchoolMule/.test(await text(page)), `header: ${header.slice(0, 160)}`);
    }],
    ['The families-only agenda for her child, sent home, paid at the office', async () => {
      await page.evaluate((n) => [...document.querySelectorAll('a')].find((a) => a.textContent.includes(n)).click(), agenda.name);
      await waitText(page, /Add to cart/, { timeout: LONG });
      await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /^One more/.test(b.getAttribute('aria-label') || '') && b.offsetParent !== null).click());
      await press(page, 'Add to cart');
      await waitText(page, /View cart/, { timeout: 20000 });
      await press(page, 'View cart');
      await page.waitForFunction(() => /\/shop\/cart/.test(location.pathname) && /Total/.test(document.body.innerText), { timeout: LONG });
      await press(page, 'Checkout');
      await page.waitForFunction(() => /Place order/.test(document.body.innerText), { timeout: LONG });
      await pause(600);
      const filled = await page.evaluate(() => ['#co-name', '#co-email'].map((s) => document.querySelector(s)?.value));
      expect(filled[1] === person('parent').email || filled[1] === 'layla.parent@maple.example', `email filled in as "${filled[1]}"`);
      await page.evaluate(() => [...document.querySelectorAll('button, label')].filter((x) => x.offsetParent !== null).find((x) => /^Noor Haddad/.test(x.textContent.trim())).click());
      await press(page, 'Send it home with my child');
      await press(page, 'Pay at the office');
      await press(page, 'Place order');
      await page.waitForFunction(() => /^\/pay\//.test(location.pathname), { timeout: 90000 });
      await waitText(page, /Order #\d+/, { timeout: 90000 });
      state.parentOrder = Number((await text(page)).match(/Order #(\d+)/)[1]);
      expect(/My orders/.test(await text(page)), 'no "My orders" on her order page');
      return `#${state.parentOrder}, filled in as ${filled[0]}`;
    }],
    ['My orders lists it', async () => {
      await press(page, 'My orders');
      await page.waitForFunction(() => /\/parent\/shop/.test(location.pathname), { timeout: LONG });
      await waitText(page, new RegExp(`Order #${state.parentOrder}`), { timeout: 60000 });
      const t = await text(page, 'main');
      return t.match(new RegExp(`Order #${state.parentOrder}.{0,140}`))?.[0];
    }],
  ]);
  await context.close();
}

async function officeScreens(browser) {
  const context = await browser.createBrowserContext();
  await context.overridePermissions(WEB, ['clipboard-read', 'clipboard-write']);
  const page = await guardedPage(context, DESKTOP, 'admin');
  const editorName = NAME('Spirit hoodie');
  await flow('D. The office\'s screens (signed in as the full admin)', page, [
    ['Signs in; Products with View shop and Copy shop link', async () => {
      await signIn(page, 'admin');
      await page.goto(`${WEB}/admin-panel/shop/products`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /On sale/, { sel: 'main', timeout: LONG });
      const t = await text(page, 'main');
      expect(/View shop/.test(t) && /Copy shop link/.test(t), 'no View shop / Copy shop link');
      return t.match(/On sale[^A-Za-z]*\d*/)?.[0];
    }],
    ['New product: the editor with a price, tax, two photos (and a text file refused)', async () => {
      await press(page, 'New product', 'main');
      // Slice 7: New product first asks "A product" or "A bundle" (written before that screen existed: tolerant).
      await press(page, 'A product', 'body', 5000).catch(() => {});
      await page.waitForSelector('#new-product-name', { timeout: 30000 });
      await page.type('#new-product-name', editorName);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /\/admin-panel\/shop\/products\/[0-9a-f-]{36}/.test(location.pathname), { timeout: 60000 });
      await page.waitForSelector('#product-name', { timeout: LONG });
      state.editorProduct = (await page.evaluate(() => location.pathname)).split('/').pop();
      state.products.push(state.editorProduct);
      await setValue(page, '#product-price', '35');
      await page.type('#product-description', 'Warm and soft, with the school crest.');
      await page.evaluate(() => {
        const s = document.querySelector('#product-tax');
        const o = [...s.options].find((x) => /HST/.test(x.textContent));
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, o.value);
        s.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const input = await page.$('input[type="file"]');
      await input.uploadFile(path.join(FILES, 'polo-front.jpg'), path.join(FILES, 'polo-back.png'));
      await page.waitForFunction(() => document.querySelectorAll('main img[src*="local-images"]').length >= 2, { timeout: 90000 });
      await (await page.$('input[type="file"]')).uploadFile(path.join(FILES, 'notes.txt'));
      await pause(1200);
      const refused = (await text(page, 'main')).match(/notes\.txt: Use a JPEG, PNG or WebP photo\./)?.[0];
      expect(refused, 'no "Use a JPEG, PNG or WebP photo." for the text file');
      return `2 photos shown; "${refused}"`;
    }],
    ['Options and stock: sizes from a preset with stock, then Save and put on sale', async () => {
      // Slice 6: "No options" or "It comes in choices" (before it: "One size" or "It comes in sizes").
      await page.evaluate(() => {
        const el = [...document.querySelectorAll('[role="radiogroup"] label, [role="radiogroup"] [role="radio"], [role="radiogroup"] input')]
          .find((x) => /choices|sizes/i.test(x.textContent || x.parentElement.textContent) && !/One size|No options/.test(x.textContent || x.parentElement.textContent));
        (el.querySelector?.('input') || el).click();
      });
      await pause(500);
      await press(page, 'Youth XS–XL', 'main');
      await pause(400);
      const stock = await page.$$('main input[placeholder="Not counted"]');
      expect(stock.length >= 3, `${stock.length} size rows`);
      await stock[0].type('5');
      await stock[1].type('0');
      await stock[2].type('2');
      await press(page, 'Save and put on sale', 'main');
      await waitText(page, /Take off sale/, { sel: 'main', timeout: 30000 });
      const t = await text(page, 'main');
      expect(/View in shop/.test(t) && /Copy link/.test(t), 'no View in shop / Copy link in the editor');
      return `${stock.length} sizes, on sale`;
    }],
    ['Stock: adjust a size (a delivery) and see its history', async () => {
      await page.goto(`${WEB}/admin-panel/shop/stock`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /Youth/, { sel: 'main', timeout: LONG });
      await page.evaluate(() => [...document.querySelectorAll('main button')].find((x) => /^Adjust/.test(x.getAttribute('aria-label') || x.textContent.trim())).click());
      await page.waitForSelector('#adjust-reason', { timeout: 20000 });
      await setValue(page, '#adjust-qty', '24');
      await page.type('#adjust-note', 'Box from the supplier');
      await page.evaluate(() => { const bs = [...document.querySelectorAll('[role="dialog"] button')].filter((b) => !b.disabled && !/Cancel|Close|Dismiss/.test(b.getAttribute('aria-label') || b.textContent)); bs[bs.length - 1].click(); });
      await page.waitForFunction(() => !document.querySelector('#adjust-reason'), { timeout: 20000 });
      await page.evaluate(() => [...document.querySelectorAll('main button')].find((x) => /^History/.test(x.getAttribute('aria-label') || x.textContent.trim())).click());
      await waitText(page, /Box from the supplier|Delivery/i, { sel: '[role="dialog"]', timeout: 20000 });
      const h = await text(page, '[role="dialog"]');
      await page.keyboard.press('Escape');
      return h.slice(0, 120);
    }],
    ['Settings: the switch, the link with Copy (it says Copied) and View shop, the QR code', async () => {
      await page.goto(`${WEB}/admin-panel/shop/settings`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /Categories/i, { sel: 'main', timeout: LONG });
      expect(await page.$('main [role="switch"]'), 'no open/closed switch');
      await press(page, 'Copy link', 'main');
      await waitText(page, /Copied/, { sel: 'main', timeout: 5000 });
      const copied = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
      const view = await page.evaluate(() => { const a = [...document.querySelectorAll('main a')].find((x) => /View shop/.test(x.textContent)); return a ? { href: a.getAttribute('href'), target: a.target } : null; });
      expect(copied.endsWith(`/${SCHOOL.slug}/shop`), `copied "${copied}"`);
      expect(view && view.target === '_blank' && view.href.endsWith(`/${SCHOOL.slug}/shop`), `View shop: ${JSON.stringify(view)}`);
      const qr = await page.evaluate(() => Boolean([...document.querySelectorAll('main img')].find((i) => /^data:image\/svg/.test(i.src)) || document.querySelector('main svg[viewBox]')));
      expect(qr, 'no QR code');
      return `copied ${copied}; View shop opens ${view.href} in a new tab`;
    }],
    ['Closed with the switch: the office sees a preview, a guest sees the closed message; opened again', async () => {
      await page.evaluate(() => document.querySelector('main [role="switch"]').click());
      await page.waitForFunction(() => document.querySelector('main [role="switch"]')?.getAttribute('aria-checked') === 'false', { timeout: 20000 });
      const preview = await guardedPage(context, DESKTOP, 'admin preview');
      await preview.goto(SHOP, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(preview, /Preview: your shop is closed/, { timeout: 60000 });
      await preview.close();
      const guestContext = await browser.createBrowserContext();
      const guest = await guardedPage(guestContext, PHONE, 'guest');
      await guest.goto(SHOP, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(guest, /Back in September/, { timeout: 60000 });
      await guestContext.close();
      await page.evaluate(() => document.querySelector('main [role="switch"]').click());
      await page.waitForFunction(() => document.querySelector('main [role="switch"]')?.getAttribute('aria-checked') === 'true', { timeout: 20000 });
      const s = await api.ok('GET', '/shop/settings', { as: 'admin' });
      expect(s.isOpen, 'the shop did not open again');
      return 'preview banner seen; closed message seen; open again';
    }],
    ['Orders: the list with its tiles and the count beside Shop', async () => {
      await page.goto(`${WEB}/admin-panel/shop/orders`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /#\d{4}/, { sel: 'main', timeout: LONG });
      const t = await text(page, 'main');
      if (state.officeOrder) expect(t.includes(`#${state.officeOrder}`), `#${state.officeOrder} not in the list`);
      // The badge reads "8" with " new orders" for screen readers after it.
      const badge = await page.evaluate(() => [...document.querySelectorAll('span[title="new orders"], span[title="new order"]')].map((x) => (x.textContent.match(/^\s*(\d+)/) || [])[1]).find(Boolean));
      const tile = Number((t.match(/(\d+)\s*New orders?/) || [])[1]);
      expect(badge && Number(badge) === tile, `the count beside Shop is "${badge}", the New orders tile says ${tile}`);
      return `the count beside Shop and the New orders tile both say ${badge}`;
    }],
    ['One order: Mark ready, hand over an item, record cash, then the rest handed over', async () => {
      if (!state.officeOrder) throw new Skip('flow B placed no order');
      const { rows: [o] } = await db.query('SELECT order_id FROM shop_orders WHERE public_token = $1', [state.officeToken]);
      await page.goto(`${WEB}/admin-panel/shop/orders/${o.order_id}`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /History/i, { timeout: LONG });
      await press(page, 'Mark ready', 'main');
      await waitText(page, /Marked ready by/, { timeout: 20000 });
      await press(page, 'Record a payment', 'main');
      await page.waitForSelector('#pay-amount', { timeout: 20000 });
      await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button[type="submit"]')].find((b) => /^Record/.test(b.textContent.trim())).click());
      await page.waitForFunction(() => !document.querySelector('#pay-amount'), { timeout: 20000 });
      await press(page, 'Mark the rest handed over', 'main').catch(async () => {
        await page.evaluate(() => [...document.querySelectorAll('main button, main input[type="checkbox"]')].find((x) => /hand/i.test(x.getAttribute('aria-label') || '') && !x.disabled).click());
      });
      await pause(1500);
      const d = await api.ok('GET', `/shop/orders/${o.order_id}`, { as: 'admin' });
      expect(d.payment === 'paid' && d.status === 'handed_over', `the order is ${d.status}, ${d.payment}`);
      return `#${d.orderNumber}: ${d.status}, ${d.payment}`;
    }],
    ['Packing slips, Totals by item and the QR poster', async () => {
      await page.goto(`${WEB}/admin-panel/shop/orders/slips?status=handed_over`, { waitUntil: 'networkidle2', timeout: LONG });
      await pause(1500);
      const slips = await text(page);
      expect(/Print/.test(slips), 'no Print button on the slips');
      await shot(page, 'slips');
      await page.goto(`${WEB}/admin-panel/shop/orders/totals`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /Ordered/i, { timeout: LONG });
      await shot(page, 'totals');
      await page.goto(`${WEB}/admin-panel/shop/settings/poster`, { waitUntil: 'networkidle2', timeout: LONG });
      await pause(1500);
      const poster = await text(page);
      expect(/maple-grove\/shop/.test(poster), 'the poster shows no link');
      return 'slips, totals and poster pages shown';
    }],
  ]);
  await context.close();
}

async function refund(browser) {
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, DESKTOP, 'finance');
  await flow('E. Finance → Payments: a full refund that puts the items back (as the Finance person)', page, [
    ['The card order\'s payment, with Open order and View order page', async () => {
      if (!state.stripe) throw new Skip('no Stripe sandbox in qa.env');
      if (!state.cardOrder) throw new Skip('flow A paid no card order');
      await signIn(page, 'finance');
      await page.goto(`${WEB}/finance/payments`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /Overview/, { sel: '[role="tablist"]', timeout: LONG });
      await press(page, 'Payments', '[role="tablist"]');
      await waitText(page, new RegExp(`Order #${state.cardOrder}`), { sel: 'table tbody', timeout: 60000 });
      await page.evaluate((n) => [...document.querySelectorAll('table tbody tr')].find((tr) => new RegExp(`Order #${n}\\b`).test(tr.innerText)).click(), state.cardOrder);
      await waitText(page, /History/i, { sel: '[role="dialog"]', timeout: 30000 });
      const d = await text(page, '[role="dialog"]');
      expect(/View order page/.test(d), 'no View order page');
      return d.slice(0, 140);
    }],
    ['Refund in full with "Put the items back in stock": the order is cancelled and the stock comes back', async () => {
      if (!state.cardOrder) throw new Skip('no card order');
      const before = (await db.query('SELECT stock_qty FROM shop_variants WHERE variant_id = $1', [state.polo.v['Youth S']])).rows[0].stock_qty;
      await press(page, 'Refund', '[role="dialog"]');
      await pause(900);
      const tick = await page.evaluate(() => {
        const box = [...document.querySelectorAll('[role="dialog"] input[type="checkbox"]')].find((c) => /back in stock/i.test(c.closest('label')?.innerText || ''));
        if (!box) return null;
        if (!box.checked) box.click();
        return true;
      });
      expect(tick, 'no "Put the items back in stock" tick');
      await page.evaluate(() => { const bs = [...document.querySelectorAll('[role="dialog"] button')].filter((b) => /^Refund/.test(b.textContent.trim()) && !b.disabled); bs[bs.length - 1].click(); });
      let o = null;
      for (let i = 0; i < 40; i += 1) {
        o = (await db.query('SELECT status, cancel_reason FROM shop_orders WHERE public_token = $1', [state.cardToken])).rows[0];
        if (o.status === 'cancelled') break;
        await pause(500);
      }
      expect(o.status === 'cancelled' && o.cancel_reason === 'refunded', `the order is ${o.status} (${o.cancel_reason})`);
      const after = (await db.query('SELECT stock_qty FROM shop_variants WHERE variant_id = $1', [state.polo.v['Youth S']])).rows[0].stock_qty;
      expect(after === before + 2, `Youth S stock ${before} → ${after}`);
      return `#${state.cardOrder} refunded and cancelled; Youth S ${before} → ${after}`;
    }],
  ]);
  await context.close();
}

async function teacher(browser) {
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, DESKTOP, 'teacher');
  await flow('F. A teacher without the Shop permission', page, [
    ['Signs in: no Shop in the menu, and the Orders page is refused', async () => {
      await signIn(page, 'teacher');
      await page.goto(`${WEB}/dashboard`, { waitUntil: 'networkidle2', timeout: LONG });
      await pause(1500);
      const shopLinks = await page.evaluate(() => document.querySelectorAll('a[href^="/admin-panel/shop"]').length);
      expect(shopLinks === 0, `${shopLinks} link(s) to the shop in a teacher's menu`);
      await page.goto(`${WEB}/admin-panel/shop/orders`, { waitUntil: 'networkidle2', timeout: LONG });
      await page.waitForFunction(() => /forbidden|login/.test(location.pathname) || /access|permission/i.test(document.body.innerText), { timeout: 60000 });
      const where = await page.evaluate(() => location.pathname);
      const sees = await text(page);
      expect(!/#\d{4}/.test(sees), 'the teacher can see orders');
      return `sent to ${where}`;
    }],
  ]);
  await context.close();
}

/** Types into the first visible search box on the page (the hand-out screen's search). */
async function search(page, words) {
  const box = await page.evaluateHandle(() => [...document.querySelectorAll('input')]
    .find((x) => (x.type === 'search' || /search/i.test(x.placeholder || '') || /search/i.test(x.getAttribute('aria-label') || '')) && x.offsetParent !== null) || null);
  const el = box.asElement();
  if (!el) throw new Error('No search box on the page');
  await el.click({ clickCount: 3 });
  await page.keyboard.press('Backspace');
  await el.type(words);
}

async function handoutDoor(browser) {
  // A paid order waiting to be handed out, made through the API.
  const items = [{ variantId: state.polo.v['Adult L'], quantity: 1 }];
  const priced = await api.ok('POST', `/shop/public/${SCHOOL.slug}/quote`, { body: { items } });
  const placed = await api.ok('POST', `/shop/public/${SCHOOL.slug}/orders`, {
    body: {
      clientKey: crypto.randomUUID(), items, buyer: { name: 'Door Family', email: 'door.family@example.com' }, student: { name: 'Door Student', grade: '2' },
      fulfilment: 'pickup', method: 'office', expectedTotalCents: priced.totalCents,
    },
  });
  const row = (await db.query('SELECT order_id, order_number FROM shop_orders WHERE public_token = $1', [placed.token])).rows[0];
  await api.ok('POST', `/shop/orders/${row.order_id}/payment`, { body: { kind: 'cash' }, as: 'admin' });
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, PHONE, 'door');
  await flow('G. Hand out at the classroom door (only "Hand out shop orders", on a phone)', page, [
    ['Signs in: the Hand out screen lists the paid order, with no prices', async () => {
      await signIn(page, 'door');
      await page.goto(`${WEB}/admin-panel/shop/hand-out`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /Hand out/, { timeout: LONG });
      await search(page, `#${row.order_number}`);
      await waitText(page, new RegExp(`#${row.order_number}`), { timeout: 30000 });
      const t = await text(page, 'main');
      expect(!/\$\d/.test(t), 'a price is on the hand-out screen');
      expect(/Door Student/.test(t), 'who it is for is missing');
      return `#${row.order_number} for Door Student`;
    }],
    ['Ticks the item handed over: the order is handed over, in her name', async () => {
      // An order with one item has one big tick and no "Mark the rest handed over" button.
      const ticked = await page.evaluate(() => {
        const rest = [...document.querySelectorAll('main button')].find((b) => /^Mark (the rest|all) handed over/.test(b.textContent.trim()) && !b.disabled);
        if (rest) { rest.click(); return 'the button'; }
        const ticks = [...document.querySelectorAll('main [role="checkbox"]')].filter((b) => /^Handed over:/.test(b.getAttribute('aria-label') || '') && b.getAttribute('aria-checked') !== 'true' && !b.disabled);
        ticks.forEach((b) => b.click());
        return ticks.length ? `${ticks.length} tick(s)` : null;
      });
      expect(ticked, 'nothing to tick on the hand-out screen');
      let o = null;
      for (let i = 0; i < 30; i += 1) {
        o = (await db.query('SELECT status FROM shop_orders WHERE order_id = $1', [row.order_id])).rows[0];
        if (o.status === 'handed_over') break;
        await pause(500);
      }
      expect(o.status === 'handed_over', `the order is ${o.status}`);
      const by = (await db.query("SELECT u.first_name FROM shop_order_events e JOIN users u ON u.user_id = e.user_id WHERE e.order_id = $1 AND e.kind = 'handed_over' ORDER BY e.created_at DESC LIMIT 1", [row.order_id])).rows[0];
      expect(by && by.first_name === person('door').first, `handed over by ${by && by.first_name}`);
      return `#${row.order_number} handed over by ${by.first_name}`;
    }],
    ['The rest of the shop is refused (Orders)', async () => {
      await page.goto(`${WEB}/admin-panel/shop/orders`, { waitUntil: 'networkidle2', timeout: LONG });
      await page.waitForFunction(() => !/\/admin-panel\/shop\/orders$/.test(location.pathname) || /access|permission/i.test(document.body.innerText), { timeout: 60000 });
      expect(!/To collect at the office/.test(await text(page)), 'she sees the Orders screen');
      return `sent to ${await page.evaluate(() => location.pathname)}`;
    }],
  ]);
  await context.close();
}

/** At the counter: taps the first size of this product that can be added (not sold out). */
async function addAtCounter(page, productName) {
  const added = await page.evaluate((name) => {
    const b = [...document.querySelectorAll('main button')].find((x) => (x.getAttribute('aria-label') || '').startsWith(`Add ${name}`) && !x.disabled);
    if (!b) return null;
    b.click();
    return b.getAttribute('aria-label');
  }, productName);
  expect(added, `no size of ${productName} can be added at the counter`);
  await page.waitForFunction(() => !/Nothing in it yet/.test(document.querySelector('main')?.innerText || ''), { timeout: 20000 });
  return added;
}

async function counterSale(browser) {
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, DESKTOP, 'admin');
  await flow('H. A sale at the counter (New order, signed in as the full admin)', page, [
    ['New order from Orders: the product picker, who it\'s for, how it\'s paid, Place order', async () => {
      await signIn(page, 'admin');
      await page.goto(`${WEB}/admin-panel/shop/orders`, { waitUntil: 'networkidle2', timeout: LONG });
      await press(page, 'New order', 'main', 60000);
      await page.waitForFunction(() => /\/admin-panel\/shop\/orders\/new/.test(location.pathname), { timeout: 60000 });
      await waitText(page, /Place order/, { timeout: LONG });
      // The products arrive a moment after the screen does.
      await page.waitForFunction((name) => (document.querySelector('main')?.innerText || '').includes(name), { timeout: 60000 }, state.polo.name)
        .catch(() => { throw new Error('the run\'s polo isn\'t in the picker'); });
      const t = await text(page, 'main');
      expect(/Card on their phone|card on their phone/i.test(t) && /Cash/.test(t), 'the ways of paying are missing');
      return 'the New order screen';
    }],
    ['A cash sale to someone who isn\'t a student, taking it now: paid and handed over, marked Counter', async () => {
      await addAtCounter(page, state.polo.name);
      await press(page, 'Someone else', 'main');
      await page.waitForSelector('#counter-name', { timeout: 20000 });
      await page.type('#counter-name', 'Walk-in Parent');
      await page.waitForFunction(() => [...document.querySelectorAll('main button')].some((b) => /^Place order · \$/.test(b.textContent.trim()) && !b.disabled), { timeout: 30000 });
      const label = await page.evaluate(() => { const b = [...document.querySelectorAll('main button')].find((x) => /^Place order · \$/.test(x.textContent.trim())); const said = b.textContent.trim(); b.click(); return said; });
      await page.waitForFunction(() => /\/admin-panel\/shop\/orders\/[0-9a-f-]{36}/.test(location.pathname), { timeout: 60000 });
      await waitText(page, /History/i, { timeout: LONG });
      const t = await text(page, 'main');
      expect(/Counter/.test(t), 'the order isn\'t marked Counter');
      expect(/Handed over/.test(t) && /Paid/.test(t), 'the order isn\'t shown paid and handed over');
      return `"${label}" → ${t.match(/Order #\d+/)?.[0]}, paid and handed over`;
    }],
    ['Card on their phone: the order opens with the QR code and Copy link in front', async () => {
      await page.goto(`${WEB}/admin-panel/shop/orders/new`, { waitUntil: 'networkidle2', timeout: LONG });
      await page.waitForFunction((name) => (document.querySelector('main')?.innerText || '').includes(name), { timeout: 60000 }, state.polo.name);
      await addAtCounter(page, state.polo.name);
      await press(page, 'Someone else', 'main');
      await page.waitForSelector('#counter-name', { timeout: 20000 });
      await page.type('#counter-name', 'Phone Payer');
      await press(page, 'Pickup later', 'main');
      await press(page, 'Card on their phone', 'main');
      await press(page, 'Place order and show the code', 'main', 30000);
      await page.waitForFunction(() => /\/admin-panel\/shop\/orders\/[0-9a-f-]{36}/.test(location.pathname), { timeout: 60000 });
      await page.waitForSelector('#pay-by-phone', { timeout: LONG });
      // The code is fetched after the order shows.
      await page.waitForFunction(() => [...document.querySelectorAll('main img')].some((x) => /^data:image\/svg/.test(x.src) && x.naturalWidth > 0), { timeout: 30000 }).catch(() => {});
      const qr = await page.evaluate(() => { const i = [...document.querySelectorAll('main img')].find((x) => /^data:image\/svg/.test(x.src)); return i ? `${i.naturalWidth}x${i.naturalHeight}` : null; });
      expect(qr, 'no QR code on the order');
      const t = await text(page, 'main');
      expect(/Copy link/.test(t), 'no Copy link beside the code');
      expect(/To pay at the office|to pay/i.test(t), 'the order isn\'t shown as still to pay');
      return `${t.match(/Order #\d+/)?.[0]}: QR code ${qr}, Copy link, still to pay`;
    }],
  ]);
  await context.close();
}

/** Presses the visible, enabled choice (a button or radio) whose words start with `label`; answers whether it could be. */
const choose = (page, label) => page.evaluate((t) => {
  const el = [...document.querySelectorAll('main button, main [role="radio"], main label')]
    .filter((x) => x.offsetParent !== null)
    .find((x) => (x.getAttribute('aria-label') || x.textContent.trim()).startsWith(t));
  if (!el) return 'missing';
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') return 'off';
  el.click();
  return 'pressed';
}, label);

async function twoOptions(browser) {
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, PHONE, 'guest');
  const { colours } = state;
  await flow('I. A product in sizes and colours, bought on a phone (slice 6)', page, [
    ['A row of choices per option; a choice with nothing left is greyed; Add to cart waits for every option', async () => {
      await page.goto(`${SHOP}/${colours.productId}`, { waitUntil: 'networkidle2', timeout: LONG });
      // The option names are drawn in capitals, so the page's text says "COLOUR".
      await waitText(page, /Colour/i, { timeout: LONG });
      const t = await text(page, 'main');
      expect(/Size/i.test(t) && /Colour/i.test(t) && /Youth M/.test(t) && /White/.test(t), 'the two rows of choices are missing');
      expectChosen(await choose(page, 'Youth M'), 'Youth M');
      await pause(400);
      // A choice that can't be had with the others is greyed and says why to a screen reader. It can
      // still be tapped when it exists with other choices (tapping it clears the one in its way).
      const white = await page.evaluate(() => {
        const el = [...document.querySelectorAll('main [role="radio"]')].find((x) => x.textContent.trim().startsWith('White'));
        if (!el) return 'missing';
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') return 'greyed';
        return /\((sold out|not with your other choices)\)/.test(el.textContent) ? 'greyed' : 'open';
      });
      expect(white === 'greyed', `White with Youth M (sold out) is "${white}", not greyed`);
      const asks = await text(page, 'main');
      expect(/Choose a colou?r/i.test(asks), 'Add to cart doesn\'t ask for a colour');
      expectChosen(await choose(page, 'Navy'), 'Navy');
      await press(page, 'Add to cart');
      await waitText(page, /View cart/, { timeout: 20000 });
      return 'Youth M, then Navy';
    }],
    ['The cart shows the combination; checkout at the office; the order line says "Youth M / Navy"', async () => {
      await press(page, 'View cart');
      await page.waitForFunction(() => /\/shop\/cart/.test(location.pathname) && /Total/.test(document.body.innerText), { timeout: LONG });
      expect(/Youth M \/ Navy/.test(await text(page)), 'the cart doesn\'t show "Youth M / Navy"');
      await press(page, 'Checkout');
      await page.waitForFunction(() => /Place order/.test(document.body.innerText), { timeout: LONG });
      await page.type('#co-name', 'Colour Guest');
      await page.type('#co-email', 'colour.guest@example.com');
      await page.type('#co-student', 'Sam Colour');
      await press(page, 'Pick up at the office');
      await press(page, 'Pay at the office');
      await press(page, 'Place order');
      await page.waitForFunction(() => /^\/pay\//.test(location.pathname), { timeout: 90000 });
      await waitText(page, /Order #\d+/, { timeout: 90000 });
      const token = (await page.evaluate(() => location.pathname)).split('/').pop();
      const { rows: [line] } = await db.query('SELECT l.variant_label FROM shop_order_lines l JOIN shop_orders o ON o.order_id = l.order_id WHERE o.public_token = $1', [token]);
      expect(line && line.variant_label === 'Youth M / Navy', `the order line says "${line && line.variant_label}"`);
      return `${(await text(page)).match(/Order #\d+/)[0]}: ${line.variant_label}`;
    }],
  ]);
  await context.close();
}

function expectChosen(result, label) {
  expect(result === 'pressed', `the choice "${label}" is ${result}`);
}

async function bundle(browser) {
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, PHONE, 'guest');
  const { kit, polo, agenda } = state;
  await flow('J. A bundle bought on a phone, then handed over item by item (slice 7)', page, [
    ['The bundle\'s card says "Bundle" and what it saves', async () => {
      await page.goto(SHOP, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, new RegExp(kit.name), { timeout: LONG });
      const card = await page.evaluate((n) => {
        const a = [...document.querySelectorAll('a')].find((x) => x.textContent.includes(n));
        return a ? a.innerText.replace(/\s+/g, ' ') : '';
      }, kit.name);
      expect(/Bundle/i.test(card), `the card doesn't say Bundle: "${card.slice(0, 160)}"`);
      expect(/Save \$5\.00/.test(card), `the card doesn't say "Save $5.00": "${card.slice(0, 160)}"`);
      return card.slice(0, 120);
    }],
    ['Its page lists what\'s in it; Add to cart waits for the polo\'s size', async () => {
      await page.goto(`${SHOP}/${kit.productId}`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, new RegExp(agenda.name), { timeout: LONG });
      const t = await text(page, 'main');
      expect(t.includes(polo.name) && t.includes(agenda.name), 'the items aren\'t listed');
      expect(/Choose a size/i.test(t), 'Add to cart doesn\'t ask for the polo\'s size');
      expectChosen(await choose(page, 'Youth S'), 'Youth S');
      await press(page, 'Add to cart');
      await waitText(page, /View cart/, { timeout: 20000 });
      return 'Youth S chosen for the polo; the agenda needs no choice';
    }],
    ['The cart shows the items under the bundle; checkout at the office; the order has the bundle and its items', async () => {
      await press(page, 'View cart');
      await page.waitForFunction(() => /\/shop\/cart/.test(location.pathname) && /Total/.test(document.body.innerText), { timeout: LONG });
      const cart = await text(page);
      expect(cart.includes(kit.name) && /Youth S/.test(cart) && cart.includes(agenda.name), 'the cart doesn\'t show the bundle with its items');
      await press(page, 'Checkout');
      await page.waitForFunction(() => /Place order/.test(document.body.innerText), { timeout: LONG });
      await page.type('#co-name', 'Kit Guest');
      await page.type('#co-email', 'kit.guest@example.com');
      await page.type('#co-student', 'Sam Kit');
      await press(page, 'Pick up at the office');
      await press(page, 'Pay at the office');
      await press(page, 'Place order');
      await page.waitForFunction(() => /^\/pay\//.test(location.pathname), { timeout: 90000 });
      await waitText(page, /Order #\d+/, { timeout: 90000 });
      const token = (await page.evaluate(() => location.pathname)).split('/').pop();
      const { rows } = await db.query(
        'SELECT l.kind, l.product_name, l.variant_label FROM shop_order_lines l JOIN shop_orders o ON o.order_id = l.order_id WHERE o.public_token = $1 ORDER BY l.sort_order', [token],
      );
      expect(rows.map((l) => l.kind).join() === 'bundle,part,part', `the order's lines: ${JSON.stringify(rows)}`);
      expect(rows[1].variant_label === 'Youth S', `the polo is "${rows[1].variant_label}"`);
      const { rows: [o] } = await db.query('SELECT order_id, order_number FROM shop_orders WHERE public_token = $1', [token]);
      state.kitOrder = o;
      return `#${o.order_number}: ${rows.map((l) => [l.product_name, l.variant_label].filter(Boolean).join(' · ')).join(', ')}`;
    }],
  ]);
  await context.close();
  if (!state.kitOrder) return;
  const office = await browser.createBrowserContext();
  const desk = await guardedPage(office, DESKTOP, 'admin');
  await flow('J2. The office hands the bundle over, item by item', desk, [
    ['The order shows the bundle with its items under it; ticking the items hands it over', async () => {
      await signIn(desk, 'admin');
      await desk.goto(`${WEB}/admin-panel/shop/orders/${state.kitOrder.order_id}`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(desk, /History/i, { timeout: LONG });
      const t = await text(desk, 'main');
      expect(t.includes(kit.name) && t.includes(polo.name) && t.includes(agenda.name), 'the bundle and its items aren\'t on the order');
      await press(desk, 'Mark the rest handed over', 'main').catch(async () => {
        await desk.evaluate(() => [...document.querySelectorAll('main [role="checkbox"], main input[type="checkbox"]')]
          .filter((x) => /hand/i.test(x.getAttribute('aria-label') || '') && !x.disabled && x.getAttribute('aria-checked') !== 'true' && !x.checked)
          .forEach((x) => x.click()));
      });
      let d = null;
      for (let i = 0; i < 30; i += 1) {
        d = await api.ok('GET', `/shop/orders/${state.kitOrder.order_id}`, { as: 'admin' });
        if (d.status === 'handed_over') break;
        await pause(500);
      }
      expect(d.status === 'handed_over' && d.lines[0].handedOver === 1, `the order is ${d.status}, the bundle ${d.lines[0].handedOver} of 1 handed over`);
      return `#${d.orderNumber}: ${d.itemsSummary}, handed over`;
    }],
  ]);
  await office.close();
}

// ─── Slice 8: a code at checkout ─────────────────────────────────────

/**
 * The code box on the page: the visible input asking for a code (by its
 * placeholder, label, name or id), marked so it can be typed into. Answers
 * its selector, or null.
 */
async function codeField(page) {
  const found = await page.evaluate(() => {
    const visible = (x) => x.offsetParent !== null || x.getClientRects().length;
    const labelOf = (x) => [x.placeholder, x.getAttribute('aria-label'), x.name, x.id, x.labels && [...x.labels].map((l) => l.textContent).join(' ')].join(' ');
    const input = [...document.querySelectorAll('input')].filter(visible).find((x) => /code/i.test(labelOf(x)) && !/post|zip/i.test(labelOf(x)));
    if (!input) return false;
    input.setAttribute('data-qa', 'code');
    return true;
  });
  return found ? 'input[data-qa="code"]' : null;
}

/** The words of the elements drawn as crossed out (an ordinary price before what came off). */
const crossedOut = (page) => page.evaluate(() => [...document.querySelectorAll('s, del, [style*="line-through"], .line-through')]
  .filter((x) => x.offsetParent !== null || x.getClientRects().length).map((x) => x.textContent.trim()));

async function discountCode(browser) {
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, PHONE, 'guest');
  const { polo, code } = state;
  if (!code) {
    r.section('K. A code applied at checkout on a phone; the office\'s order screen shows what came off (slice 8)');
    r.skip('The code for this run', 'it couldn\'t be made (see "Before anything")');
    await context.close();
    return;
  }
  await flow('K. A code applied at checkout on a phone; the office\'s order screen shows what came off (slice 8)', page, [
    ['Into the cart; "Have a code?" says why a wrong code can\'t be used', async () => {
      await page.goto(`${SHOP}/${polo.productId}`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /Add to cart|Choose a size/, { timeout: LONG });
      await press(page, 'Youth S');
      await press(page, 'Add to cart');
      await waitText(page, /View cart/, { timeout: 20000 });
      await press(page, 'View cart');
      await page.waitForFunction(() => /\/shop\/cart/.test(location.pathname) && /Total/.test(document.body.innerText), { timeout: LONG });
      await press(page, 'Have a code?');
      const field = await codeField(page);
      expect(field, 'no box for a code after "Have a code?"');
      await page.type(field, 'NOT-A-CODE');
      await press(page, 'Apply');
      await waitText(page, /We couldn't find that code\./, { timeout: 20000 });
      return '"We couldn\'t find that code."';
    }],
    ['The code (typed in lower case) applies: a chip with Remove, the polo\'s $28.00 crossed out, a Discounts line', async () => {
      const field = await codeField(page);
      expect(field, 'the box for a code went away');
      await setValue(page, field, code.code.toLowerCase());
      await press(page, 'Apply');
      // The totals hold a place for "Discounts" while the code is checked: wait for what came off (10% of $28.00).
      await waitText(page, /2\.80/, { timeout: 20000 });
      const t = await text(page);
      expect(/Discounts/.test(t), 'no Discounts line in the totals');
      expect(t.includes(code.code), `the applied code ${code.code} isn't shown`);
      // Remove is an × on the code's chip, named "Remove" for screen readers.
      const removable = await page.evaluate(() => [...document.querySelectorAll('button')]
        .some((b) => (b.offsetParent !== null || b.getClientRects().length) && /^Remove$/.test((b.getAttribute('aria-label') || b.textContent || '').trim())));
      expect(removable, 'no "Remove" beside the applied code');
      const crossed = await crossedOut(page);
      expect(crossed.some((x) => /\$28\.00/.test(x)), `the ordinary price isn't crossed out (crossed out: ${JSON.stringify(crossed)})`);
      // 10% of $28.00 is $2.80.
      expect(/2\.80/.test(t), 'what came off ($2.80) isn\'t shown');
      return t.match(/Discounts[^A-Za-z]*\$?[\d.,]+/)?.[0] || 'Discounts shown';
    }],
    ['Checkout keeps the code; the order at the office has it, $2.80 off', async () => {
      await press(page, 'Checkout');
      await page.waitForFunction(() => /Place order/.test(document.body.innerText), { timeout: LONG });
      const t = await text(page);
      expect(t.includes(code.code) && /Discounts/.test(t), 'checkout doesn\'t show the code and the Discounts line');
      await page.type('#co-name', 'Code Guest');
      await page.type('#co-email', 'code.guest@example.com');
      await page.type('#co-student', 'Sam Code');
      await press(page, 'Pick up at the office');
      await press(page, 'Pay at the office');
      await press(page, 'Place order');
      await page.waitForFunction(() => /^\/pay\//.test(location.pathname), { timeout: 90000 });
      await waitText(page, /Order #\d+/, { timeout: 90000 });
      const token = (await page.evaluate(() => location.pathname)).split('/').pop();
      const { rows: [o] } = await db.query('SELECT order_id, order_number, discount_code, discount_cents, total_cents FROM shop_orders WHERE public_token = $1', [token]);
      expect(o && o.discount_code === code.code && o.discount_cents === 280, `the order: ${JSON.stringify(o)}`);
      const after = await text(page);
      expect(after.includes(code.code) || /Discounts/.test(after), 'the order page doesn\'t say what came off');
      state.codeOrder = o;
      return `#${o.order_number}: ${o.discount_code}, $${(o.discount_cents / 100).toFixed(2)} off, $${(o.total_cents / 100).toFixed(2)}`;
    }],
  ]);
  await context.close();
  if (!state.codeOrder) return;
  const office = await browser.createBrowserContext();
  const desk = await guardedPage(office, DESKTOP, 'admin');
  await flow('K2. The office\'s order screen shows the code and what came off', desk, [
    ['The order names the code, the polo\'s ordinary price and what came off', async () => {
      await signIn(desk, 'admin');
      await desk.goto(`${WEB}/admin-panel/shop/orders/${state.codeOrder.order_id}`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(desk, /History/i, { timeout: LONG });
      const t = await text(desk, 'main');
      expect(t.includes(code.code), `the order screen doesn't name the code ${code.code}`);
      expect(/2\.80/.test(t), 'the order screen doesn\'t show $2.80 off');
      const crossed = await crossedOut(desk);
      expect(crossed.some((x) => /\$28\.00/.test(x)) || /28\.00/.test(t), 'the ordinary price isn\'t on the order screen');
      return `#${state.codeOrder.order_number}: ${code.code}`;
    }],
  ]);
  await office.close();
}

/** L. A teacher buys at the staff price as themselves: no student asked, the order is theirs. */
async function staffBuys(browser) {
  const title = 'L. A teacher buys at the staff price, as themselves (slice 8)';
  // A product of this flow's own, so no other flow's prices change: $15.00, $10.00 for staff, no tax.
  const mug = await fixtures.makeProduct(api, {
    name: NAME('Staff mug'), priceCents: 1500, colour: '#00a3b4',
    variants: [{ label: 'One size', priceCents: null, stockQty: 20, hidden: false }],
  });
  state.products.push(mug.productId);
  const priced = await api.call('PATCH', `/shop/products/${mug.productId}`, { body: { staffPriceCents: 1000 }, as: 'admin' });
  if (priced.status !== 200) {
    r.section(title);
    r.skip('The staff price for this run', `it couldn't be set (${priced.status})`);
    return;
  }
  const context = await browser.createBrowserContext();
  const page = await guardedPage(context, DESKTOP, 'teacher');
  await flow(title, page, [
    ['Signed in, the teacher sees "Staff price" $10.00 with the ordinary $15.00 crossed out', async () => {
      await signIn(page, 'teacher');
      await page.goto(`${SHOP}/${mug.productId}`, { waitUntil: 'networkidle2', timeout: LONG });
      await waitText(page, /Staff price/, { timeout: LONG });
      const t = await text(page);
      expect(/\$10\.00/.test(t), 'the staff price $10.00 isn\'t shown');
      const crossed = await crossedOut(page);
      expect(crossed.some((x) => /\$15\.00/.test(x)), `the ordinary price isn't crossed out (crossed out: ${JSON.stringify(crossed)})`);
      return 'Staff price $10.00, was $15.00';
    }],
    ['Checkout says "Ordering as staff" and asks for no student; the order is the teacher\'s own, $5.00 off', async () => {
      await press(page, 'Add to cart');
      await waitText(page, /View cart/, { timeout: 20000 });
      await press(page, 'View cart');
      await page.waitForFunction(() => /\/shop\/cart/.test(location.pathname) && /Total/.test(document.body.innerText), { timeout: LONG });
      await waitText(page, /Staff price/, { timeout: 20000 });
      await press(page, 'Checkout');
      await page.waitForFunction(() => /Place order/.test(document.body.innerText), { timeout: LONG });
      const t = await text(page);
      expect(/Ordering as staff/.test(t), 'checkout doesn\'t say "Ordering as staff"');
      expect(!(await page.$('#co-student')), 'checkout asks a staff member for a student');
      await press(page, 'Pick up at the office');
      await press(page, 'Pay at the office');
      await press(page, 'Place order');
      await page.waitForFunction(() => /^\/pay\//.test(location.pathname), { timeout: 90000 });
      await waitText(page, /Order #\d+/, { timeout: 90000 });
      const token = (await page.evaluate(() => location.pathname)).split('/').pop();
      const { rows: [o] } = await db.query(
        `SELECT o.order_number, o.discount_cents, o.total_cents, o.staff_user_id, u.email
           FROM shop_orders o LEFT JOIN users u ON u.user_id = o.staff_user_id WHERE o.public_token = $1`, [token],
      );
      // 1 × $15.00, $5.00 off at the staff price, no tax: $10.00.
      expect(o && o.email === person('teacher').email && o.discount_cents === 500 && o.total_cents === 1000, `the order: ${JSON.stringify(o)}`);
      return `#${o.order_number}: $${(o.total_cents / 100).toFixed(2)}, $${(o.discount_cents / 100).toFixed(2)} off, placed as ${o.email}`;
    }],
  ]);
  await context.close();
}

async function cleanUp() {
  for (const id of state.products) await api.call('POST', `/shop/products/${id}/status`, { body: { status: 'archived' }, as: 'admin' }).catch(() => {});
  if (state.code) {
    const del = await api.call('DELETE', `/shop/discounts/${state.code.codeId}`, { as: 'admin' }).catch(() => ({ status: 0 }));
    if (del.status === 409) await api.call('PATCH', `/shop/discounts/${state.code.codeId}`, { body: { active: false }, as: 'admin' }).catch(() => {});
  }
  const b = state.settingsBefore;
  if (b) {
    await api.call('PUT', '/shop/settings', {
      as: 'admin',
      body: { offerPickup: b.offerPickup, offerSendHome: b.offerSendHome, allowOffline: b.allowOffline, whoCanOrder: b.whoCanOrder, notifyMode: b.notifyMode, pickupNote: b.pickupNote, closedMessage: b.closedMessage },
    }).catch(() => {});
    await api.call('PUT', '/shop/settings', { body: { isOpen: b.isOpen }, as: 'admin' }).catch(() => {});
  }
}

async function main() {
  console.log(`Shop QA, browser run ${RUN}: website ${WEB}, backend ${cfg.apiUrl}, Chrome ${cfg.headless ? 'hidden' : 'visible'}`);
  let browser;
  try {
    await setUp();
    browser = await launch({ headless: cfg.headless });
    await webPreflight(browser);
  } catch (error) {
    console.error(`\nSTOPPED before the browser checks: ${error.message}`);
    if (browser) await browser.close();
    await cleanUp().catch(() => {});
    await db.end();
    process.exit(2);
  }
  // `node qa/shop/check-browser.js G I` runs only those flows (by their letter), to try one again.
  // E (the refund) needs A's card order, so ask for both: `A E`.
  const flows = {
    A: guestCard, B: guestOffice, C: parent, D: officeScreens, E: refund, F: teacher, G: handoutDoor, H: counterSale, I: twoOptions, J: bundle,
    K: discountCode, L: staffBuys,
  };
  const asked = process.argv.slice(2).map((a) => a.toUpperCase()).filter((a) => flows[a]);
  for (const [letter, f] of Object.entries(flows)) {
    if (asked.length && !asked.includes(letter)) continue;
    try {
      await f(browser);
    } catch (error) {
      r.fail(`${f.name}: the flow stopped part-way`, error.message.split('\n')[0]);
    }
  }
  await browser.close();
  await cleanUp();
  await db.end();
  const extra = [];
  extra.push(state.consoleErrors.length ? `\nConsole errors seen (${state.consoleErrors.length}):\n${state.consoleErrors.map((e) => `  - ${e}`).join('\n')}` : '\nNo console errors on any page.');
  if (state.blocked.size) extra.push(`Requests blocked (not this computer, not Stripe): ${[...state.blocked].join(', ')}`);
  extra.push(`Screenshots: ${SHOTS}`);
  process.exit(r.finish(extra));
}

main();
