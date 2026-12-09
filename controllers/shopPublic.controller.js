// controllers/shopPublic.controller.js
//
// The School Shop's public surface (routes/shopPublic.routes.js), no sign-in
// needed: the shop, a cart's quote, and placing an order. An optional bearer
// token says who is looking:
//   - a signed-in parent with a child at this school this year can order
//     "signed-in families" products and say which child each line is for;
//   - the school's own staff holding `shop` see a closed shop as a preview;
//   - (slice 8) anyone signed in with a staff account of this school (a
//     teacher or an admin, read from the account row, in either view) pays
//     staff prices. In the staff view they order as themselves (no student;
//     the order is theirs, staff_user_id); in the parent view (the token's
//     `role` is PARENT: the dual-role view switch, POST /api/auth/view) they
//     order as a parent with their children, and still pay staff prices.
// Anyone else (another school's staff or parents, a "view as" preview) is a guest.

require('../services/shop/ledgerSource');
const jwt = require('jsonwebtoken');
const db = require('../config/database');
const logger = require('../logger');
const publicQueries = require('../queries/registrationPublic.queries');
const orderQueries = require('../queries/shopOrders.queries');
const { ChargeError } = require('../services/payments/charges');
const { ensureAccess, can } = require('../services/access/access');
const accessStore = require('../services/access/accessStore');
const { ShopError } = require('../services/shop/common');
const storefront = require('../services/shop/storefront');
const pricing = require('../services/shop/pricing');
const orders = require('../services/shop/orders');
const { signedInParent, childrenOf } = require('./registrationPublic.controller');

const STAFF_VIEWS = new Set(['ADMIN', 'TEACHER']);
const GUEST = Object.freeze({
  signedIn: false, name: null, email: null, children: [], staff: false, canSwitchToParent: false,
});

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

/** The token on the request, verified (null for none, a bad one, or a "view as" preview). */
function tokenOf(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  try {
    const decoded = jwt.verify(header.slice(7), process.env.JWT_SECRET);
    return decoded && !decoded.impersonator && decoded.isVerified ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * The staff member on this browser, if they are signed in with a staff
 * account of this school (slice 8): a teacher or an admin, in whichever view
 * the token is in. Read from the account row, never the token's claims: an
 * archived account, an unverified teacher or another school's staff is
 * nobody. Answers { userId, name, email, children (theirs at the school this
 * year, as a parent), parentView } or null.
 */
async function staffOf(req, schoolCode) {
  const decoded = tokenOf(req);
  if (!decoded || decoded.school !== schoolCode || !decoded.userId) return null;
  const row = await accessStore.fetchAccessRow({ userId: decoded.userId });
  if (!row || row.is_archived || row.school !== schoolCode || !STAFF_VIEWS.has(row.base_role)) return null;
  if (row.base_role !== 'ADMIN' && !row.is_verified_school) return null;
  const [{ rows: [user] }, children] = await Promise.all([
    db.query(orderQueries.selectViewer, [decoded.userId]),
    childrenOf({ userId: decoded.userId }, schoolCode),
  ]);
  return {
    userId: decoded.userId, name: user?.name || null, email: user?.email || null, children, parentView: decoded.role === 'PARENT',
  };
}

/**
 * The parent on this browser, their children at the school, the staff
 * member (slice 8: staffOf), and the viewer the shop shows.
 */
async function viewerOf(req, schoolCode) {
  const parent = signedInParent(req);
  const [children, staff] = await Promise.all([parent ? childrenOf(parent, schoolCode) : [], staffOf(req, schoolCode)]);
  if (parent && children.length > 0) {
    const { rows: [user] } = await db.query(orderQueries.selectViewer, [parent.userId]);
    return {
      parent,
      children,
      staff,
      viewer: {
        signedIn: true, name: user?.name || null, email: user?.email || null, children, staff: Boolean(staff), canSwitchToParent: false,
      },
    };
  }
  if (staff) {
    return {
      parent,
      children,
      staff,
      viewer: {
        signedIn: false, name: staff.name, email: staff.email, children: [], staff: true, canSwitchToParent: staff.children.length > 0,
      },
    };
  }
  return {
    parent, children, staff: null, viewer: GUEST,
  };
}

/**
 * Who a cart's discounts count against (slice 8): the sibling percent's
 * family (the signed-in parent's children, in the family's order), and the
 * family "once per family" counts (a parent's own orders and their
 * children's lines; a staff member ordering as themselves, their own orders).
 */
function discountFamily({
  parent, children, staff, viewer,
}) {
  if (viewer.signedIn) {
    return { siblings: children.map((c) => c.studentId), codeFamily: { parentIds: [parent.userId], studentIds: children.map((c) => c.studentId) } };
  }
  if (staff) return { siblings: [], codeFamily: { parentIds: [staff.userId], studentIds: staff.children.map((c) => c.studentId) } };
  return { siblings: [], codeFamily: null };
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
 * POST /api/shop/public/:schoolSlug/quote { items: [{ variantId, quantity, studentId? }], code? }:
 * ShopQuote. Works in a staff preview of a closed shop. Each line's child is
 * worked out as the order will (a parent's one child, the child named), so
 * the lines and totals are the order's; a child that isn't the parent's is
 * the line's CHOOSE_CHILD here, where the order refuses it. A code that can't
 * be used says why (`code.message`) and the cart is priced without it.
 */
const quote = async (req, res) => {
  try {
    const school = await schoolOf(req.params.schoolSlug);
    const [who, settings] = await Promise.all([viewerOf(req, school.school_code), storefront.settingsOf(school.school_code)]);
    const { parent, children, viewer } = who;
    if (!settings.is_open && !(await isShopStaff(req, school.school_code))) {
      throw new ShopError(403, orders.MESSAGES.closed, 'SHOP_CLOSED');
    }
    const signedIn = Boolean(viewer.signedIn);
    const body = req.body || {};
    const items = pricing.mergeByChild(pricing.resolveChildren(pricing.cleanItems(body.items ?? [], { withStudents: true }), {
      parent: signedIn ? parent : null, children: signedIn ? children : [],
    }));
    const family = signedIn ? { parentId: parent.userId, children } : null;
    const { siblings, codeFamily } = discountFamily(who);
    const { quote: data } = await pricing.priceCart(db, {
      school: school.school_code, settings, viewer, items, family, code: body.code, codeFamily, siblings,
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
    const { parent, children, staff } = await viewerOf(req, school.school_code);
    const { status, data } = await orders.placeOrder({
      school, body: req.body || {}, parent, children, staff,
    });
    return res.status(status).json({ status: 'success', data });
  } catch (error) {
    return fail(res, error, 'order');
  }
};

module.exports = {
  getShop, quote, placeOrder, isShopStaff, viewerOf, staffOf, discountFamily,
};
