// services/shop/settings.js
//
// Shop settings: one row per school, answered with the defaults until the
// office first saves. Read-only alongside them: whether the school can take
// cards (Stripe connected and active) and its live tax rates, for the tax
// picker.
//
// Rules this module keeps:
//   - At least one way for families to get their order stays on.
//   - The shop opens only with a product on sale and a way to be paid (cards,
//     or paying at the office): CANT_OPEN, with every problem in order.
//   - While it is open and cards can't be taken, paying at the office can't
//     be turned off (NO_WAY_TO_PAY).
//   - The extra addresses told about new orders are lower-cased and deduped.
//   - The low mark (low_stock_at, 1 to 50) is the office's "low" everywhere
//     and the low-stock email's; families' "Only 2 left" keeps its fixed 3.
//   - The sibling percent (slice 8, sibling_percent): 1 to 90, or null for
//     none (services/shop/discounts.js says how it applies).

const QRCode = require('qrcode');
const db = require('../../config/database');
const imageStore = require('./imageStore');
const q = require('../../queries/shop.queries');
const orderQueries = require('../../queries/shopOrders.queries');
const officeQ = require('../../queries/shopOffice.queries');
const charges = require('../payments/charges');
const taxSettings = require('../payments/taxSettings');
const { EMAIL_RE } = require('../payments/guardians');
const { GRADES } = require('./options');
const { ShopError, inTransaction, optionalText, has } = require('./common');

const MAX_NAME = 80;
const MAX_NOTE = 1000;
const MAX_EXTRA_EMAILS = 10;
const NO_WAY_TO_GET_IT = 'Choose at least one way for families to get their order.';
const CANT_OPEN = Object.freeze({
  products: 'Put at least one product on sale first.',
  payment: 'Your shop needs a way to be paid: connect Stripe, or allow paying at the office.',
});
const NO_WAY_TO_PAY = 'While the shop is open it needs a way to be paid. Connect Stripe first, or close the shop.';

// The table's defaults (shop_catalogue_migration.sql), for a school with no row yet.
const DEFAULTS = Object.freeze({
  is_open: false,
  name: null,
  intro: null,
  closed_message: null,
  who_can_order: 'anyone',
  offer_pickup: true,
  offer_send_home: true,
  pickup_note: null,
  allow_offline: true,
  hold_days: 7,
  notify_mode: 'each',
  notify_extra_emails: [],
  tax_mode: 'added',
  banner_path: null,
  banner_small_path: null,
  low_stock_alerts: true,
  low_stock_at: 3,
  sibling_percent: null,
});

const LOW_STOCK_MIN = 1;
const LOW_STOCK_MAX = 50;
const LOW_STOCK_AT = 'Choose a number from 1 to 50.';
const SIBLING_PERCENT = 'Choose a percent from 1 to 90.';

/** The school's low mark: a size with this many or fewer left is low (the office's call-outs and the low-stock email). */
const lowMarkOf = (row) => (Number.isInteger(row?.low_stock_at) ? row.low_stock_at : DEFAULTS.low_stock_at);

/** The banner's two public URLs (null without one). */
const bannerOf = (row) => ({
  bannerUrl: imageStore.publicUrl(row?.banner_path || null),
  bannerSmallUrl: imageStore.publicUrl(row?.banner_small_path || null),
});

/** The shop's public page, '/<school link name>/shop' (null for a school without a link name). */
const shopPathOf = (slug) => (slug ? `/${slug}/shop` : null);

/** The name families see: the shop's own, else "<School> Shop". */
const displayNameOf = (row, schoolName) => (row && row.name) || `${schoolName || 'School'} Shop`;

/** The shop's link and whether it is open, for the office's Products page and summary. */
async function link(school, conn = db) {
  const [{ rows: [row] }, { rows: [schoolRow] }] = await Promise.all([
    conn.query(q.selectSettings, [school]),
    conn.query(q.selectSchoolName, [school]),
  ]);
  return { path: shopPathOf(schoolRow?.slug), open: Boolean((row || DEFAULTS).is_open) };
}

/** What a product's sale depends on: can the shop be paid at all? */
async function payContext(school, conn = db) {
  const [{ rows: [row] }, { online }] = await Promise.all([
    conn.query(q.selectSettings, [school]),
    charges.availability(school),
  ]);
  return { canTakeCards: online, allowOffline: (row || DEFAULTS).allow_offline };
}

function toSettings(row, { schoolName, slug, canTakeCards, taxRates, productsOnSale }) {
  return {
    isOpen: row.is_open,
    name: row.name,
    displayName: displayNameOf(row, schoolName),
    intro: row.intro,
    closedMessage: row.closed_message,
    whoCanOrder: row.who_can_order,
    offerPickup: row.offer_pickup,
    offerSendHome: row.offer_send_home,
    pickupNote: row.pickup_note,
    allowOffline: row.allow_offline,
    holdDays: row.hold_days,
    notifyMode: row.notify_mode,
    notifyExtraEmails: row.notify_extra_emails || [],
    taxMode: row.tax_mode,
    ...bannerOf(row),
    lowStockAlerts: row.low_stock_alerts !== false,
    lowStockAt: lowMarkOf(row),
    // Slice 8: off the second child's items onward (null: no sibling price).
    siblingPercent: row.sibling_percent ?? null,
    canTakeCards,
    taxRates: taxRates.filter((r) => !r.archived).map(({ taxRateId, name, rateMilli }) => ({ taxRateId, name, rateMilli })),
    shopPath: shopPathOf(slug),
    productsOnSale,
    // The school's grades in order, for "Only for certain grades" (slice 6).
    grades: [...GRADES],
  };
}

/** GET /api/shop/settings */
async function load(school) {
  const [{ rows: [row] }, { rows: [schoolRow] }, { online }, taxRates, { rows: [onSale] }] = await Promise.all([
    db.query(q.selectSettings, [school]),
    db.query(q.selectSchoolName, [school]),
    charges.availability(school),
    taxSettings.listRates(db, school),
    db.query(orderQueries.countProductsOnSale, [school]),
  ]);
  return toSettings(row || DEFAULTS, {
    schoolName: schoolRow?.name, slug: schoolRow?.slug, canTakeCards: online, taxRates, productsOnSale: onSale.n,
  });
}

const oneOf = (value, allowed, message) => {
  if (!allowed.includes(value)) throw new ShopError(400, message);
  return value;
};

const yesNo = (value, message) => {
  if (typeof value !== 'boolean') throw new ShopError(400, message);
  return value;
};

function cleanEmails(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new ShopError(400, 'Send the extra addresses as a list.');
  const out = [];
  for (const entry of value) {
    const email = String(entry ?? '').trim().toLowerCase();
    if (!email) continue;
    if (!EMAIL_RE.test(email) || email.length > 254) throw new ShopError(400, `${String(entry).trim()} isn't an email address.`);
    if (!out.includes(email)) out.push(email);
  }
  if (out.length > MAX_EXTRA_EMAILS) throw new ShopError(400, `Add up to ${MAX_EXTRA_EMAILS} extra addresses.`);
  return out;
}

/** The writable fields that were sent, checked, as columns. Fields not sent are left out. */
function normalize(body = {}) {
  const out = {};
  if (has(body, 'isOpen')) out.is_open = yesNo(body.isOpen, 'Say whether the shop is open.');
  if (has(body, 'name')) out.name = optionalText(body.name, MAX_NAME, `Keep the shop's name to ${MAX_NAME} characters.`);
  if (has(body, 'intro')) out.intro = optionalText(body.intro, MAX_NOTE, `Keep the welcome text to ${MAX_NOTE.toLocaleString('en-CA')} characters.`);
  if (has(body, 'closedMessage')) {
    out.closed_message = optionalText(body.closedMessage, MAX_NOTE, `Keep the closed message to ${MAX_NOTE.toLocaleString('en-CA')} characters.`);
  }
  if (has(body, 'pickupNote')) {
    out.pickup_note = optionalText(body.pickupNote, MAX_NOTE, `Keep the pickup instructions to ${MAX_NOTE.toLocaleString('en-CA')} characters.`);
  }
  if (has(body, 'whoCanOrder')) out.who_can_order = oneOf(body.whoCanOrder, ['anyone', 'families'], 'Choose who can order: anyone with the link, or signed-in families.');
  if (has(body, 'offerPickup')) out.offer_pickup = yesNo(body.offerPickup, 'Say whether families can pick up at the office.');
  if (has(body, 'offerSendHome')) out.offer_send_home = yesNo(body.offerSendHome, 'Say whether orders can be sent home with the student.');
  if (has(body, 'allowOffline')) out.allow_offline = yesNo(body.allowOffline, 'Say whether families can pay at the office.');
  if (has(body, 'holdDays')) {
    if (!Number.isInteger(body.holdDays) || body.holdDays < 1 || body.holdDays > 60) {
      throw new ShopError(400, 'Hold unpaid office orders for 1 to 60 days.');
    }
    out.hold_days = body.holdDays;
  }
  if (has(body, 'notifyMode')) out.notify_mode = oneOf(body.notifyMode, ['each', 'daily'], 'Choose an email for every order or a daily summary.');
  if (has(body, 'notifyExtraEmails')) out.notify_extra_emails = cleanEmails(body.notifyExtraEmails);
  if (has(body, 'taxMode')) out.tax_mode = oneOf(body.taxMode, ['added', 'included'], 'Choose whether tax is added on top or included in the prices.');
  if (has(body, 'lowStockAlerts')) out.low_stock_alerts = yesNo(body.lowStockAlerts, 'Say whether to email you when a size is running low.');
  if (has(body, 'lowStockAt')) {
    if (!Number.isInteger(body.lowStockAt) || body.lowStockAt < LOW_STOCK_MIN || body.lowStockAt > LOW_STOCK_MAX) {
      throw new ShopError(400, LOW_STOCK_AT);
    }
    out.low_stock_at = body.lowStockAt;
  }
  if (has(body, 'siblingPercent')) {
    if (body.siblingPercent === null || body.siblingPercent === '') out.sibling_percent = null;
    else if (!Number.isInteger(body.siblingPercent) || body.siblingPercent < 1 || body.siblingPercent > 90) throw new ShopError(400, SIBLING_PERCENT);
    else out.sibling_percent = body.siblingPercent;
  }
  return out;
}

/** Why the shop can't open, in the order the office should fix them. */
async function openProblems(tx, school, next, canTakeCards) {
  const { rows: [{ n }] } = await tx.query(orderQueries.countProductsOnSale, [school]);
  const problems = [];
  if (n === 0) problems.push(CANT_OPEN.products);
  if (!canTakeCards && !next.allow_offline) problems.push(CANT_OPEN.payment);
  return problems;
}

/** PUT /api/shop/settings: any of the writable fields; the rest stay as they are. */
async function update({ school, body, user }) {
  const changes = normalize(body);
  const { online: canTakeCards } = await charges.availability(school);
  await inTransaction(async (tx) => {
    await tx.query(q.ensureSettings, [school]);
    const { rows: [current] } = await tx.query(q.lockSettings, [school]);
    const next = { ...current, ...changes };
    if (!next.offer_pickup && !next.offer_send_home) throw new ShopError(400, NO_WAY_TO_GET_IT);
    if (next.is_open && !current.is_open) {
      const problems = await openProblems(tx, school, next, canTakeCards);
      if (problems.length) throw new ShopError(409, problems[0], 'CANT_OPEN', { problems });
    } else if (next.is_open && current.allow_offline && !next.allow_offline && !canTakeCards) {
      throw new ShopError(409, NO_WAY_TO_PAY, 'NO_WAY_TO_PAY');
    }
    await tx.query(q.updateSettings, [
      school, next.name, next.intro, next.closed_message, next.who_can_order, next.offer_pickup, next.offer_send_home,
      next.pickup_note, next.allow_offline, next.hold_days, next.notify_mode, next.notify_extra_emails, next.tax_mode,
      user?.userId || null, next.is_open, next.low_stock_alerts, next.low_stock_at, next.sibling_percent ?? null,
    ]);
    // The daily summary starts now: the orders before it were emailed one by one.
    if (current.notify_mode !== 'daily' && next.notify_mode === 'daily') await tx.query(officeQ.startSummaries, [school]);
  });
  return load(school);
}

/** The site families open (FRONTEND_URL), with no slash at the end; schoolmule.ca when it isn't set. */
const siteUrl = () => (process.env.FRONTEND_URL || 'https://schoolmule.ca').replace(/\/+$/, '');

const NO_LINK = "Your school doesn't have a link name yet, so the shop has no link to share.";

/** GET /api/shop/settings/qr: the shop's full link and a QR code for it (SVG). 404 without a link name. */
async function qr(school) {
  const { rows: [schoolRow] } = await db.query(q.selectSchoolName, [school]);
  const path = shopPathOf(schoolRow?.slug);
  if (!path) throw new ShopError(404, NO_LINK, 'NO_LINK');
  const url = `${siteUrl()}${path}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return { svg, url };
}

module.exports = {
  load, update, payContext, normalize, link, qr, shopPathOf, displayNameOf, siteUrl, lowMarkOf, bannerOf,
  DEFAULTS, CANT_OPEN, NO_WAY_TO_PAY, NO_LINK, LOW_STOCK_AT, SIBLING_PERCENT,
};
