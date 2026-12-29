// Bring in your lists: a school's own spreadsheets of students, staff and
// classes, read and mapped, checked by an admin, then brought in. Mounted at
// /api/list-import after resolveSchoolYear. Only a full admin, and only where
// LIST_IMPORT=on: elsewhere every path here is a 404.
const express = require('express');
const c = require('../controllers/listImport.controller');
const { requireFullAdmin } = require('../middleware/access');

const router = express.Router();
router.use(c.requireListImport, requireFullAdmin);

router.get('/', c.list);
router.post('/batches', c.receiveFiles, c.create);
router.get('/batches/:id', c.get);
router.patch('/batches/:id/sheets/:sheetId', c.updateSheet);
router.delete('/batches/:id', c.remove);

module.exports = router;
