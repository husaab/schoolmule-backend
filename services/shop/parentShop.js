// services/shop/parentShop.js
//
// The parent portal's Shop (slice 4, GET /api/parent-portal/shop):
// ParentShop, the shop's facts for the parent's school and the parent's own
// orders. The sidebar asks for it on every page load, so it is three small
// reads, and a fourth (the school's Stripe account) only when the shop is
// open and paying at the office is off.
//
// Rules this module keeps:
//   - A parent's orders are the ones placed signed in as that parent
//     (shop_orders.parent_user_id), at their school, in the server's Stripe
//     mode. A guest's order never appears, whatever email it carries.
//   - Every such order is listed (newest first, up to 50) except a card order
//     cancelled because it was never paid (FAMILY_SEES); one still waiting
//     for its payment is listed.
//   - `show` (the Shop entry) when the shop is open and has a link, or when
//     an order is listed.
//
// An order's words are the office's (services/shop/officeView.js): its
// payment read from its charge, what is still owed, the items line and the
// hold. Only "for whom" is the family's own: the children's first names.

const db = require('../../config/database');
const shopQueries = require('../../queries/shop.queries');
const q = require('../../queries/parentShop.queries');
const charges = require('../payments/charges');
const imageStore = require('./imageStore');
const officeView = require('./officeView');
const { DEFAULTS, displayNameOf, shopPathOf } = require('./settings');

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/** "Noor · Zayd": the first name of each child the lines are for, in order; null when no line names a child. */
function forWhom(lines) {
  const names = officeView.childrenOf(lines).map((c) => firstName(c.name)).filter(Boolean);
  return names.length ? names.join(' · ') : null;
}

/** ParentOrder, from a selectParentOrders row. */
function toParentOrder(row) {
  const lines = row.lines || [];
  const office = officeView.toRow(row, lines);
  return {
    orderNumber: office.orderNumber,
    placedAt: office.placedAt,
    status: office.status,
    payment: office.payment,
    method: office.method,
    fulfilment: office.fulfilment,
    itemsSummary: office.itemsSummary,
    itemCount: office.itemCount,
    forWhom: forWhom(lines),
    thumbUrl: imageStore.publicUrl(row.thumb_path),
    totalCents: office.totalCents,
    balanceCents: office.balanceCents,
    payBy: row.status === 'awaiting_payment' ? row.pay_by || null : null,
    holdUntil: office.holdUntil || null,
    cancelReason: officeView.cancelReasonOf(row),
    orderPath: `/pay/${row.public_token}`,
    token: row.public_token,
  };
}

/** Can the shop take an order now: open, and cards or paying at the office (as the storefront says). */
async function canTakeOrders(school, settings, client) {
  if (!settings.is_open) return false;
  if (settings.allow_offline) return true;
  return (await charges.availability(school, client)).online;
}

/**
 * ParentShop for a signed-in parent ({ userId, school } from their token).
 * @returns {Promise<object>}
 */
async function forParent({ userId, school }) {
  const client = charges.clientOrNull();
  const livemode = client ? client.livemode : false;
  const [{ rows: [settingsRow] }, { rows: [schoolRow] }, { rows: orderRows }] = await Promise.all([
    db.query(shopQueries.selectSettings, [school]),
    db.query(shopQueries.selectSchoolName, [school]),
    db.query(q.selectParentOrders, [school, livemode, userId]),
  ]);
  const settings = settingsRow || DEFAULTS;
  const open = Boolean(settings.is_open);
  const schoolSlug = schoolRow?.slug || null;
  const shopPath = shopPathOf(schoolSlug);
  const orders = orderRows.map(toParentOrder);
  return {
    show: (open && Boolean(shopPath)) || orders.length > 0,
    open,
    canTakeOrders: await canTakeOrders(school, settings, client),
    name: displayNameOf(settings, schoolRow?.name),
    intro: settings.intro || null,
    closedMessage: settings.closed_message || null,
    schoolSlug,
    shopPath,
    orders,
  };
}

module.exports = { forParent, toParentOrder, forWhom };
