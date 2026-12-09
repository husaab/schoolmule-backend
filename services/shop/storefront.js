// services/shop/storefront.js
//
// The public shop (PublicShop, GET /api/shop/public/:schoolSlug): the
// shop's name and words, how families can get and pay for an order, and
// its products on sale with their visible sizes.
//
// Rules this module keeps:
//   - A closed shop shows no products, except to the school's own staff who
//     hold `shop` (a preview: open stays false, nothing can be ordered).
//   - Only products on sale, and only their sizes that aren't hidden and
//     have a price; a product with no such size doesn't appear.
//   - Stock is never shown as a number above 3 (pricing.stockView).
//   - A product the viewer can't order still shows, with why (`blocked`):
//     closed (its order-by date passed), sold_out (every size is out), or
//     sign_in (signed-in families only, or limited to certain grades or a
//     number per student or family: slice 6), in that order.
//   - Its options list only the values that have a combination shown
//     (slice 6), in the office's order.
//   - A bundle (slice 7) shows with its items, each with what can be chosen
//     (no hidden combination) and each combination's stock judged for one
//     bundle. It is sold out when an item has no combination with enough
//     stock for one, and it doesn't appear without a price or when an item
//     is archived or has nothing to choose (it couldn't be ordered).
//   - Discounts (slice 8): a staff viewer (signed in with a staff account of
//     this school, in either view; never a "view as" preview) sees each
//     variant's staff price (`staffPriceCents`, its own or its product's when
//     lower than its price) and the product's `staffPriceRange`; everyone
//     else gets neither field. A staff member ordering as themselves sees a
//     product that needs a child as `blocked: 'families'`. A signed-in parent
//     with more than one child at the school is told the sibling percent
//     (`siblingPercent`; null for everyone else).

const db = require('../../config/database');
const q = require('../../queries/shop.queries');
const charges = require('../payments/charges');
const imageStore = require('./imageStore');
const { DEFAULTS, displayNameOf, bannerOf } = require('./settings');
const { ONE_SIZE, limitsOf } = require('./catalog');
const { optionsOf, isLimited } = require('./options');
const { stockView, blockOf, MAX_LINE } = require('./pricing');
const bundles = require('./bundles');
const { staffUnit } = require('./discounts');
const { torontoDate } = require('./common');
const { PARENT_SHOP_PATH } = require('../../utils/appPaths');

const groupBy = (rows, key) => rows.reduce((map, row) => {
  if (!map.has(row[key])) map.set(row[key], []);
  map.get(row[key]).push(row);
  return map;
}, new Map());

/** The shop's settings row, or the defaults before the office first saves. */
async function settingsOf(school, conn = db) {
  const { rows: [row] } = await conn.query(q.selectSettings, [school]);
  return row || DEFAULTS;
}

/**
 * A bundle's one variant as families see it: its price, sold out when an
 * item can't make one, and the most bundles one order can take (its most per
 * order, what an order line can hold of each item, and the best choices'
 * stock).
 */
function bundleVariant(row, variant, items) {
  const soldOut = items.some((i) => bundles.bestFor(i) < 1);
  const most = Math.min(row.max_per_order, ...items.map((i) => Math.floor(MAX_LINE / i.quantity)), ...items.map(bundles.bestFor));
  return {
    variantId: variant.variant_id,
    label: ONE_SIZE,
    priceCents: variant.price_cents ?? row.price_cents,
    stock: soldOut ? 'out' : 'in',
    left: null,
    maxQuantity: soldOut ? 0 : most,
    optionValues: [],
  };
}

/** A variant's staff price (its own, else its product's, when lower than its price), or null. */
const staffPriceOf = (row, v) => staffUnit({
  staff_price_cents: v.staff_price_cents, product_staff_price_cents: row.staff_price_cents, price_cents: v.price_cents, product_price_cents: row.price_cents,
});

/** What staff pay across the variants: { minCents, maxCents } (the ordinary price where a variant has no staff price); null when none has one. */
function staffRangeOf(visible) {
  if (!visible.some((v) => v.staffPriceCents != null)) return null;
  const paid = visible.map((v) => v.staffPriceCents ?? v.priceCents);
  return { minCents: Math.min(...paid), maxCents: Math.max(...paid) };
}

function toPublicProduct(row, {
  images, variants, settings, viewer, today, items = [],
}) {
  const bundle = row.kind === 'bundle';
  if (bundle && !bundles.allChoosable(items)) return null;
  const staff = Boolean(viewer.staff);
  const visible = variants
    .filter((v) => !v.is_hidden && (v.price_cents ?? row.price_cents) != null)
    .map((v) => {
      const shown = bundle ? bundleVariant(row, v, items) : (() => {
        const view = stockView(v.stock_qty, row.max_per_order);
        return {
          variantId: v.variant_id,
          label: row.has_sizes ? v.label : ONE_SIZE,
          priceCents: v.price_cents ?? row.price_cents,
          stock: view.stock,
          left: view.left,
          maxQuantity: view.maxQuantity,
          optionValues: v.option_values || [],
        };
      })();
      return staff ? { ...shown, staffPriceCents: staffPriceOf(row, v) } : shown;
    });
  if (visible.length === 0) return null;
  const options = optionsOf(row)
    .map((o, i) => ({ name: o.name, values: o.values.filter((value) => visible.some((v) => v.optionValues[i] === value)) }));
  const { grades, limitLine } = limitsOf(row);
  const limited = isLimited({ grades, limitQty: row.limit_qty });
  const prices = visible.map((v) => v.priceCents);
  const closed = Boolean(row.order_by && row.order_by < today);
  const soldOut = visible.every((v) => v.stock === 'out');
  let blocked = null;
  if (closed) blocked = 'closed';
  else if (soldOut) blocked = 'sold_out';
  else blocked = blockOf(viewer, settings.who_can_order, row.who_can_order, limited);
  return {
    productId: row.product_id,
    name: row.name,
    description: row.description,
    categoryId: row.category_id,
    images: images.map((i) => ({
      url: imageStore.publicUrl(i.path),
      thumbUrl: imageStore.publicUrl(i.thumb_path),
      alt: i.alt,
      optionIndex: i.option_index ?? null,
      optionValue: i.option_value ?? null,
    })),
    hasSizes: row.has_sizes,
    options,
    grades,
    limitLine,
    variants: visible,
    priceRange: { minCents: Math.min(...prices), maxCents: Math.max(...prices) },
    tax: row.tax_rate_id && row.tax_name ? { name: row.tax_name, rateMilli: row.tax_rate_milli } : null,
    maxPerOrder: row.max_per_order,
    orderBy: row.order_by,
    availabilityNote: row.availability_note,
    blocked,
    // Slice 7: a bundle's items, what can be chosen of each, and what it saves.
    kind: bundle ? 'bundle' : 'product',
    items: bundle ? items.map(bundles.toPublicItem) : [],
    savingCents: bundle ? bundles.savingCents(row.price_cents, items) : null,
    // Slice 8: what staff pay (for a staff viewer only).
    ...(staff ? { staffPriceRange: staffRangeOf(visible) } : {}),
  };
}

/** Products on sale with a size to show, in the office's order; and the categories they use, in theirs. */
async function productsOnShow(school, settings, viewer) {
  const { rows } = await db.query(q.selectProducts, [school, 'active', null, null]);
  if (rows.length === 0) return { products: [], categories: [] };
  const ids = rows.map((r) => r.product_id);
  const [{ rows: imageRows }, { rows: variantRows }, { rows: categoryRows }, items] = await Promise.all([
    db.query(q.selectImagesOf, [ids]),
    db.query(q.selectVariantsOf, [ids]),
    db.query(q.selectCategories, [school]),
    bundles.loadItems(db, school, rows.filter((r) => r.kind === 'bundle').map((r) => r.product_id)),
  ]);
  const images = groupBy(imageRows, 'product_id');
  const variants = groupBy(variantRows, 'product_id');
  const today = torontoDate();
  const products = rows
    .map((row) => toPublicProduct(row, {
      images: images.get(row.product_id) || [], variants: variants.get(row.product_id) || [], settings, viewer, today,
      items: items.get(row.product_id) || [],
    }))
    .filter(Boolean);
  const used = new Set(products.map((p) => p.categoryId).filter(Boolean));
  const categories = categoryRows.filter((c) => used.has(c.category_id)).map((c) => ({ categoryId: c.category_id, name: c.name }));
  return { products, categories };
}

/**
 * PublicShop for a school ({ school_code, name, slug }). `viewer` is
 * { signedIn, name, email, children, staff, canSwitchToParent } (`staff`:
 * signed in with a staff account of this school, in either view); `staff`
 * says the caller is the school's own staff with `shop`, in the staff view
 * (a closed shop is then a preview).
 */
async function publicShop({ school, viewer, staff = false }) {
  const [settings, pay] = await Promise.all([settingsOf(school.school_code), charges.availability(school.school_code)]);
  const open = Boolean(settings.is_open);
  const preview = !open && Boolean(staff);
  const card = Boolean(pay.online);
  const office = Boolean(settings.allow_offline);
  const shown = open || preview ? await productsOnShow(school.school_code, settings, viewer) : { products: [], categories: [] };
  return {
    open,
    preview,
    schoolName: school.name,
    schoolSlug: school.slug,
    name: displayNameOf(settings, school.name),
    intro: settings.intro,
    closedMessage: settings.closed_message,
    // The banner above the name and intro on the shop's home page (bannerSmallUrl for phones).
    ...bannerOf(settings),
    viewer: {
      signedIn: Boolean(viewer.signedIn),
      name: viewer.name || null,
      email: viewer.email || null,
      children: viewer.children || [],
      // My orders, in the parent portal: for a signed-in parent only.
      ordersPath: viewer.signedIn ? PARENT_SHOP_PATH : null,
      // Slice 8: signed in with a staff account of this school (staff prices), and, ordering as
      // themselves, whether they have a parent view to switch to for what needs a child.
      staff: Boolean(viewer.staff),
      canSwitchToParent: Boolean(viewer.staff && !viewer.signedIn && viewer.canSwitchToParent),
    },
    // The sibling percent, for a signed-in parent with more than one child (null otherwise).
    siblingPercent: viewer.signedIn && (viewer.children || []).length > 1 ? settings.sibling_percent ?? null : null,
    whoCanOrder: settings.who_can_order,
    fulfilment: { pickup: settings.offer_pickup, sendHome: settings.offer_send_home, pickupNote: settings.pickup_note },
    paying: { card, office, holdDays: settings.hold_days, testMode: pay.client ? !pay.client.livemode : true },
    canTakeOrders: open && (card || office),
    taxMode: settings.tax_mode,
    categories: shown.categories,
    products: shown.products,
  };
}

module.exports = { publicShop, settingsOf };
