// controllers/shopPublic.controller.js
//
// The School Shop's public surface (routes/shopPublic.routes.js), no sign-in
// needed: the shop, a cart's quote, and placing an order. An optional bearer
// token says who is looking:
//   - a signed-in parent with a child at this school this year can order
//     "signed-in families" products and say which child each line is for;
//   - the school's own staff holding `shop` see a closed shop as a preview.
// Anyone else (other staff, another school's parents) is a guest.

require('../services/shop/ledgerSource');
const jwt = require('jsonwebtoken');
const db = require('../config/database');
const logger = require('../logger');
const publicQueries = require('../queries/registrationPublic.queries');
const orderQueries = require('../queries/shopOrders.queries');
const { ChargeError } = require('../services/payments/charges');
const { ensureAccess, can } = require('../services/access/access');
const { ShopError } = require('../services/shop/common');
const storefront = require('../services/shop/storefront');
const pricing = require('../services/shop/pricing');
const orders = require('../services/shop/orders');
const { signedInParent, childrenOf } = require('./registrationPublic.controller');

const STAFF_VIEWS = new Set(['ADMIN', 'TEACHER']);
const GUEST = Object.freeze({ signedIn: false, name: null, email: null, children: [] });

function fail(res, error, action) {
  if (error instanceof ShopError || error instanceof ChargeError) {
    return res.status(error.status).json({
      status: 'failed',
      ...(error.code ? { code: error.code } : {}),
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    });
  }
  logger.error({ err: error, action }, `Shop: public ${action} failed`);
  return res.status(500).json({ status: 'failed', message: 'Something went wrong with the shop. Please try again.' });
}

async function schoolOf(slug) {
  const { rows: [school] } = await db.query(publicQueries.selectSchoolBySlug, [String(slug || '')]);
  if (!school) throw new ShopError(404, 'School not found');
  return school;
}

/** The parent on this browser, their children at the school, and the viewer the shop shows. */
async function viewerOf(req, schoolCode) {
  const parent = signedInParent(req);
  if (!parent) return { parent: null, children: [], viewer: GUEST };
  const children = await childrenOf(parent, schoolCode);
  if (children.length === 0) return { parent, children, viewer: GUEST };
  const { rows: [user] } = await db.query(orderQueries.selectViewer, [parent.userId]);
  return {
    parent,
    children,
    viewer: { signedIn: true, name: user?.name || null, email: user?.email || null, children },
  };
}

/**
 * Is the caller this school's own staff, holding `shop`? Resolved as
 * requirePermission does (the account row, never the token's claims). A
 * preview ("view as") token, an unverified account or another school's
 * staff is nobody.
 */
async function isShopStaff(req, schoolCode) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return false;
  let decoded;
  try {
    decoded = jwt.verify(header.slice(7), process.env.JWT_SECRET);
  } catch {
    return false;
  }
  if (!decoded || decoded.impersonator || !decoded.isVerified || !decoded.isVerifiedSchool) return false;
  if (decoded.school !== schoolCode || !STAFF_VIEWS.has(decoded.role)) return false;
  const probe = { user: decoded };
  try {
    await ensureAccess(probe);
  } catch {
    return false;
  }
  return can(probe, 'shop');
}

/** GET /api/shop/public/:schoolSlug: PublicShop. */
const getShop = async (req, res) => {
  try {
    const school = await schoolOf(req.params.schoolSlug);
    const [{ viewer }, staff] = await Promise.all([viewerOf(req, school.school_code), isShopStaff(req, school.school_code)]);
    const data = await storefront.publicShop({ school, viewer, staff });
    return res.status(200).json({ status: 'success', data });
  } catch (error) {
    return fail(res, error, 'shop');
  }
};

/**
 * POST /api/shop/public/:schoolSlug/quote { items: [{ variantId, quantity, studentId? }] }:
 * ShopQuote. Works in a staff preview of a closed shop. Each line's child is
 * worked out as the order will (a parent's one child, the child named), so
 * the lines and totals are the order's; a child that isn't the parent's is
 * the line's CHOOSE_CHILD here, where the order refuses it.
 */
const quote = async (req, res) => {
  try {
    const school = await schoolOf(req.params.schoolSlug);
    const [{ parent, children, viewer }, settings] = await Promise.all([viewerOf(req, school.school_code), storefront.settingsOf(school.school_code)]);
    if (!settings.is_open && !(await isShopStaff(req, school.school_code))) {
      throw new ShopError(403, orders.MESSAGES.closed, 'SHOP_CLOSED');
    }
    const signedIn = Boolean(viewer.signedIn);
    const items = pricing.mergeByChild(pricing.resolveChildren(pricing.cleanItems((req.body || {}).items ?? [], { withStudents: true }), {
      parent: signedIn ? parent : null, children: signedIn ? children : [],
    }));
    const family = signedIn ? { parentId: parent.userId, children } : null;
    const { quote: data } = await pricing.priceCart(db, {
      school: school.school_code, settings, viewer, items, family,
    });
    return res.status(200).json({ status: 'success', data });
  } catch (error) {
    return fail(res, error, 'quote');
  }
};

/** POST /api/shop/public/:schoolSlug/orders: 201 PlacedOrder (200 when the clientKey was used already). */
const placeOrder = async (req, res) => {
  try {
    const school = await schoolOf(req.params.schoolSlug);
    const { parent, children } = await viewerOf(req, school.school_code);
    const { status, data } = await orders.placeOrder({ school, body: req.body || {}, parent, children });
    return res.status(status).json({ status: 'success', data });
  } catch (error) {
    return fail(res, error, 'order');
  }
};

module.exports = { getShop, quote, placeOrder, isShopStaff, viewerOf };
