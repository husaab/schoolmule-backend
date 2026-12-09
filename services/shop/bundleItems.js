// services/shop/bundleItems.js
//
// A bundle's items, saved as one list (PUT /api/shop/products/:id/items
// { items: [{ itemId?, productId, quantity }] }), answering the ShopProduct.
//
// Rules this module keeps:
//   - Only a bundle has items (409 NOT_A_BUNDLE).
//   - One to twelve items, in the order sent; each one of the school's
//     ordinary products (not a bundle, not archived), at most once, and how
//     many of it, 1 to 10.
//   - A row with an itemId changes that item (its product and count); one
//     without adds an item; an item left out is removed.
//   - A bundle on sale can't be given a problem it didn't have
//     (WOULD_BREAK_SALE: an item with nothing to choose).
//   - The bundle's row is locked first, then its items' products (held FOR
//     SHARE, in id order), the order archiving a product takes them in, so
//     a product can't be archived or deleted while it is being added.

const q = require('../../queries/shop.queries');
const catalog = require('./catalog');
const bundles = require('./bundles');
const { payContext } = require('./settings');
const {
  ShopError, inTransaction, isUuid,
} = require('./common');

const MESSAGES = Object.freeze({
  notABundle: 'Only a bundle has items.',
  list: 'Send the items as a list.',
  none: 'Add at least one item.',
  tooMany: `A bundle can have up to ${bundles.MAX_ITEMS} items.`,
  shape: 'Send each item with its product and how many.',
  quantity: `Choose how many of each item, from 1 to ${bundles.MAX_ITEM_QUANTITY}.`,
  unknownProduct: "One of those products isn't in your shop. Reload the page and try again.",
  unknownItem: "One of those items isn't part of this bundle. Reload the page and try again.",
  bundleInBundle: "A bundle can't contain another bundle.",
  archived: (name) => `${name} is archived. Restore it first.`,
  twice: (name) => `Add ${name} once and set how many.`,
});

/** The rows as sent, checked for shape: [{ itemId|null, productId, quantity }] (ids lower case). */
function cleanRows(raw) {
  if (!Array.isArray(raw)) throw new ShopError(400, MESSAGES.list);
  if (raw.length === 0) throw new ShopError(400, MESSAGES.none);
  if (raw.length > bundles.MAX_ITEMS) throw new ShopError(400, MESSAGES.tooMany);
  return raw.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new ShopError(400, MESSAGES.shape);
    const quantity = row.quantity == null ? 1 : row.quantity;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > bundles.MAX_ITEM_QUANTITY) throw new ShopError(400, MESSAGES.quantity);
    if (!isUuid(row.productId)) throw new ShopError(400, MESSAGES.unknownProduct);
    const itemId = row.itemId == null || row.itemId === '' ? null : row.itemId;
    if (itemId !== null && !isUuid(itemId)) throw new ShopError(400, MESSAGES.unknownItem);
    return { itemId: itemId && itemId.toLowerCase(), productId: row.productId.toLowerCase(), quantity };
  });
}

/** Each row against the school's products and the bundle's items, in the order sent. */
function checkRows(rows, { bundleId, products, current }) {
  const known = new Set(current.map((i) => i.itemId));
  const usedItems = new Set();
  const usedProducts = new Set();
  for (const row of rows) {
    const product = products.get(row.productId);
    if (!product) throw new ShopError(400, MESSAGES.unknownProduct);
    if (product.kind === 'bundle' || product.product_id === bundleId) throw new ShopError(400, MESSAGES.bundleInBundle);
    if (product.status === 'archived') throw new ShopError(400, MESSAGES.archived(product.name));
    if (usedProducts.has(row.productId)) throw new ShopError(400, MESSAGES.twice(product.name));
    usedProducts.add(row.productId);
    if (row.itemId !== null) {
      if (!known.has(row.itemId) || usedItems.has(row.itemId)) throw new ShopError(400, MESSAGES.unknownItem);
      usedItems.add(row.itemId);
    }
  }
}

/** PUT /api/shop/products/:id/items { items } */
async function saveItems({ school, productId, body = {} }) {
  const rows = cleanRows(body.items);
  await inTransaction(async (tx) => {
    const bundle = await catalog.lockProduct(tx, school, productId);
    if (bundle.kind !== 'bundle') throw new ShopError(409, MESSAGES.notABundle, 'NOT_A_BUNDLE');
    const { rows: held } = await tx.query(q.shareProducts, [school, [...new Set(rows.map((r) => r.productId))]]);
    const products = new Map(held.map((p) => [p.product_id, p]));
    const before = await catalog.currentFacts(tx, school, bundle);
    checkRows(rows, { bundleId: bundle.product_id, products, current: before.items });

    const kept = rows.filter((r) => r.itemId).map((r) => r.itemId);
    await tx.query(q.deleteOtherBundleItems, [bundle.product_id, kept]);
    for (const [i, row] of rows.entries()) {
      if (row.itemId) await tx.query(q.updateBundleItem, [row.itemId, bundle.product_id, row.productId, row.quantity, i]);
      else await tx.query(q.insertBundleItem, [bundle.product_id, row.productId, row.quantity, i]);
    }
    await tx.query(q.touchProduct, [bundle.product_id]);

    if (bundle.status === 'active') {
      const [after, pay] = await Promise.all([catalog.currentFacts(tx, school, bundle), payContext(school, tx)]);
      catalog.refuseBreakingSale(
        bundle.status,
        catalog.saleProblems(catalog.saleFacts(bundle, before.variantRows, before.items), pay),
        catalog.saleProblems(catalog.saleFacts(bundle, after.variantRows, after.items), pay),
      );
    }
  });
  return catalog.getProduct(school, productId);
}

module.exports = { saveItems, cleanRows, MESSAGES };
