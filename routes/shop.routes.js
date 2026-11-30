const express = require('express');
const { requirePermission } = require('../middleware/access');
const controller = require('../controllers/shop.controller');

const router = express.Router();

// Everything under /api/shop is for staff who hold the shop permission.
// (Product photos on local disk are routes/shopLocalImages.routes.js.)
router.use(requirePermission('shop'));

// A product id that can't be one is "not found" before any work (and before
// a photo upload is read).
router.param('productId', (req, res, next, id) => (
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ? next()
    : res.status(404).json({ status: 'failed', message: "That product wasn't found." })
));

// Settings and categories
router.get('/settings', controller.getSettings);
router.put('/settings', controller.updateSettings);
router.get('/categories', controller.listCategories);
router.post('/categories', controller.createCategory);
router.put('/categories/order', controller.orderCategories);
router.patch('/categories/:categoryId', controller.renameCategory);
router.delete('/categories/:categoryId', controller.deleteCategory);

// Products and their sizes
router.get('/products', controller.listProducts);
router.post('/products', controller.createProduct);
router.put('/products/order', controller.orderProducts);
router.get('/products/:productId', controller.getProduct);
router.patch('/products/:productId', controller.updateProduct);
router.put('/products/:productId/variants', controller.saveVariants);
router.post('/products/:productId/status', controller.setStatus);
router.post('/products/:productId/duplicate', controller.duplicateProduct);
router.delete('/products/:productId', controller.deleteProduct);

// Photos
router.post('/products/:productId/images', controller.receivePhoto, controller.addPhoto);
router.put('/products/:productId/images/order', controller.orderPhotos);
router.patch('/products/:productId/images/:imageId', controller.updatePhoto);
router.delete('/products/:productId/images/:imageId', controller.deletePhoto);

// Stock
router.get('/stock', controller.listStock);
router.post('/stock/adjust', controller.adjustStock);
router.get('/stock/:variantId/history', controller.stockHistory);
router.get('/summary', controller.getSummary);

module.exports = router;
