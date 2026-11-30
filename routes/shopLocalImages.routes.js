const express = require('express');
const controller = require('../controllers/shop.controller');

const router = express.Router();

// Product photos kept on local disk (SHOP_IMAGES_LOCAL_DIR: local development
// and tests only). Public like the Supabase bucket they stand in for, so no
// token: server.js mounts this ahead of verifyUser, and only when the
// variable is set.
router.get('/*path', controller.localImage);

module.exports = router;
