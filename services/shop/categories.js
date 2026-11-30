// services/shop/categories.js
//
// The shop's categories (Uniforms, Spirit wear…), in the office's order. A
// name is unique in the school, whatever its case. Removing a category
// keeps its products, without a category. Every change answers with the
// whole list as it now stands.

const db = require('../../config/database');
const q = require('../../queries/shop.queries');
const { ShopError, inTransaction, requiredText, isUuid, reorder } = require('./common');

const MAX_NAME = 40;
const NOT_FOUND = "That category wasn't found.";

const toCategory = (row) => ({
  categoryId: row.category_id,
  name: row.name,
  sortOrder: row.sort_order,
  productCount: row.product_count,
});

/** GET /api/shop/categories */
async function list(school, conn = db) {
  const { rows } = await conn.query(q.selectCategories, [school]);
  return rows.map(toCategory);
}

const cleanName = (value) => requiredText(value, MAX_NAME, {
  empty: 'Give the category a name.',
  tooLong: `Keep the category name to ${MAX_NAME} characters.`,
});

const taken = (name) => new ShopError(409, `You already have a category called ${name}`, 'CATEGORY_EXISTS');

async function refuseTakenName(school, name, exceptId = null) {
  const { rows: [row] } = await db.query(q.selectCategoryByName, [school, name, exceptId]);
  if (row) throw taken(row.name);
}

/** Two saves of the same name at once: the unique index refuses the second. */
async function withNameGuard(name, work) {
  try {
    return await work();
  } catch (error) {
    if (error.code === '23505') throw taken(name);
    throw error;
  }
}

async function findCategory(school, categoryId) {
  if (!isUuid(categoryId)) throw new ShopError(404, NOT_FOUND);
  const { rows: [row] } = await db.query(q.selectCategory, [categoryId, school]);
  if (!row) throw new ShopError(404, NOT_FOUND);
  return row;
}

async function create({ school, body = {} }) {
  const name = cleanName(body.name);
  await refuseTakenName(school, name);
  await withNameGuard(name, () => db.query(q.insertCategory, [school, name]));
  return list(school);
}

async function rename({ school, categoryId, body = {} }) {
  const row = await findCategory(school, categoryId);
  const name = cleanName(body.name);
  await refuseTakenName(school, name, row.category_id);
  await withNameGuard(name, () => db.query(q.renameCategory, [row.category_id, school, name]));
  return list(school);
}

async function remove({ school, categoryId }) {
  const row = await findCategory(school, categoryId);
  await db.query(q.deleteCategory, [row.category_id, school]);
  return list(school);
}

/** PUT /api/shop/categories/order { categoryIds } */
async function setOrder({ school, body = {} }) {
  await inTransaction(async (tx) => {
    const { rows } = await tx.query(q.selectCategoryIdsInOrder, [school]);
    const ids = reorder(rows.map((r) => r.category_id), body.categoryIds);
    if (!ids) throw new ShopError(400, "Those categories don't match your shop's list. Reload the page and try again.");
    await tx.query(q.setCategoryOrder, [school, ids]);
  });
  return list(school);
}

/** The category a product names: this school's, or null for none. */
async function resolveForProduct(conn, school, categoryId) {
  if (categoryId == null || categoryId === '') return null;
  const bad = () => new ShopError(400, "Choose a category from your shop's list.");
  if (!isUuid(categoryId)) throw bad();
  const { rows: [row] } = await conn.query(q.selectCategory, [categoryId, school]);
  if (!row) throw bad();
  return row.category_id;
}

module.exports = { list, create, rename, remove, setOrder, resolveForProduct, MAX_NAME };
