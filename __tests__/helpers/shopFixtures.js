// Shared pieces of the School Shop's integration suites (shop*.routes.test.js):
// who calls, a second school, custom roles, tax rates and new products.
// Synthetic identities only (@example.com / @test.com).
const { authenticatedRequest } = require('../integration/setup/integrationApp');
const { getTestPool } = require('../integration/setup/setupTestDB');
const accessStore = require('../../services/access/accessStore');

const SCHOOL = 'ALHAADIACADEMY';
const OTHER_SCHOOL = 'PLAYGROUND';
// The default token of authenticatedRequest: a full admin of SCHOOL.
const ADMIN = { userId: '550e8400-e29b-41d4-a716-446655440000' };
const TEACHER = { userId: '550e8400-e29b-41d4-a716-446655440001', username: 'Teacher User', email: 'teacher@test.com', role: 'TEACHER' };
const OTHER_ADMIN = {
  userId: '550e8400-e29b-41d4-a716-446655440099', username: 'Other Admin', email: 'admin@playground.example', role: 'ADMIN', school: OTHER_SCHOOL,
};

const pool = () => getTestPool();

/** A request as `who` (the token's fields over the default admin's). */
const as = (who = {}) => (method, url) => authenticatedRequest(method, url, who);
const admin = as();

/** Awaits a request and checks its status, showing the answer when it differs. */
async function expectStatus(req, status) {
  const res = await req;
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
  return res;
}

/** The second school, with its own active year (the schools trigger makes one). */
const seedOtherSchool = () => pool().query(
  `INSERT INTO schools (school_code, name) VALUES ($1, 'Playground School') ON CONFLICT (school_code) DO NOTHING`, [OTHER_SCHOOL],
);

/** `who` (a TEACHER or ADMIN of SCHOOL) holds a custom role with exactly `permissions`. */
async function giveRole(who, permissions, baseRole = who.role || 'TEACHER') {
  await pool().query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, $2, $3, '!', 'Role', 'Holder', $4, $5, true, true) ON CONFLICT (user_id) DO NOTHING`,
    [who.userId, who.email || `${who.userId}@rbac.test`, who.username || 'Role Holder', who.school || SCHOOL, baseRole],
  );
  const { rows: [role] } = await pool().query(
    'INSERT INTO staff_roles (school, name, permissions) VALUES ($1, $2, $3) RETURNING role_id',
    [who.school || SCHOOL, `Shop test role ${permissions.join(' ')}`, permissions],
  );
  await pool().query('UPDATE users SET staff_role_id = $1 WHERE user_id = $2', [role.role_id, who.userId]);
  accessStore.invalidateAll();
}

/** A tax rate of `school` straight in the table; returns its id. */
async function addRate(school, name, rateMilli, { archived = false } = {}) {
  const { rows: [r] } = await pool().query(
    `INSERT INTO tax_rates (school, name, rate_milli, archived_at) VALUES ($1, $2, $3, ${archived ? 'now()' : 'NULL'}) RETURNING tax_rate_id`,
    [school, name, rateMilli],
  );
  return r.tax_rate_id;
}

/** The school's Stripe account in test mode, `status` as Stripe left it. */
const connectStripe = (school = SCHOOL, status = 'active') => pool().query(
  `INSERT INTO payment_accounts (school, livemode, stripe_account_id, status, card_payments_status) VALUES ($1, false, $2, $3, 'active')`,
  [school, `acct_${school}${status}`, status],
);

/** A new draft through the API; returns the ShopProduct. */
async function newProduct(name, who = {}) {
  const res = await expectStatus(as(who)('post', '/api/shop/products').send({ name }), 201);
  return res.body.data;
}

/** A product edited through the API; returns the ShopProduct. */
async function patchProduct(productId, body, who = {}) {
  return (await expectStatus(as(who)('patch', `/api/shop/products/${productId}`).send(body), 200)).body.data;
}

/** A product ready to go on sale (a price), then put on sale. */
async function productOnSale(name, priceCents = 2000) {
  const product = await newProduct(name);
  await patchProduct(product.productId, { priceCents });
  return (await expectStatus(admin('post', `/api/shop/products/${product.productId}/status`).send({ status: 'active' }), 200)).body.data;
}

/** Its sizes saved through the API; returns the ShopProduct. */
async function saveSizes(productId, body) {
  return (await expectStatus(admin('put', `/api/shop/products/${productId}/variants`).send(body), 200)).body.data;
}

/** 'YYYY-MM-DD' in Toronto, `offset` days from today. */
function torontoDay(offset = 0) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  const day = new Date(`${today}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
}

module.exports = {
  SCHOOL,
  OTHER_SCHOOL,
  ADMIN,
  TEACHER,
  OTHER_ADMIN,
  pool,
  as,
  admin,
  expectStatus,
  seedOtherSchool,
  giveRole,
  addRate,
  connectStripe,
  newProduct,
  patchProduct,
  productOnSale,
  saveSizes,
  torontoDay,
};
