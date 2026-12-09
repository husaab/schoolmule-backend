// School Shop slice 5 against the real schema: the public shop without
// limits per network, the shop's banner (stored, replaced with the old files
// removed, removed, refused, and on the public shop), and the low-stock
// email (on the crossing, once per crossing, again after a restock, never
// when turned off or for an office adjustment, a card order's when it is
// paid, the school's mark for the office's "low" call-outs). Most of the
// banner part uses the local-disk driver (a temp folder); its storage
// failure uses the mocked Supabase bucket. Stripe and Resend are fakes.
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-banner-'));
const DIR = path.join(BASE, 'root');
fs.mkdirSync(DIR);
process.env.SHOP_IMAGES_LOCAL_DIR = DIR;

const mockClient = {
  mode: 'test',
  livemode: false,
  createCheckoutSession: jest.fn(),
  retrieveCheckoutSession: jest.fn(),
  expireCheckoutSession: jest.fn(),
  listPaymentMethodDomains: jest.fn(),
  createPaymentMethodDomain: jest.fn(),
  retrievePaymentIntent: jest.fn(),
  request: jest.fn(),
};
jest.mock('../../../services/payments/stripeClient', () => {
  const actual = jest.requireActual('../../../services/payments/stripeClient');
  return { ...actual, clientFromEnv: jest.fn(() => mockClient) };
});
jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'email-1' }, error: null }) } })),
}));

const sharp = require('sharp');
const supabase = require('../../../config/supabaseClient');
const logger = require('../../../logger');
const {
  SCHOOL, TEACHER, OTHER_ADMIN, pool, as, admin, expectStatus, seedOtherSchool,
} = require('../../helpers/shopFixtures');
const {
  shopGet, quote, order, orderBody, payLink, seedSchool, connectCards, openShop, productWithSizes, simpleProduct,
} = require('../../helpers/storefrontFixtures');
const {
  chargeOf, stockOf, outbox, job, place, placed, orderReq,
} = require('../../helpers/shopOfficeFixtures');
const shopEmails = require('../../../services/shop/orderEmails');

const session = (over = {}) => ({
  id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1', status: 'open', payment_status: 'unpaid', expires_at: Math.floor(Date.now() / 1000) + 3600, ...over,
});
const paidSession = (chargeId, amount, id) => session({
  id,
  status: 'complete',
  payment_status: 'paid',
  amount_total: amount,
  client_reference_id: chargeId,
  metadata: { charge_id: chargeId },
  payment_intent: {
    id: `pi_${id}`,
    latest_charge: { id: `ch_${id}`, payment_method_details: { card: { brand: 'visa', last4: '4242', wallet: null } }, balance_transaction: { fee: 120 } },
  },
});

let sessions = 0;
let WIDE;
let SQUARE;

beforeAll(async () => {
  WIDE = await sharp({ create: { width: 3600, height: 1200, channels: 3, background: '#1f8fb0' } }).jpeg().toBuffer();
  SQUARE = await sharp({ create: { width: 600, height: 600, channels: 3, background: '#f5a623' } }).png().toBuffer();
});

afterAll(() => {
  fs.rmSync(BASE, { recursive: true, force: true });
});

beforeEach(async () => {
  sessions = 0;
  Object.values(mockClient).forEach((fn) => typeof fn === 'function' && fn.mockReset && fn.mockReset());
  mockClient.createCheckoutSession.mockImplementation(async (account, params) => {
    sessions += 1;
    const id = `cs_test_${sessions}`;
    return session({ id, expires_at: params.expires_at, ui_mode: params.ui_mode, url: `https://checkout.stripe.com/c/pay/${id}` });
  });
  mockClient.expireCheckoutSession.mockResolvedValue({ status: 'expired' });
  mockClient.listPaymentMethodDomains.mockResolvedValue({ data: [] });
  mockClient.createPaymentMethodDomain.mockResolvedValue({});
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR);
  supabase._reset();
  await seedSchool();
});

const lowEmails = async () => (await outbox()).filter((e) => e.kind === 'shop_low_stock');

// ─── A. No limit per network ─────────────────────────────────────────

describe('the public shop has no limit per network', () => {
  const NET = '198.19.7.7';
  const fromOneNetwork = (req) => req.set('X-Forwarded-For', NET);

  it('reads, quotes and orders from one network well past the old limits (120, 60 a minute, 20 an hour)', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1000 });
    await openShop();
    const request = require('supertest');
    const { getApp } = require('../setup/integrationApp');
    const app = getApp();
    const reads = await Promise.all(Array.from({ length: 125 }, () => fromOneNetwork(request(app).get('/api/shop/public/maple'))));
    expect(reads.filter((r) => r.status !== 200)).toEqual([]);
    const quotes = await Promise.all(Array.from({ length: 65 }, () => fromOneNetwork(request(app).post('/api/shop/public/maple/quote').send({ items: [{ variantId, quantity: 1 }] }))));
    expect(quotes.filter((r) => r.status !== 200)).toEqual([]);
    const placedHere = [];
    for (let i = 0; i < 22; i += 1) {
      placedHere.push(await fromOneNetwork(request(app).post('/api/shop/public/maple/orders').send(orderBody({ items: [{ variantId, quantity: 1 }], expectedTotalCents: 1000 }))));
    }
    expect(placedHere.map((r) => r.status)).toEqual(Array(22).fill(201));
    expect((await pool().query('SELECT count(*)::int AS n FROM shop_orders')).rows[0].n).toBe(22);
  });

  it('the hidden bot field still answers as if it worked, and saves nothing', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1000 });
    await openShop();
    const res = await order(orderBody({ items: [{ variantId, quantity: 1 }], expectedTotalCents: 1000, website: 'http://spam.example' }));
    expect(res.status).toBe(200);
    expect((await pool().query('SELECT count(*)::int AS n FROM shop_orders')).rows[0].n).toBe(0);
  });
});

// ─── B. The banner ───────────────────────────────────────────────────

describe('the shop’s banner', () => {
  const upload = (buffer, { filename = 'banner.jpg', contentType = 'image/jpeg' } = {}) => {
    const req = admin('post', '/api/shop/settings/banner');
    return buffer ? req.attach('image', buffer, { filename, contentType }) : req;
  };
  const storedFiles = () => (fs.existsSync(DIR) ? fs.readdirSync(DIR, { recursive: true }).filter((f) => f.endsWith('.webp')).sort() : []);
  const fileOf = (url) => path.join(DIR, decodeURIComponent(new URL(url).pathname.replace('/api/shop/local-images/', '')));

  it('is stored as a WebP at most 2000 px wide and an 800 px copy, under <school>/banner/, and answers the settings', async () => {
    const s = (await expectStatus(upload(WIDE), 200)).body.data;
    expect(s.bannerUrl).toMatch(new RegExp(`^http://localhost:4000/api/shop/local-images/${SCHOOL}/banner/[0-9a-f-]{36}\\.webp$`));
    expect(s.bannerSmallUrl).toBe(s.bannerUrl.replace(/\.webp$/, '-small.webp'));
    expect(s).toMatchObject({ isOpen: false, lowStockAlerts: true, lowStockAt: 3 });
    const large = await sharp(fs.readFileSync(fileOf(s.bannerUrl))).metadata();
    const small = await sharp(fs.readFileSync(fileOf(s.bannerSmallUrl))).metadata();
    expect([large.format, large.width, large.height]).toEqual(['webp', 2000, 667]);
    expect([small.format, small.width, small.height]).toEqual(['webp', 800, 267]);
    expect(storedFiles()).toHaveLength(2);
    // The GET answers it too, and the public shop carries it.
    expect((await expectStatus(admin('get', '/api/shop/settings'), 200)).body.data.bannerUrl).toBe(s.bannerUrl);
    const shop = (await expectStatus(shopGet(), 200)).body.data;
    expect([shop.bannerUrl, shop.bannerSmallUrl]).toEqual([s.bannerUrl, s.bannerSmallUrl]);
    // The local route serves it without a token.
    const request = require('supertest');
    const { getApp } = require('../setup/integrationApp');
    const served = await request(getApp()).get(new URL(s.bannerUrl).pathname);
    expect([served.status, served.headers['content-type']]).toEqual([200, 'image/webp']);
  });

  it('never enlarges a small picture', async () => {
    const s = (await expectStatus(upload(SQUARE, { filename: 'b.png', contentType: 'image/png' }), 200)).body.data;
    expect((await sharp(fs.readFileSync(fileOf(s.bannerUrl))).metadata()).width).toBe(600);
  });

  it('a new upload replaces the old one and removes its files; removing clears it and its files', async () => {
    const first = (await expectStatus(upload(WIDE), 200)).body.data;
    const second = (await expectStatus(upload(SQUARE, { filename: 'b.png', contentType: 'image/png' }), 200)).body.data;
    expect(second.bannerUrl).not.toBe(first.bannerUrl);
    expect(fs.existsSync(fileOf(first.bannerUrl))).toBe(false);
    expect(fs.existsSync(fileOf(first.bannerSmallUrl))).toBe(false);
    expect(storedFiles()).toHaveLength(2);

    const gone = (await expectStatus(admin('delete', '/api/shop/settings/banner'), 200)).body.data;
    expect([gone.bannerUrl, gone.bannerSmallUrl]).toEqual([null, null]);
    expect(storedFiles()).toEqual([]);
    expect((await expectStatus(shopGet(), 200)).body.data).toMatchObject({ bannerUrl: null, bannerSmallUrl: null });
    // Removing again is fine.
    expect((await expectStatus(admin('delete', '/api/shop/settings/banner'), 200)).body.data.bannerUrl).toBeNull();
  });

  it('refuses what isn’t a picture, one over 8 MB, and no file, keeping the banner it had', async () => {
    const kept = (await expectStatus(upload(WIDE), 200)).body.data;
    const text = await upload(Buffer.from('not a picture'), { filename: 'a.txt', contentType: 'text/plain' });
    expect([text.status, text.body.code, text.body.message]).toEqual([400, 'NOT_A_PHOTO', 'Use a JPEG, PNG or WebP photo.']);
    const big = await upload(Buffer.alloc(9 * 1024 * 1024, 1));
    expect([big.status, big.body.code]).toEqual([413, 'PHOTO_TOO_BIG']);
    const none = await upload(null);
    expect([none.status, none.body.code, none.body.message]).toEqual([400, 'NO_PHOTO', 'Choose a picture for the banner.']);
    expect((await expectStatus(admin('get', '/api/shop/settings'), 200)).body.data.bannerUrl).toBe(kept.bannerUrl);
    expect(storedFiles()).toHaveLength(2);
  });

  it('needs the shop permission', async () => {
    const res = await as(TEACHER)('post', '/api/shop/settings/banner').attach('image', WIDE, { filename: 'b.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(403);
    expect((await as(TEACHER)('delete', '/api/shop/settings/banner')).status).toBe(403);
    expect(storedFiles()).toEqual([]);
  });

  describe('in the Supabase bucket', () => {
    beforeEach(() => { delete process.env.SHOP_IMAGES_LOCAL_DIR; });
    afterEach(() => { process.env.SHOP_IMAGES_LOCAL_DIR = DIR; });

    it('goes to shop-products at <school>/banner/…; a storage failure answers 502 and keeps nothing', async () => {
      const s = (await expectStatus(upload(WIDE), 200)).body.data;
      expect(s.bannerUrl).toMatch(new RegExp(`^https://mock\\.supabase\\.co/storage/v1/object/public/shop-products/${SCHOOL}/banner/[0-9a-f-]{36}\\.webp$`));
      expect(supabase._mockStorage.upload.mock.calls.map(([p, , o]) => [p.replace(/[0-9a-f-]{36}/, 'ID'), o.contentType]))
        .toEqual([[`${SCHOOL}/banner/ID.webp`, 'image/webp'], [`${SCHOOL}/banner/ID-small.webp`, 'image/webp']]);

      const errorSpy = jest.spyOn(logger, 'error');
      supabase._mockStorage.upload.mockResolvedValueOnce({ data: null, error: { message: 'Bucket not found' } });
      const res = await upload(WIDE);
      expect([res.status, res.body.message]).toEqual([502, "The picture couldn't be saved. Please try again."]);
      expect((await expectStatus(admin('get', '/api/shop/settings'), 200)).body.data.bannerUrl).toBe(s.bannerUrl);
      errorSpy.mockRestore();
    });
  });
});

// ─── C. The low-stock email ──────────────────────────────────────────

describe('the low-stock email', () => {
  it('goes when an order takes a size from above the mark to it or below, once, listing only the sizes that crossed', async () => {
    const polo = await productWithSizes('Polo shirt, navy', [{ label: 'Youth M', stockQty: 4 }, { label: 'Youth L', stockQty: 10 }, { label: 'Adult' }]);
    await openShop({ notifyExtraEmails: ['orders@maple.example'] });
    const first = await placed([{ variantId: polo.size['Youth M'], quantity: 2 }, { variantId: polo.size['Youth L'], quantity: 1 }, { variantId: polo.size.Adult, quantity: 1 }]);
    let low = await lowEmails();
    expect(low.map((e) => [e.recipient_email, e.dedupe_key, e.subject_type, e.subject_id])).toEqual([
      ['admin@test.com', `shop:low:${first.order_id}`, 'shop_stock', first.order_id],
      ['orders@maple.example', `shop:low:${first.order_id}`, 'shop_stock', first.order_id],
    ]);
    expect(low[0].payload.sizes).toEqual([{ variantId: polo.size['Youth M'], productId: polo.product.productId, name: 'Polo shirt, navy', sizeLabel: 'Youth M', left: 2 }]);

    const { message } = await shopEmails.lowStockHandler.build(await job('shop_low_stock', 'admin@test.com'));
    expect(message.subject).toBe('Running low: Polo shirt, navy · Youth M (2 left)');
    expect(message.to).toEqual(['admin@test.com']);
    expect(message.html).toContain(`http://localhost:3000/admin-panel/shop/products/${polo.product.productId}`);
    expect(message.html).toContain('Polo shirt, navy · Youth M</a> · 2 left');
    expect(message.html).toContain('Open stock');
    expect(message.html).toContain('http://localhost:3000/admin-panel/shop/stock');

    // The next order starts at the mark or below: no second email for the same crossing.
    await placed([{ variantId: polo.size['Youth M'], quantity: 1 }]);
    low = await lowEmails();
    expect(low).toHaveLength(2);
  });

  it('says "Sold out" at zero, and "3 sizes are running low" for more than one', async () => {
    const hoodie = await productWithSizes('Hoodie', [{ label: 'S', stockQty: 4 }, { label: 'M', stockQty: 5 }, { label: 'L', stockQty: 6 }, { label: 'XL', stockQty: 2 }]);
    await openShop();
    // XL was already at the mark (2): taking one isn't a crossing, so it isn't listed.
    await placed([
      { variantId: hoodie.size.S, quantity: 4 }, { variantId: hoodie.size.M, quantity: 2 }, { variantId: hoodie.size.L, quantity: 6 },
      { variantId: hoodie.size.XL, quantity: 1 },
    ]);
    const { message } = await shopEmails.lowStockHandler.build(await job('shop_low_stock', 'admin@test.com'));
    expect(message.subject).toBe('3 sizes are running low');
    expect(message.html).toContain('Hoodie · S</a> · Sold out');
    expect(message.html).toContain('Hoodie · M</a> · 3 left');
    expect(message.html).toContain('Hoodie · L</a> · Sold out');
    expect(message.html).not.toContain('Hoodie · XL');

    const one = await simpleProduct('Water bottle', { priceCents: 1000, stockQty: 4 });
    await placed([{ variantId: one.variantId, quantity: 4 }]);
    const bottle = (await pool().query("SELECT * FROM email_outbox WHERE kind = 'shop_low_stock' AND payload::text LIKE '%Water bottle%' LIMIT 1")).rows[0];
    expect((await shopEmails.lowStockHandler.build(bottle)).message.subject).toBe('Running low: Water bottle (sold out)');
  });

  it('goes again after the stock was back above the mark (a restock, or an order cancelled with its stock back)', async () => {
    const cap = await simpleProduct('Cap', { priceCents: 1200, stockQty: 4 });
    await openShop();
    await placed([{ variantId: cap.variantId, quantity: 1 }]);
    expect(await lowEmails()).toHaveLength(1);
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: cap.variantId, mode: 'add', quantity: 5, reason: 'delivery' }), 200);
    expect(await lowEmails()).toHaveLength(1); // an adjustment never sends it
    await placed([{ variantId: cap.variantId, quantity: 5 }]);
    expect(await lowEmails()).toHaveLength(2);

    // Cancelled with its stock back (3 → 8), then an order takes it to the mark again.
    const last = (await pool().query('SELECT order_id FROM shop_orders ORDER BY order_number DESC LIMIT 1')).rows[0];
    await expectStatus(orderReq('post', last.order_id, '/cancel').send({ restock: true, notify: false }), 200);
    expect(await stockOf(cap.variantId)).toBe(8);
    await placed([{ variantId: cap.variantId, quantity: 6 }]);
    expect(await lowEmails()).toHaveLength(3);
  });

  it('an office adjustment that takes a size low sends nothing', async () => {
    const cap = await simpleProduct('Cap', { priceCents: 1200, stockQty: 10 });
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: cap.variantId, mode: 'set', quantity: 1, reason: 'count' }), 200);
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: cap.variantId, mode: 'add', quantity: -1, reason: 'correction' }), 200);
    expect(await lowEmails()).toEqual([]);
  });

  it('never goes when the school turned it off; the setting and its mark are saved and checked', async () => {
    const cap = await simpleProduct('Cap', { priceCents: 1200, stockQty: 10 });
    const s = await openShop({ lowStockAlerts: false, lowStockAt: 5 });
    expect([s.lowStockAlerts, s.lowStockAt]).toEqual([false, 5]);
    await placed([{ variantId: cap.variantId, quantity: 6 }]);
    expect(await stockOf(cap.variantId)).toBe(4);
    expect(await lowEmails()).toEqual([]);
    for (const bad of [0, 51, 2.5, '3', null]) {
      const res = await admin('put', '/api/shop/settings').send({ lowStockAt: bad });
      expect([res.status, res.body.message]).toEqual([400, 'Choose a number from 1 to 50.']);
    }
    const res = await admin('put', '/api/shop/settings').send({ lowStockAlerts: 'yes' });
    expect(res.status).toBe(400);
    // Queued while on, then turned off before it is sent: it is skipped.
    await expectStatus(admin('put', '/api/shop/settings').send({ lowStockAlerts: true, lowStockAt: 3 }), 200);
    const hat = await simpleProduct('Hat', { priceCents: 1200, stockQty: 4 });
    await placed([{ variantId: hat.variantId, quantity: 1 }]);
    await expectStatus(admin('put', '/api/shop/settings').send({ lowStockAlerts: false }), 200);
    expect(await shopEmails.lowStockHandler.build(await job('shop_low_stock', 'admin@test.com'))).toEqual({ skip: 'Low-stock emails are off' });
  });

  it('follows the school’s mark; a size restocked before the email goes is left out', async () => {
    const cap = await simpleProduct('Cap', { priceCents: 1200, stockQty: 12 });
    await openShop({ lowStockAt: 10 });
    await placed([{ variantId: cap.variantId, quantity: 2 }]);
    expect((await lowEmails())[0].payload.sizes[0].left).toBe(10);
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: cap.variantId, mode: 'add', quantity: 20, reason: 'delivery' }), 200);
    expect(await shopEmails.lowStockHandler.build(await job('shop_low_stock', 'admin@test.com'))).toEqual({ skip: 'Nothing is low any more' });
  });

  it('for a card order, goes when it is paid (the office hears nothing of a card order before), once', async () => {
    await connectCards();
    const cap = await simpleProduct('Cap', { priceCents: 1200, stockQty: 4 });
    await openShop();
    const o = await placed([{ variantId: cap.variantId, quantity: 2 }], { method: 'card' });
    expect(await outbox()).toEqual([]);
    const c = await chargeOf(o.order_id);
    mockClient.retrieveCheckoutSession.mockResolvedValue(paidSession(c.charge_id, c.amount_cents, c.checkout_session_id));
    await expectStatus(payLink(o.public_token, `?session_id=${c.checkout_session_id}`), 200);
    await expectStatus(payLink(o.public_token, `?session_id=${c.checkout_session_id}`), 200);
    const low = await lowEmails();
    expect(low.map((e) => [e.recipient_email, e.subject_id])).toEqual([['admin@test.com', o.order_id]]);
    expect(low[0].payload.sizes).toEqual([expect.objectContaining({ variantId: cap.variantId, left: 2 })]);
  });

  it('a card order never paid sends nothing', async () => {
    await connectCards();
    const cap = await simpleProduct('Cap', { priceCents: 1200, stockQty: 4 });
    await openShop();
    const o = await placed([{ variantId: cap.variantId, quantity: 2 }], { method: 'card' });
    await pool().query("UPDATE shop_orders SET pay_by = now() - interval '10 minutes' WHERE order_id = $1", [o.order_id]);
    mockClient.retrieveCheckoutSession.mockResolvedValue(session({ status: 'expired' }));
    await expectStatus(payLink(o.public_token), 200);
    expect((await pool().query('SELECT status FROM shop_orders WHERE order_id = $1', [o.order_id])).rows[0].status).toBe('cancelled');
    expect(await lowEmails()).toEqual([]);
  });
});

describe('the office’s "low" follows the school’s mark', () => {
  it('in the summary (with lowStockAt) and the sizes a line can be swapped to; families still see "Only 2 left" at 3', async () => {
    const polo = await productWithSizes('Polo', [{ label: 'S', stockQty: 5 }, { label: 'M', stockQty: 8 }, { label: 'L', stockQty: 2 }]);
    await openShop();
    let summary = (await expectStatus(admin('get', '/api/shop/summary'), 200)).body.data;
    expect([summary.lowStock, summary.lowStockAt]).toEqual([1, 3]);
    await expectStatus(admin('put', '/api/shop/settings').send({ lowStockAt: 6 }), 200);
    summary = (await expectStatus(admin('get', '/api/shop/summary'), 200)).body.data;
    expect([summary.lowStock, summary.lowStockAt]).toEqual([2, 6]);

    const o = await placed([{ variantId: polo.size.M, quantity: 1 }]);
    const line = (await pool().query('SELECT line_id FROM shop_order_lines WHERE order_id = $1', [o.order_id])).rows[0];
    const options = (await expectStatus(orderReq('get', o.order_id, `/swap-options/${line.line_id}`), 200)).body.data.options;
    expect(options.map((x) => [x.label, x.stock])).toEqual([['S', 'low'], ['L', 'low']]);

    const shop = (await expectStatus(shopGet(), 200)).body.data;
    const sizes = Object.fromEntries(shop.products[0].variants.map((v) => [v.label, [v.stock, v.left]]));
    expect(sizes).toEqual({ S: ['in', null], M: ['in', null], L: ['low', 2] });
    const q = (await expectStatus(quote([{ variantId: polo.size.S, quantity: 1 }]), 200)).body.data;
    expect(q.lines[0].problem).toBeNull();
  });

  it('is kept per school', async () => {
    await seedOtherSchool();
    await expectStatus(admin('put', '/api/shop/settings').send({ lowStockAt: 50 }), 200);
    expect((await expectStatus(admin('get', '/api/shop/summary'), 200)).body.data.lowStockAt).toBe(50);
    expect((await expectStatus(as(OTHER_ADMIN)('get', '/api/shop/summary'), 200)).body.data.lowStockAt).toBe(3);
  });
});

describe('placing an order still answers what it did', () => {
  it('an office order: the place it answers, with emails queued once', async () => {
    const cap = await simpleProduct('Cap', { priceCents: 1200, stockQty: 4 });
    await openShop();
    const res = await expectStatus(place([{ variantId: cap.variantId, quantity: 1 }]), 201);
    expect(res.body.data.method).toBe('office');
    expect((await outbox()).map((e) => e.kind).sort()).toEqual(['shop_low_stock', 'shop_order_new', 'shop_order_received']);
  });
});
