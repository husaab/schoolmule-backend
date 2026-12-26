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

// The menu asks this for every staff member; it says "off" when there is nothing for them.
router.get('/status', c.getStatus);

router.use(c.requireLibrary);
// What each person may see and change (services/media/access), read for every request.
router.use(c.requireReach);

// A copied link: open to staff who have no library yet. Looking changes nothing,
// so it works in "View as"; entering keeps the access a link gives.
router.get('/open', c.seeLink);
router.post('/open', c.enterLink);

router.use(c.requireSomething);

router.get('/staff', c.listStaff);
router.post('/sharing/look', c.lookAtSharing);
router.post('/sharing/add', c.share);
router.post('/sharing/change', c.changeAccess);
router.post('/sharing/link', c.setLink);
router.post('/shared/hide', c.hideShared);
router.post('/shared/unhide', c.unhideShared);

router.get('/folders', c.listFolders);
router.post('/folders', c.createFolder);
// The folders inside a folder being uploaded.
router.post('/folders/ensure', c.ensureFolders);
router.patch('/folders/:folderId', c.updateFolder);

router.get('/items', c.listItems);
// Files as they are now, by id: a page asks while a video is being made ready.
router.get('/items/look', c.lookAtItems);
router.get('/people', c.listPeople);
router.post('/items', c.startUpload);
router.post('/items/:itemId/finish', c.finishUpload);
router.delete('/items/:itemId/upload', c.cancelUpload);
router.post('/items/:itemId/preview', c.startPreview);
router.post('/items/:itemId/preview/finish', c.finishPreview);
router.post('/items/:itemId/retry-video', c.retryVideo);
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

// Albums: a folder shared with families. Only for those who manage the library.
const albums = [requirePermission('media.manage'), c.requireFamilies];
router.get('/albums/audience', ...albums, c.albumAudience);
router.post('/albums/families', ...albums, c.albumFamilies);
router.get('/albums/:folderId', ...albums, c.lookAtAlbum);
router.get('/albums/:folderId/items', ...albums, c.listAlbum);
router.post('/albums/:folderId', ...albums, c.shareAlbum);
router.patch('/albums/:folderId', ...albums, c.updateAlbum);
router.post('/albums/:folderId/review', ...albums, c.reviewAlbum);
router.post('/albums/:folderId/tell', ...albums, c.tellFamilies);
router.delete('/albums/:folderId', ...albums, c.stopAlbum);

router.get('/trash', c.getTrash);
router.delete('/trash', requirePermission('media.manage'), c.emptyTrash);

module.exports = router;
