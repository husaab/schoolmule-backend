// controllers/mediaLibrary.controller.js
//
// The Media Library's API. The rules live in services/media; this reads the
// request, says who is asking and turns a refusal into its answer. File names
// are never logged.

const logger = require('../logger');
const audit = require('../services/audit/auditLog');
const { can } = require('../services/access/access');
const settings = require('../services/media/settings');
const items = require('../services/media/items');
const uploads = require('../services/media/uploads');
const changes = require('../services/media/changes');
const { TRASH_DAYS } = require('../services/media/cleanup');
const { ACCEPT, maxFileBytes } = require('../services/media/fileRules');
const places = require('../services/media/places');
const { MediaError, readIds } = require('../services/media/common');

const LINKS_MAX = 100;

const whoOf = (req) => ({ school: req.user.school, userId: req.user.userId, manage: can(req, 'media.manage') });

const handle = (what, work, status = 200) => async (req, res) => {
  try {
    const data = await work(req, whoOf(req), res);
    return res.status(status).json({ status: 'success', data: data ?? null });
  } catch (err) {
    if (err instanceof MediaError) return res.status(err.status).json({ status: 'failed', code: err.code, message: err.message, data: err.data });
    logger.error({ err }, `Media library: could not ${what}`);
    return res.status(500).json({ status: 'failed', message: `Could not ${what}. Try again.` });
  }
};

/** Off for the school, not migrated, or no bucket: the library isn't there. */
const requireLibrary = async (req, res, next) => {
  try {
    req.mediaLibrary = await settings.openLibrary(req.user.school);
  } catch (err) {
    logger.error({ err }, 'Media library: could not read the settings');
    return res.status(500).json({ status: 'failed', message: 'Could not open the Media Library. Try again.' });
  }
  if (req.mediaLibrary) return next();
  return res.status(404).json({ status: 'failed', code: 'MEDIA_LIBRARY_OFF', message: 'The Media Library is off for your school.' });
};

/** For the menu and the page: may they open it, how full it is, what it takes. */
const getStatus = handle('read the Media Library', async (req, who) => {
  const open = can(req, 'media') ? await settings.openLibrary(who.school) : null;
  if (!open) return { enabled: false };
  return {
    enabled: true, canManage: who.manage, usedBytes: open.usedBytes, limitBytes: open.limitBytes, maxFileBytes: maxFileBytes(), accept: ACCEPT, trashDays: TRASH_DAYS,
  };
});

const listFolders = handle('load the folders', (req, who) => changes.listFolders(who));
const createFolder = handle('make the folder', (req, who) => changes.createFolder(who, req.body ?? {}), 201);
const ensureFolders = handle('make the folders', (req, who) => changes.ensureFolders(who, req.body));
const updateFolder = handle('change the folder', (req, who) => changes.updateFolder(who, req.params.folderId, req.body ?? {}));

const listItems = handle('load the files', (req, who) => items.list(who, req.query));
const listPeople = handle('load the people', (req, who) => items.people(who));
const updateItem = handle('change the file', (req, who) => changes.updateItem(who, req.params.itemId, req.body ?? {}));
const getLink = handle('open the file', (req, who) => items.link(who, req.params.itemId, req.query.of === 'original' ? 'original' : 'view'));
const getLinks = handle('get the files', (req, who) => items.links(who, readIds(req.body?.itemIds, LINKS_MAX)));

const startUpload = handle('add the file', (req, who) => uploads.start(who, req.body ?? {}), 201);
const finishUpload = handle('add the file', (req, who) => uploads.finish(who, req.params.itemId));
const cancelUpload = handle('cancel the upload', (req, who) => uploads.cancel(who, req.params.itemId));
const startPreview = handle('make the preview', (req, who) => uploads.startPreview(who, req.params.itemId, req.body), 201);
const finishPreview = handle('make the preview', (req, who) => uploads.finishPreview(who, req.params.itemId, req.body));
const findDuplicates = handle('check the files', (req, who) => uploads.duplicates(who, req.body));

/** What a selection comes to: "Select all" of a place, or some folders with what is in them. */
const getSelection = handle('count the files', (req, who) => places.summary(who, req.query.all
  ? { place: places.readPlace(req.query), exceptItemIds: [], exceptFolderIds: [] }
  : places.readSelection({ itemIds: [], folderIds: String(req.query.folders ?? '').split(',').filter(Boolean) })));
const getManifest = handle('list the files', (req, who) => places.manifest(who, places.readSelection(req.body)));

const act = handle('do that', async (req, who) => {
  const { action, toFolderId, newFolder } = req.body ?? {};
  const done = await changes.act(who, action, places.readSelection(req.body), { toFolderId, newFolder });
  if (action === 'erase') {
    await audit.record({ ...audit.actorOf(req), action: 'media.erase', entityType: 'media_library', summary: `Erased ${done.files + done.inside} files and ${done.folders} folders from the trash` });
  }
  return done;
});
const undo = handle('undo that', (req, who) => changes.undo(who, req.params.changeId));

const getTrash = handle('load the trash', (req, who) => items.trash(who, req.query.before));
const emptyTrash = handle('empty the trash', async (req, who) => {
  const files = await changes.emptyTrash(who, req.query.asOf ? places.readMoment(req.query.asOf) : null);
  await audit.record({ ...audit.actorOf(req), action: 'media.empty_trash', entityType: 'media_library', summary: `Emptied the Media Library’s trash (${files} files)` });
  return { files };
});

module.exports = {
  requireLibrary, getStatus, listFolders, createFolder, ensureFolders, updateFolder, listItems, listPeople, updateItem, getLink, getLinks,
  startUpload, finishUpload, cancelUpload, startPreview, finishPreview, findDuplicates, getSelection, getManifest, act, undo, getTrash, emptyTrash,
};
