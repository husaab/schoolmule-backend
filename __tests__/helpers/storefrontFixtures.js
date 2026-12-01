// Shared pieces of the School Shop's storefront suites (shopStorefront and
// shopOrders .routes.test.js): the public routes as a family calls them
// (each from its own network, so the per-network limits never trip), a
// signed-in parent with children, the school's own staff, and products with
// sizes. Builds on shopFixtures. Synthetic identities only (@example.com).
const crypto = require('crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { getApp } = require('../integration/setup/integrationApp');
const {
  SCHOOL, pool, admin, expectStatus, productOnSale, saveSizes, patchProduct,
} = require('./shopFixtures');

const SLUG = 'maple';
const ACCT = 'acct_1MapleShop';
const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440000';
const PARENT_ID = '660e8400-e29b-41d4-a716-446655440301';
const PARENT_EMAIL = 'sara.khan@example.com';

let n = 0;
/** A request from a network of its own (198.18.0.0/15 is for testing). */
function publicReq(method, url, token) {
  n += 1;
  const r = request(getApp())[method](url).set('X-Forwarded-For', `198.18.${Math.floor(n / 250) % 250}.${(n % 250) + 1}`);
  return token ? r.set('Authorization', `Bearer ${token}`) : r;
}

const shopGet = (token, slug = SLUG) => publicReq('get', `/api/shop/public/${slug}`, token);
const quote = (items, token) => publicReq('post', `/api/shop/public/${SLUG}/quote`, token).send({ items });
const order = (body, token) => publicReq('post', `/api/shop/public/${SLUG}/orders`, token).send(body);
const payLink = (token, query = '') => publicReq('get', `/api/registration/public/payments/${token}${query}`);
const payStart = (token, body = {}) => publicReq('post', `/api/registration/public/payments/${token}/checkout`).send(body);

/** A session token signed like the app's. */
function sign(payload) {
  getApp();
  return jwt.sign({ isVerified: true, isVerifiedSchool: true, ...payload }, process.env.JWT_SECRET, { expiresIn: '1h' });
}
const parentToken = (over = {}) => sign({ userId: PARENT_ID, email: PARENT_EMAIL, school: SCHOOL, role: 'PARENT', ...over });
const staffToken = (over = {}) => sign({ userId: ADMIN_ID, email: 'admin@test.com', school: SCHOOL, role: 'ADMIN', ...over });

/** The school's link name, an office address, and the full admin's account (staff tokens resolve it). */
async function seedSchool() {
  await pool().query(`UPDATE schools SET slug = $2, email = 'office@maple.example' WHERE school_code = $1`, [SCHOOL, SLUG]);
  await pool().query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, 'admin@test.com', 'Test Admin', '!', 'Office', 'Admin', $2, 'ADMIN', true, true) ON CONFLICT (user_id) DO NOTHING`,
    [ADMIN_ID, SCHOOL],
  );
}

/** The school's Stripe account (test mode), as Stripe left it. */
const connectCards = (status = 'active') => pool().query(
  `INSERT INTO payment_accounts (school, livemode, stripe_account_id, status, card_payments_status) VALUES ($1, false, $2, $3, 'active')`,
  [SCHOOL, ACCT, status],
);

/** Saves shop settings as the admin and opens the shop. */
async function openShop(settings = {}) {
  return (await expectStatus(admin('put', '/api/shop/settings').send({ ...settings, isOpen: true }), 200)).body.data;
}

const yearId = async () => (await pool().query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL])).rows[0].school_year_id;

/** A student of the school's year; returns its id. */
async function addStudent(name, grade = '5', school = SCHOOL) {
  const year = school === SCHOOL ? await yearId() : null;
  return (await pool().query(
    'INSERT INTO students (name, school, grade, school_year_id) VALUES ($1, $2, $3, $4) RETURNING student_id',
    [name, school, grade, year],
  )).rows[0].student_id;
}

/** The parent (Sara Khan) and her children at the school; returns { childId: name → id }. */
async function seedFamily(children = ['Aisha Khan']) {
  await pool().query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, $2, 'Sara Khan', '!', 'Sara', 'Khan', $3, 'PARENT', true, true) ON CONFLICT (user_id) DO NOTHING`,
    [PARENT_ID, PARENT_EMAIL, SCHOOL],
  );
  const ids = {};
  for (const name of children) {
    ids[name] = await addStudent(name);
    await pool().query(
      `INSERT INTO parent_students (student_id, parent_id, parent_email, relation, school) VALUES ($1, $2, $3, 'Mother', $4)`,
      [ids[name], PARENT_ID, PARENT_EMAIL, SCHOOL],
    );
  }
  return ids;
}

/**
 * A product on sale with sizes ({ label, priceCents?, stockQty?, hidden? });
 * `extra` is a product edit. Returns { product, size: label → variantId }.
 */
async function productWithSizes(name, sizes, { priceCents = 2800, ...extra } = {}) {
  const product = await productOnSale(name, priceCents);
  let saved = await saveSizes(product.productId, { hasSizes: true, variants: sizes });
  if (Object.keys(extra).length) saved = await patchProduct(product.productId, extra);
  return { product: saved, size: Object.fromEntries(saved.variants.map((v) => [v.label, v.variantId])) };
}

/** A product on sale without sizes ("One size"); returns { product, variantId }. */
async function simpleProduct(name, { priceCents = 1500, stockQty, ...extra } = {}) {
  const product = await productOnSale(name, priceCents);
  let saved = product;
  if (stockQty !== undefined) saved = await saveSizes(product.productId, { hasSizes: false, variants: [{ stockQty }] });
  if (Object.keys(extra).length) saved = await patchProduct(product.productId, extra);
  return { product: saved, variantId: saved.variants[0].variantId };
}

/** A cover photo straight in the table (no file needed to read its URL). */
async function addPhoto(productId, alt = 'Front') {
  const imageId = crypto.randomUUID();
  await pool().query(
    `INSERT INTO shop_product_images (image_id, product_id, path, thumb_path, alt, sort_order) VALUES ($1, $2, $3, $4, $5, 0)`,
    [imageId, productId, `${SCHOOL}/${productId}/${imageId}.webp`, `${SCHOOL}/${productId}/${imageId}-thumb.webp`, alt],
  );
  return { imageId, thumbPath: `${SCHOOL}/${productId}/${imageId}-thumb.webp` };
}

/** A guest's order by default: pickup, at the office. */
const orderBody = (over = {}) => ({
  clientKey: crypto.randomUUID(),
  buyer: { name: 'Sara Khan', email: 'Sara.Khan@Example.com', phone: '416-555-0100' },
  student: { name: 'Aisha Khan', grade: '5' },
  fulfilment: 'pickup',
  method: 'office',
  note: 'Please wrap it.',
  ...over,
});

module.exports = {
  SLUG,
  ACCT,
  ADMIN_ID,
  PARENT_ID,
  PARENT_EMAIL,
  publicReq,
  shopGet,
  quote,
  order,
  payLink,
  payStart,
  sign,
  parentToken,
  staffToken,
  seedSchool,
  connectCards,
  openShop,
  addStudent,
  seedFamily,
  productWithSizes,
  simpleProduct,
  addPhoto,
  orderBody,
};
