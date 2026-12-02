// controllers/parentShop.controller.js
//
// The parent portal's Shop (routes/parentPortal.routes.js, behind
// requireParent): the shop's facts for the parent's school and My orders.
// Not behind PARENT_PAYMENTS_ENABLED: the shop is its own thing.

const logger = require('../logger');
const parentShop = require('../services/shop/parentShop');

/** GET /api/parent-portal/shop: ParentShop. */
const getShop = async (req, res) => {
  try {
    const data = await parentShop.forParent({ userId: req.user.userId, school: req.user.school });
    return res.status(200).json({ status: 'success', data });
  } catch (error) {
    logger.error({ err: error }, 'Parent shop: load failed');
    return res.status(500).json({ status: 'failed', message: 'Error loading the shop' });
  }
};

module.exports = { getShop };
