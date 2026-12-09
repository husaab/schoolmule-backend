const express = require('express');
const { requirePermission } = require('../middleware/access');
const controller = require('../controllers/shop.controller');
const orders = require('../controllers/shopOrders.controller');

const router = express.Router();

// A product id that can't be one is "not found" before any work (and before
// a photo upload is read).
router.param('productId', (req, res, next, id) => (
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ? next()
    : res.status(404).json({ status: 'failed', message: "That product wasn't found." })
));

// An order id that can't be one is "not found" before any work.
router.param('orderId', (req, res, next, id) => (
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ? next()
    : res.status(404).json({ status: 'failed', message: 'Order not found' })
));

// The hand-out screen: for holders of shop.handout (only these two routes)
// or shop. Defined ahead of the shop guard below, so they answer first.
const handoutGuard = requirePermission('shop.handout', 'shop');
router.get('/handout/orders', handoutGuard, orders.handoutList);
router.put('/handout/orders/:orderId/handed-over', handoutGuard, orders.handoutHandOver);

// Everything else under /api/shop is for staff who hold the shop permission.
// (Product photos on local disk are routes/shopLocalImages.routes.js.)
router.use(requirePermission('shop'));

// Settings and categories
router.get('/settings', controller.getSettings);
router.put('/settings', controller.updateSettings);
router.get('/settings/qr', controller.getQr);
router.post('/settings/banner', controller.receivePhoto, controller.setBanner);
router.delete('/settings/banner', controller.removeBanner);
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
router.put('/products/:productId/items', controller.saveBundleItems);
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

// Orders (the paths without an order id first)
router.get('/orders', orders.listOrders);
router.post('/orders', orders.placeCounterOrder);
router.post('/orders/quote', orders.counterQuote);
router.get('/orders.csv', orders.ordersCsv);
router.get('/orders/slips', orders.slips);
router.post('/orders/bulk/ready', orders.bulkReady);
router.get('/orders/:orderId', orders.getOrder);
router.get('/orders/:orderId/pay-link', orders.payLink);
router.post('/orders/:orderId/ready', orders.markReady);
router.post('/orders/:orderId/back-to-new', orders.backToNew);
router.put('/orders/:orderId/handed-over', orders.handOver);
router.post('/orders/:orderId/swap', orders.swap);
router.get('/orders/:orderId/swap-options/:lineId', orders.swapOptions);
router.put('/orders/:orderId/note', orders.setNote);
router.post('/orders/:orderId/payment', orders.recordPayment);
router.post('/orders/:orderId/cancel', orders.cancel);
router.post('/orders/:orderId/resend', orders.resend);

// Discount codes (slice 8)
router.get('/discounts', controller.listDiscounts);
router.post('/discounts', controller.createDiscount);
router.patch('/discounts/:codeId', controller.updateDiscount);
router.delete('/discounts/:codeId', controller.deleteDiscount);
router.get('/discounts/:codeId/orders', controller.discountOrders);

// Counter sales: who an order is for
router.get('/counter/people', orders.counterPeople);

// Reports
router.get('/reports/items', orders.itemTotals);
router.get('/reports/items.csv', orders.itemTotalsCsv);

module.exports = router;
