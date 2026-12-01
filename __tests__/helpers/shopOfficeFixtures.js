// Shared pieces of the School Shop's office suites (slice 3:
// shopOfficeOrders and shopOfficeLifecycle .routes.test.js): orders placed
// through the storefront, paid through the ledger, and read back the way
// the office reads them. Builds on shopFixtures and storefrontFixtures.
// Synthetic identities only (@example.com). Stripe is the suite's own fake.
const { pool, admin, expectStatus } = require('./shopFixtures');
const { quote, order, orderBody, payLink } = require('./storefrontFixtures');

const lastOrder = async () => (await pool().query('SELECT * FROM shop_orders ORDER BY created_at DESC LIMIT 1')).rows[0];
const orderRow = async (orderId) => (await pool().query('SELECT * FROM shop_orders WHERE order_id = $1', [orderId])).rows[0];
const chargeOf = async (orderId) => (await pool().query('SELECT * FROM charges WHERE shop_order_id = $1', [orderId])).rows[0];
const events = async (orderId) => (await pool().query(
  'SELECT kind, detail, user_id FROM shop_order_events WHERE order_id = $1 ORDER BY created_at, event_id', [orderId],
)).rows;
const stockOf = async (variantId) => (await pool().query('SELECT stock_qty FROM shop_variants WHERE variant_id = $1', [variantId])).rows[0].stock_qty;
const movements = async (variantId) => (await pool().query(
  'SELECT delta, resulting_qty, reason, order_id FROM shop_stock_movements WHERE variant_id = $1 ORDER BY created_at', [variantId],
)).rows;
const outbox = async () => (await pool().query(
  'SELECT kind, recipient_email, dedupe_key, subject_type, subject_id, status, payload FROM email_outbox ORDER BY created_at, kind, recipient_email',
)).rows;
const outboxKinds = async () => (await outbox()).map((e) => e.kind);
const job = async (kind, to) => (await pool().query(
  'SELECT * FROM email_outbox WHERE kind = $1 AND ($2::text IS NULL OR recipient_email = $2) ORDER BY created_at DESC LIMIT 1', [kind, to || null],
)).rows[0];

/** The quote's total, then the order with it; answers the order's response. */
async function place(items, over = {}, token = undefined) {
  const priced = await expectStatus(quote(items.map(({ variantId, quantity }) => ({ variantId, quantity })), token), 200);
  return order(orderBody({ items, expectedTotalCents: priced.body.data.totalCents, ...over }), token);
}

/** Places an order (201) and answers its row. */
async function placed(items, over = {}, token = undefined) {
  const res = await expectStatus(place(items, over, token), 201);
  return (await pool().query('SELECT * FROM shop_orders WHERE public_token = $1', [res.body.data.token])).rows[0];
}

/** The office's view of the order, through the API. */
const detail = async (orderId, who = admin) => (await expectStatus(who('get', `/api/shop/orders/${orderId}`), 200)).body.data;
const list = async (query = '', who = admin) => (await expectStatus(who('get', `/api/shop/orders${query}`), 200)).body.data;
const familyPage = async (token) => (await expectStatus(payLink(token), 200)).body.data;

/** A request to one of an order's routes as the admin. */
const orderReq = (method, orderId, path = '', who = admin) => who(method, `/api/shop/orders/${orderId}${path}`);

module.exports = {
  lastOrder,
  orderRow,
  chargeOf,
  events,
  stockOf,
  movements,
  outbox,
  outboxKinds,
  job,
  place,
  placed,
  detail,
  list,
  familyPage,
  orderReq,
};
