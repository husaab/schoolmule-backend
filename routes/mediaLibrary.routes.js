// routes/mediaLibrary.routes.js: /api/media-library (staff only)
//
// Mounted before resolveSchoolYear: the library belongs to no school year, and
// that middleware refuses writes while a past year is selected. Files never
// pass through here: a device gets links and talks to storage itself.

const express = require('express');
const c = require('../controllers/mediaLibrary.controller');
const { requireStaffAccess, requirePermission } = require('../middleware/access');

const router = express.Router();
router.use(requireStaffAccess);

// The menu asks this for every staff member; it only says "off" without `media`.
router.get('/status', c.getStatus);

router.use(requirePermission('media'));
router.use(c.requireLibrary);

router.get('/folders', c.listFolders);
router.post('/folders', c.createFolder);
// The folders inside a folder being uploaded.
router.post('/folders/ensure', c.ensureFolders);
router.patch('/folders/:folderId', c.updateFolder);

router.get('/items', c.listItems);
router.get('/people', c.listPeople);
router.post('/items', c.startUpload);
router.post('/items/:itemId/finish', c.finishUpload);
router.delete('/items/:itemId/upload', c.cancelUpload);
router.post('/items/:itemId/preview', c.startPreview);
router.post('/items/:itemId/preview/finish', c.finishPreview);
router.patch('/items/:itemId', c.updateItem);
router.get('/items/:itemId/link', c.getLink);

router.post('/links', c.getLinks);
router.post('/duplicates', c.findDuplicates);
// What "Select all" or some folders come to, and the files a download of a selection holds.
router.get('/selection', c.getSelection);
router.post('/manifest', c.getManifest);
// move, pin, unpin, trash, restore, erase: files and folders together, by id or a whole place.
router.post('/actions', c.act);
router.post('/changes/:changeId/undo', c.undo);

router.get('/trash', c.getTrash);
router.delete('/trash', requirePermission('media.manage'), c.emptyTrash);

module.exports = router;
