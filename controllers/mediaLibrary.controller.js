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
const { MediaError, readIds } = require('../services/media/common');

const BATCH_MAX = 500;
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

const act = handle('do that', async (req, who) => {
  const { action, toFolderId } = req.body ?? {};
  const itemIds = readIds(req.body?.itemIds, BATCH_MAX);
  const folderIds = readIds(req.body?.folderIds, BATCH_MAX);
  if (itemIds.length + folderIds.length === 0) throw new MediaError(400, 'BAD_INPUT', 'Choose at least one file or folder.');
  await changes.act(who, action, { itemIds, folderIds, toFolderId });
  if (action === 'erase') {
    await audit.record({ ...audit.actorOf(req), action: 'media.erase', entityType: 'media_library', summary: `Erased ${itemIds.length} files and ${folderIds.length} folders from the trash` });
  }
});

const getTrash = handle('load the trash', (req, who) => items.trash(who, req.query.before));
const emptyTrash = handle('empty the trash', async (req, who) => {
  const files = await changes.emptyTrash(who);
  await audit.record({ ...audit.actorOf(req), action: 'media.empty_trash', entityType: 'media_library', summary: `Emptied the Media Library’s trash (${files} files)` });
  return { files };
});

module.exports = {
  requireLibrary, getStatus, listFolders, createFolder, updateFolder, listItems, listPeople, updateItem, getLink, getLinks,
  startUpload, finishUpload, cancelUpload, startPreview, finishPreview, findDuplicates, act, getTrash, emptyTrash,
};
