// controllers/shop.controller.js
//
// HTTP surface for the School Shop's catalogue (services/shop): settings,
// categories, products, sizes, photos, stock and (slice 8) discount codes. Everything here needs the
// `shop` permission (routes/shop.routes.js). The school always comes from
// the token. Product photos on local disk (development only) are served by
// localImage, without a token (routes/shopLocalImages.routes.js).

const multer = require('multer');
const logger = require('../logger');
const { ChargeError } = require('../services/payments/charges');
const { ShopError } = require('../services/shop/common');
const settings = require('../services/shop/settings');
const banner = require('../services/shop/banner');
const categories = require('../services/shop/categories');
const catalog = require('../services/shop/catalog');
const variants = require('../services/shop/variants');
const bundleItems = require('../services/shop/bundleItems');
const photos = require('../services/shop/photos');
const stock = require('../services/shop/stock');
const images = require('../services/shop/images');
const imageStore = require('../services/shop/imageStore');
const discountCodes = require('../services/shop/discountCodes');

function fail(res, error, action, req) {
  if (error instanceof ShopError || error instanceof ChargeError) {
    return res.status(error.status).json({
      status: 'failed',
      ...(error.code ? { code: error.code } : {}),
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    });
  }
  if (error?.code === '23505') {
    return res.status(409).json({ status: 'failed', code: 'CONFLICT', message: 'That changed just now. Please try again.' });
  }
  logger.error({ err: error, school: req.user?.school, action }, `Shop: ${action} failed`);
  return res.status(500).json({ status: 'failed', message: 'Something went wrong with the shop. Please try again.' });
}

/**
 * One handler: `run` gets { school, user, body, query, file }, the
 * route's params and the request, and its result is the answer's data. A change (`log`) is logged
 * with who made it.
 */
const handle = (action, run, { status = 200, log = false } = {}) => async (req, res) => {
  const ctx = {
    school: req.user.school, user: req.user, body: req.body || {}, query: req.query || {}, file: req.file,
  };
  try {
    const data = await run(ctx, req.params, req);
    if (log) logger.info({ school: ctx.school, userId: ctx.user.userId, action, ...req.params }, `Shop: ${action}`);
    return res.status(status).json({ status: 'success', data });
  } catch (error) {
    return fail(res, error, action, req);
  }
};

// ─── Settings and categories ─────────────────────────────────────────

const getSettings = handle('load settings', (c) => settings.load(c.school));
const updateSettings = handle('settings saved', (c) => settings.update(c), { log: true });
const setBanner = handle('banner saved', (c) => banner.setBanner(c), { log: true });
const removeBanner = handle('banner removed', (c) => banner.removeBanner(c), { log: true });

const listCategories = handle('list categories', (c) => categories.list(c.school));
const createCategory = handle('category added', (c) => categories.create(c), { status: 201, log: true });
const renameCategory = handle('category renamed', (c, p) => categories.rename({ ...c, categoryId: p.categoryId }), { log: true });
const deleteCategory = handle('category removed', (c, p) => categories.remove({ ...c, categoryId: p.categoryId }), { log: true });
const orderCategories = handle('categories reordered', (c) => categories.setOrder(c));

// ─── Products and sizes ──────────────────────────────────────────────

const listProducts = handle('list products', (c) => catalog.listProducts(c.school, c.query));
const createProduct = handle('product added', (c) => catalog.createProduct(c), { status: 201, log: true });
const getProduct = handle('load product', (c, p) => catalog.getProduct(c.school, p.productId));
const updateProduct = handle('product edited', (c, p) => catalog.updateProduct({ ...c, productId: p.productId }));
const saveVariants = handle('sizes saved', (c, p) => variants.saveVariants({ ...c, productId: p.productId }));
const saveBundleItems = handle('bundle items saved', (c, p) => bundleItems.saveItems({ ...c, productId: p.productId }), { log: true });
const setStatus = handle('product status changed', (c, p) => catalog.setStatus({ ...c, productId: p.productId }), { log: true });
const duplicateProduct = handle('product duplicated', (c, p) => catalog.duplicateProduct({ ...c, productId: p.productId }), { status: 201, log: true });
const deleteProduct = handle('product deleted', (c, p) => catalog.deleteProduct({ ...c, productId: p.productId }), { log: true });
const orderProducts = handle('products reordered', (c) => catalog.setOrder(c));

// ─── Photos ──────────────────────────────────────────────────────────

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: images.MAX_BYTES, files: 1, fields: 5, fieldSize: 16 * 1024 },
}).single('image');

/** One file in `image` (and an optional `alt`), in memory; over 8 MB is a 413. */
const receivePhoto = (req, res, next) => upload(req, res, (error) => {
  if (!error) return next();
  if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ status: 'failed', code: 'PHOTO_TOO_BIG', message: images.TOO_BIG_BYTES });
  }
  return res.status(400).json({ status: 'failed', code: 'NOT_A_PHOTO', message: images.NOT_A_PHOTO });
});

const addPhoto = handle('photo added', (c, p) => photos.addPhoto({ ...c, productId: p.productId }), { status: 201, log: true });
const updatePhoto = handle('photo described', (c, p) => photos.updatePhoto({ ...c, productId: p.productId, imageId: p.imageId }));
const deletePhoto = handle('photo removed', (c, p) => photos.deletePhoto({ ...c, productId: p.productId, imageId: p.imageId }), { log: true });
const orderPhotos = handle('photos reordered', (c, p) => photos.setPhotoOrder({ ...c, productId: p.productId }));

// ─── Stock ───────────────────────────────────────────────────────────

const listStock = handle('list stock', (c) => stock.list(c.school));
const adjustStock = handle('stock adjusted', (c) => stock.adjust(c), { log: true });
const stockHistory = handle('stock history', (c, p) => stock.history(c.school, p.variantId));
const getSummary = handle('summary', (c) => stock.summary(c.school));

// ─── Photos on local disk (development and tests only) ───────────────

/** GET /api/shop/local-images/<path>: a stored WebP, as the public bucket would serve it. */
const localImage = (req, res) => {
  const dir = imageStore.localDir();
  const rel = [].concat(req.params.path || []).join('/');
  if (!dir || !/\.webp$/i.test(rel)) return res.status(404).json({ status: 'failed', message: 'Not found' });
  return res.sendFile(rel, {
    root: dir,
    dotfiles: 'deny',
    maxAge: imageStore.CACHE_SECONDS * 1000,
    headers: { 'Content-Type': imageStore.CONTENT_TYPE, 'X-Content-Type-Options': 'nosniff' },
  }, (error) => {
    if (error && !res.headersSent) res.status(error.status === 403 ? 403 : 404).json({ status: 'failed', message: 'Not found' });
  });
};

const getQr = handle('shop QR code', (c) => settings.qr(c.school));

// ─── Discount codes (slice 8) ────────────────────────────────────────

const listDiscounts = handle('list discount codes', (c) => discountCodes.list(c.school));
const createDiscount = handle('discount code added', (c) => discountCodes.create(c), { status: 201, log: true });
const updateDiscount = handle('discount code changed', (c, p) => discountCodes.update({ ...c, codeId: p.codeId }), { log: true });
const deleteDiscount = handle('discount code deleted', (c, p) => discountCodes.remove({ ...c, codeId: p.codeId }), { log: true });
const discountOrders = handle('discount code orders', (c, p) => discountCodes.orders(c.school, p.codeId));

module.exports = {
  handle, fail,
  getSettings, updateSettings, getQr, setBanner, removeBanner,
  listCategories, createCategory, renameCategory, deleteCategory, orderCategories,
  listProducts, createProduct, getProduct, updateProduct, saveVariants, saveBundleItems, setStatus, duplicateProduct, deleteProduct, orderProducts,
  receivePhoto, addPhoto, updatePhoto, deletePhoto, orderPhotos,
  listStock, adjustStock, stockHistory, getSummary,
  localImage,
  listDiscounts, createDiscount, updateDiscount, deleteDiscount, discountOrders,
};
