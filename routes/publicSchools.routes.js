// Mounted at /api/public/schools ahead of verifyUser (server.js): the public
// /signup directory, which a signed-out visitor loads. Listed schools only,
// name and logo only.
const express = require('express');
const { listDirectory } = require('../controllers/observeSchools.controller');

const router = express.Router();

router.get('/', listDirectory);

module.exports = router;
