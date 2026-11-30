// services/shop/settings.js
//
// Shop settings: one row per school, answered with the defaults until the
// office first saves. Read-only alongside them: whether the school can take
// cards (Stripe connected and active) and its live tax rates, for the tax
// picker.
//
// Rules this module keeps:
//   - At least one way for families to get their order stays on.
//   - isOpen is stored but has no control in this slice: a save ignores it.
//   - The extra addresses told about new orders are lower-cased and deduped.

const db = require('../../config/database');
const q = require('../../queries/shop.queries');
const charges = require('../payments/charges');
const taxSettings = require('../payments/taxSettings');
const { EMAIL_RE } = require('../payments/guardians');
const { ShopError, inTransaction, optionalText, has } = require('./common');

const MAX_NAME = 80;
const MAX_NOTE = 1000;
const MAX_EXTRA_EMAILS = 10;
const NO_WAY_TO_GET_IT = 'Choose at least one way for families to get their order.';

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
});

/** What a product's sale depends on: can the shop be paid at all? */
async function payContext(school, conn = db) {
  const [{ rows: [row] }, { online }] = await Promise.all([
    conn.query(q.selectSettings, [school]),
    charges.availability(school),
  ]);
  return { canTakeCards: online, allowOffline: (row || DEFAULTS).allow_offline };
}

function toSettings(row, { schoolName, canTakeCards, taxRates }) {
  return {
    isOpen: row.is_open,
    name: row.name,
    displayName: row.name || `${schoolName || 'School'} Shop`,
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
    canTakeCards,
    taxRates: taxRates.filter((r) => !r.archived).map(({ taxRateId, name, rateMilli }) => ({ taxRateId, name, rateMilli })),
  };
}

/** GET /api/shop/settings */
async function load(school) {
  const [{ rows: [row] }, { rows: [schoolRow] }, { online }, taxRates] = await Promise.all([
    db.query(q.selectSettings, [school]),
    db.query(q.selectSchoolName, [school]),
    charges.availability(school),
    taxSettings.listRates(db, school),
  ]);
  return toSettings(row || DEFAULTS, { schoolName: schoolRow?.name, canTakeCards: online, taxRates });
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

/**
 * The writable fields that were sent, checked, as columns. Fields not sent
 * are left out; isOpen is ignored in this slice.
 */
function normalize(body = {}) {
  const out = {};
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
  return out;
}

/** PUT /api/shop/settings: any of the writable fields; the rest stay as they are. */
async function update({ school, body, user }) {
  const changes = normalize(body);
  await inTransaction(async (tx) => {
    await tx.query(q.ensureSettings, [school]);
    const { rows: [current] } = await tx.query(q.lockSettings, [school]);
    const next = { ...current, ...changes };
    if (!next.offer_pickup && !next.offer_send_home) throw new ShopError(400, NO_WAY_TO_GET_IT);
    await tx.query(q.updateSettings, [
      school, next.name, next.intro, next.closed_message, next.who_can_order, next.offer_pickup, next.offer_send_home,
      next.pickup_note, next.allow_offline, next.hold_days, next.notify_mode, next.notify_extra_emails, next.tax_mode,
      user?.userId || null,
    ]);
  });
  return load(school);
}

module.exports = { load, update, payContext, normalize, DEFAULTS };
