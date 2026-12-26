// controllers/mediaLibrary.controller.js
//
// The Media Library's API. The rules live in services/media; this reads the
// request, says who is asking (with what they may reach, services/media/access)
// and turns a refusal into its answer. File names are never logged; the audit
// log says how many, to whom and how much, not what.

const logger = require('../logger');
const audit = require('../services/audit/auditLog');
const { can } = require('../services/access/access');
const settings = require('../services/media/settings');
const items = require('../services/media/items');
const uploads = require('../services/media/uploads');
const store = require('../services/media/store');
const changes = require('../services/media/changes');
const { TRASH_DAYS } = require('../services/media/cleanup');
const { ACCEPT, maxBytes } = require('../services/media/fileRules');
const places = require('../services/media/places');
const sharing = require('../services/media/sharing');
const albums = require('../services/media/albums');
const { reachOf } = require('../services/media/access');
const outbox = require('../services/email/outbox');
const { MediaError, readIds } = require('../services/media/common');

const LINKS_MAX = 100;
const LOOK_MAX = 50;

/** Who is asking. `media.manage` alone opens the library too. */
const whoOf = async (req) => {
  const manage = can(req, 'media.manage');
  const who = { school: req.user.school, userId: req.user.userId, manage, own: manage || can(req, 'media') };
  return { ...who, reach: await reachOf(who) };
};

const handle = (what, work, status = 200) => async (req, res) => {
  try {
    const data = await work(req, req.mediaWho, res);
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

/** Nothing of theirs and nothing shared with them: no library, though the school has one. */
const requireReach = async (req, res, next) => {
  try {
    req.mediaWho = await whoOf(req);
  } catch (err) {
    logger.error({ err }, 'Media library: could not read who may see what');
    return res.status(500).json({ status: 'failed', message: 'Could not open the Media Library. Try again.' });
  }
  return next();
};
const requireSomething = (req, res, next) => (req.mediaWho.reach.any ? next()
  : res.status(403).json({ status: 'failed', code: 'NO_LIBRARY', message: 'Nothing in the Media Library is shared with you.' }));

/** For the menu and the page: may they open it, how full it is, what it takes. */
const getStatus = handle('read the Media Library', async (req) => {
  const open = await settings.openLibrary(req.user.school);
  if (!open) return { enabled: false, on: false };
  const who = await whoOf(req);
  // `on`: the school has one, so something may yet be shared with them.
  if (!who.reach.any) return { enabled: false, on: true };
  const stored = await store.largest();
  return {
    // `families`: may share folders with families (the school's own switch, and media.manage).
    enabled: true, on: true, canManage: who.manage, families: who.manage && open.familiesEnabled, canOwn: who.own, stamp: who.reach.stamp,
    usedBytes: open.usedBytes, limitBytes: open.limitBytes, maxFileBytes: maxBytes('photo', stored), maxVideoBytes: maxBytes('video', stored), accept: ACCEPT, trashDays: TRASH_DAYS,
  };
});

const listFolders = handle('load the folders', (req, who) => changes.listFolders(who));
const createFolder = handle('make the folder', (req, who) => changes.createFolder(who, req.body ?? {}), 201);
const ensureFolders = handle('make the folders', (req, who) => changes.ensureFolders(who, req.body));
const updateFolder = handle('change the folder', (req, who) => changes.updateFolder(who, req.params.folderId, req.body ?? {}));

const listItems = handle('load the files', (req, who) => items.list(who, req.query));
const lookAtItems = handle('load the files', (req, who) => items.look(who, readIds(String(req.query.ids ?? '').split(',').filter(Boolean), LOOK_MAX)));
const listPeople = handle('load the people', (req, who) => items.people(who));
const updateItem = handle('change the file', (req, who) => changes.updateItem(who, req.params.itemId, req.body ?? {}));
const getLink = handle('open the file', (req, who) => items.link(who, req.params.itemId, req.query.of === 'original' ? 'original' : 'view'));
const getLinks = handle('get the files', (req, who) => items.links(who, readIds(req.body?.itemIds, LINKS_MAX)));

const startUpload = handle('add the file', (req, who) => uploads.start(who, req.body ?? {}), 201);
const finishUpload = handle('add the file', (req, who) => uploads.finish(who, req.params.itemId));
const cancelUpload = handle('cancel the upload', (req, who) => uploads.cancel(who, req.params.itemId));
const startPreview = handle('make the preview', (req, who) => uploads.startPreview(who, req.params.itemId, req.body), 201);
const finishPreview = handle('make the preview', (req, who) => uploads.finishPreview(who, req.params.itemId, req.body));
const retryVideo = handle('try that video again', (req, who) => uploads.retryVideo(who, req.params.itemId));
const findDuplicates = handle('check the files', (req, who) => uploads.duplicates(who, req.body));

/** What a selection comes to: "Select all" of a place, or some folders with what is in them. */
const getSelection = handle('count the files', (req, who) => places.summary(who, req.query.all
  ? { place: places.readPlace(req.query), exceptItemIds: [], exceptFolderIds: [] }
  : places.readSelection({ itemIds: [], folderIds: String(req.query.folders ?? '').split(',').filter(Boolean) })));
const getManifest = handle('list the files', (req, who) => places.manifest(who, places.readSelection(req.body)));

const act = handle('do that', async (req, who) => {
  const { action, toFolderId, newFolder, confirmed } = req.body ?? {};
  const done = await changes.act(who, action, places.readSelection(req.body), { toFolderId, newFolder, confirmed });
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

// ─── Sharing ───

const MAY = { view: 'Can view', add: 'Can add', edit: 'Can edit' };
const LISTED = 200;
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const whatOf = (things) => {
  const files = things.filter((t) => t.kind === 'file').length;
  const folders = things.length - files;
  return [folders && count(folders, 'folder', 'folders'), files && count(files, 'file', 'files')].filter(Boolean).join(' and ');
};
const noteShare = (req, action, things, summary, after = {}) => audit.record({
  ...audit.actorOf(req), action, entityType: 'media_library', entityId: things.length === 1 ? things[0].id : null, summary,
  changes: Object.entries({ ...after, ids: things.slice(0, LISTED).map((t) => t.id) }).map(([key, value]) => ({ key, before: null, after: value })),
});

const listStaff = handle('load the staff', (req, who) => sharing.listStaff(who));
const lookAtSharing = handle('see who has access', (req, who) => sharing.window(who, places.readSelection(req.body)));
const share = handle('share that', async (req, who) => {
  const done = await sharing.add(who, places.readSelection(req.body), req.body);
  outbox.kick();
  await noteShare(req, 'media.share', done.things, `Shared ${whatOf(done.things)} in the Media Library with ${done.names.join(', ')} (${MAY[req.body.level]})`, { level: req.body.level, userIds: req.body.userIds ?? [], everyone: req.body.everyone === true });
  return { window: done.window, people: done.people, left: done.left };
});
const changeAccess = handle('change that', async (req, who) => {
  const { userId = null, level } = req.body ?? {};
  const done = await sharing.change(who, places.readSelection(req.body), req.body);
  if (done.changed) {
    await (level === null
      ? noteShare(req, 'media.unshare', done.things, `Removed ${done.names[0]}’s access to ${whatOf(done.things)} in the Media Library`, { userId })
      : noteShare(req, 'media.access_change', done.things, `Changed ${done.names[0]}’s access to ${whatOf(done.things)} in the Media Library to ${MAY[level]}`, { userId, level }));
  }
  return { window: done.window, left: done.left };
});
const setLink = handle('change the link', async (req, who) => {
  const done = await sharing.setLink(who, places.readSelection(req.body), req.body);
  await noteShare(req, req.body.open ? 'media.link_on' : 'media.link_off', done.things,
    `${req.body.open ? 'Let any staff member with the link see' : 'Turned off the staff link to'} ${whatOf(done.things)} in the Media Library`);
  return { window: done.window, left: done.left };
});
const readLink = (req) => { const s = req.method === 'GET' ? req.query : req.body ?? {}; return s.file ? { kind: 'file', id: s.file } : { kind: 'folder', id: s.folder }; };
const seeLink = handle('open the link', (req, who) => sharing.openLink(who, readLink(req), false));
const enterLink = handle('open the link', (req, who) => sharing.openLink(who, readLink(req), true));
const hideShared = handle('remove that', (req, who) => sharing.hide(who, places.readSelection(req.body)));
const unhideShared = handle('undo that', (req, who) => sharing.unhide(who, req.body));

// ─── Albums for families (media.manage) ───

const requireFamilies = (req, res, next) => (req.mediaLibrary.familiesEnabled ? next()
  : res.status(404).json({ status: 'failed', code: 'FAMILIES_OFF', message: 'Sharing with families is off for your school.' }));

const noteAlbum = (req, action, album, summary, after = {}) => audit.record({
  ...audit.actorOf(req), action, entityType: 'media_library', entityId: album.folderId, summary,
  changes: Object.entries(after).map(([key, value]) => ({ key, before: null, after: value })),
});
const whoSees = ({ album }) => ({ who: album.who, scope: album.scope, grades: album.grades, classIds: album.classIds });

const albumAudience = handle('load the grades and classes', (req, who) => albums.audienceOptions(who));
const albumFamilies = handle('count the families', (req, who) => albums.families(who, req.body));
const lookAtAlbum = handle('open the album', (req, who) => albums.look(who, req.params.folderId, req.query.sub === undefined ? undefined : req.query.sub === '1'));
const listAlbum = handle('load the photos', (req, who) => albums.list(who, req.params.folderId, req.query));
const shareAlbum = handle('share the album', async (req, who) => {
  const album = await albums.share(who, req.params.folderId, req.body);
  await noteAlbum(req, 'media.album_share', album, `Shared an album of ${count(album.counts.shown, 'photo or video', 'photos and videos')} with families: ${album.album.who}`, whoSees(album));
  return album;
}, 201);
const updateAlbum = handle('change the album', async (req, who) => {
  const { changed, ...album } = await albums.update(who, req.params.folderId, req.body);
  if (changed.audience) await noteAlbum(req, 'media.album_audience', album, `Changed which families see an album: ${album.album.who}`, whoSees(album));
  return album;
});
const reviewAlbum = handle('do that', async (req, who) => {
  const album = await albums.review(who, req.params.folderId, req.body);
  if (album.files) await noteAlbum(req, req.body.state === 'shown' ? 'media.album_approve' : 'media.album_hide', album, `${req.body.state === 'shown' ? 'Approved' : 'Hid'} ${count(album.files, 'photo or video', 'photos and videos')} ${req.body.state === 'shown' ? 'for' : 'from'} families in an album`);
  return album;
});
const tellFamilies = handle('tell families', async (req, who) => {
  const album = await albums.tell(who, req.params.folderId);
  await noteAlbum(req, 'media.album_tell', album, 'Told families about new photos in an album');
  return album;
});
const stopAlbum = handle('stop sharing', async (req, who) => {
  const album = await albums.stop(who, req.params.folderId);
  await noteAlbum(req, 'media.album_stop', album, 'Stopped sharing an album with families');
  return album;
});

module.exports = {
  requireFamilies, albumAudience, albumFamilies, lookAtAlbum, listAlbum, shareAlbum, updateAlbum, reviewAlbum, tellFamilies, stopAlbum,
  requireReach, requireSomething, listStaff, lookAtSharing, share, changeAccess, setLink, seeLink, enterLink, hideShared, unhideShared,
  requireLibrary, getStatus, listFolders, createFolder, ensureFolders, updateFolder, listItems, lookAtItems, listPeople, updateItem, getLink, getLinks,
  startUpload, finishUpload, cancelUpload, startPreview, finishPreview, retryVideo, findDuplicates, getSelection, getManifest, act, undo, getTrash, emptyTrash,
};
