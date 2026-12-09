// services/shop/photos.js
//
// A product's photos: up to 6, the first is the cover. Each upload is
// stored as two WebP copies (services/shop/images.js) through
// services/shop/imageStore.js. Removing a photo, or its product, removes
// its files; a storage failure then is logged, not shown to the office.
// A photo can show one choice of one option ("this is the Navy one", slice
// 6): optionIndex and optionValue, both or neither, naming a value the
// product has.

const crypto = require('crypto');
const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/shop.queries');
const catalog = require('./catalog');
const images = require('./images');
const imageStore = require('./imageStore');
const { optionsOf } = require('./options');
const {
  ShopError, inTransaction, optionalText, has, isUuid, reorder,
} = require('./common');

const MAX_PHOTOS = 6;
const MAX_ALT = 160;
const NOT_FOUND = "That photo wasn't found.";
const CHOICE = "Choose one of this product's choices for the photo.";
const BOTH = 'Choose an option and one of its choices for the photo, or neither.';

const cleanAlt = (value) => optionalText(value, MAX_ALT, `Keep the photo description to ${MAX_ALT} characters.`);

async function refuseFull(conn, productId) {
  const { rows: [{ n }] } = await conn.query(q.countImages, [productId]);
  if (n >= MAX_PHOTOS) throw new ShopError(409, `A product can have up to ${MAX_PHOTOS} photos.`, 'TOO_MANY_PHOTOS');
}

/** POST /api/shop/products/:id/images (multipart: `image`, optional `alt`) */
async function addPhoto({ school, productId, file, body = {} }) {
  const product = await catalog.lockProduct(db, school, productId);
  const alt = cleanAlt(body.alt);
  if (!file) throw new ShopError(400, 'Choose a photo to add.', 'NO_PHOTO');
  await refuseFull(db, product.product_id);

  const prepared = await images.preparePhoto(file.buffer);
  const imageId = crypto.randomUUID();
  const { path, thumbPath } = imageStore.pathsFor(school, product.product_id, imageId);
  try {
    await imageStore.put(path, prepared.large);
    await imageStore.put(thumbPath, prepared.thumb);
  } catch (error) {
    logger.error({ err: error, school, productId }, 'Shop: a photo could not be stored');
    await imageStore.discard([path, thumbPath], { school, productId });
    throw new ShopError(502, "The photo couldn't be saved. Please try again.");
  }

  try {
    await inTransaction(async (tx) => {
      // Counted again under the product's lock: two uploads at once can't make a seventh.
      await catalog.lockProduct(tx, school, product.product_id);
      await refuseFull(tx, product.product_id);
      await tx.query(q.insertImage, [imageId, product.product_id, path, thumbPath, alt]);
      await tx.query(q.touchProduct, [product.product_id]);
    });
  } catch (error) {
    await imageStore.discard([path, thumbPath], { school, productId });
    throw error;
  }
  return catalog.getProduct(school, product.product_id);
}

/** The photo's id, checked against the product. */
const imageIdOf = (imageId) => {
  if (!isUuid(imageId)) throw new ShopError(404, NOT_FOUND);
  return imageId;
};

/**
 * The choice a photo shows, checked against the product's options: null
 * (none) or { optionIndex, optionValue } spelled as the option spells it.
 */
function cleanChoice(body, product) {
  const index = body.optionIndex ?? null;
  const value = body.optionValue == null || body.optionValue === '' ? null : body.optionValue;
  if ((index === null) !== (value === null)) throw new ShopError(400, BOTH);
  if (index === null) return null;
  const option = Number.isInteger(index) ? optionsOf(product)[index] : null;
  const typed = typeof value === 'string' || typeof value === 'number' ? String(value).trim().toLowerCase() : null;
  const found = option && typed != null ? option.values.find((v) => v.toLowerCase() === typed) : null;
  if (!found) throw new ShopError(400, CHOICE);
  return { optionIndex: index, optionValue: found };
}

/** PATCH /api/shop/products/:id/images/:imageId { alt?, optionIndex?, optionValue? } */
async function updatePhoto({ school, productId, imageId, body = {} }) {
  await inTransaction(async (tx) => {
    const product = await catalog.lockProduct(tx, school, productId);
    const id = imageIdOf(imageId);
    const choosing = has(body, 'optionIndex') || has(body, 'optionValue');
    if (!has(body, 'alt') && !choosing) return;
    const choice = choosing ? cleanChoice(body, product) : undefined;
    if (has(body, 'alt')) {
      const { rowCount } = await tx.query(q.updateImageAlt, [id, product.product_id, cleanAlt(body.alt)]);
      if (rowCount === 0) throw new ShopError(404, NOT_FOUND);
    }
    if (choosing) {
      const { rowCount } = await tx.query(q.updateImageOption, [id, product.product_id, choice ? choice.optionIndex : null, choice ? choice.optionValue : null]);
      if (rowCount === 0) throw new ShopError(404, NOT_FOUND);
    }
    await tx.query(q.touchProduct, [product.product_id]);
  });
  return catalog.getProduct(school, productId);
}

/** DELETE /api/shop/products/:id/images/:imageId: the row, then both files. */
async function deletePhoto({ school, productId, imageId }) {
  const files = await inTransaction(async (tx) => {
    const product = await catalog.lockProduct(tx, school, productId);
    const { rows: [row] } = await tx.query(q.deleteImage, [imageIdOf(imageId), product.product_id]);
    if (!row) throw new ShopError(404, NOT_FOUND);
    await tx.query(q.touchProduct, [product.product_id]);
    return [row.path, row.thumb_path];
  });
  await imageStore.discard(files, { school, productId, imageId });
  return catalog.getProduct(school, productId);
}

/** PUT /api/shop/products/:id/images/order { imageIds }: the first is the cover. */
async function setPhotoOrder({ school, productId, body = {} }) {
  await inTransaction(async (tx) => {
    const product = await catalog.lockProduct(tx, school, productId);
    const { rows } = await tx.query(q.selectImageIdsInOrder, [product.product_id]);
    const ids = reorder(rows.map((r) => r.image_id), body.imageIds);
    if (!ids) throw new ShopError(400, "Those photos don't match this product's photos. Reload the page and try again.");
    await tx.query(q.setImageOrder, [product.product_id, ids]);
    await tx.query(q.touchProduct, [product.product_id]);
  });
  return catalog.getProduct(school, productId);
}

module.exports = {
  addPhoto, updatePhoto, deletePhoto, setPhotoOrder, MAX_PHOTOS, MAX_ALT,
};
