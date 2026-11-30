// services/shop/photos.js
//
// A product's photos: up to 6, the first is the cover. Each upload is
// stored as two WebP copies (services/shop/images.js) through
// services/shop/imageStore.js. Removing a photo, or its product, removes
// its files; a storage failure then is logged, not shown to the office.

const crypto = require('crypto');
const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/shop.queries');
const catalog = require('./catalog');
const images = require('./images');
const imageStore = require('./imageStore');
const {
  ShopError, inTransaction, optionalText, has, isUuid, reorder,
} = require('./common');

const MAX_PHOTOS = 6;
const MAX_ALT = 160;
const NOT_FOUND = "That photo wasn't found.";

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

/** PATCH /api/shop/products/:id/images/:imageId { alt } */
async function updatePhoto({ school, productId, imageId, body = {} }) {
  await inTransaction(async (tx) => {
    const product = await catalog.lockProduct(tx, school, productId);
    const id = imageIdOf(imageId);
    if (!has(body, 'alt')) return;
    const { rowCount } = await tx.query(q.updateImageAlt, [id, product.product_id, cleanAlt(body.alt)]);
    if (rowCount === 0) throw new ShopError(404, NOT_FOUND);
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
