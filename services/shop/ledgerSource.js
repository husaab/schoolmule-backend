// services/shop/ledgerSource.js
//
// The shop as the ledger's third source (charges.source_type 'shop_order'):
// what the ledger does differently for an order's charge
// (services/payments/sources.js). The ledger never requires the shop; this
// file registers the shop with it, and is required by server.js (so the
// payments worker has it from the start) and by the shop's public routes.

const sources = require('../payments/sources');
const imageStore = require('./imageStore');
const lifecycle = require('./lifecycle');
const orderView = require('./orderView');

sources.register('shop_order', {
  tag: 'schoolmule_shop',
  // An unpaid card order is cancelled, not reminded about.
  finishReminder: false,
  // A cancelled order must not leave a second Stripe page open to pay on.
  closeOldPagesFirst: true,
  onPaid: lifecycle.onPaid,
  onExpired: lifecycle.onExpired,
  beforeCheckout: lifecycle.beforeCheckout,
  checkoutExpiresAt: lifecycle.checkoutExpiresAt,
  publicView: orderView.decorate,
  sweep: lifecycle.sweep,
  imageUrl: imageStore.publicUrl,
});

module.exports = { registered: true };
