// controllers/parentAlbums.controller.js: /api/parent-portal/albums
//
// Photo albums the school shared with this parent's children. Whether they may
// see one is services/media/familyAlbums's to say, on every request.

const logger = require('../logger');
const familyAlbums = require('../services/media/familyAlbums');
const settings = require('../services/media/settings');
const { MediaError } = require('../services/media/common');

const handle = (what, work) => async (req, res) => {
  // Links inside live for an hour at most; a kept answer would outlive a stopped album.
  res.set('Cache-Control', 'no-store');
  try {
    const me = { school: req.user.school, userId: req.user.userId, family: true };
    return res.json({ status: 'success', data: await work(me, req) });
  } catch (err) {
    if (err instanceof MediaError) return res.status(err.status).json({ status: 'failed', code: err.code, message: err.message });
    logger.error({ err }, `Albums: could not ${what}`);
    return res.status(500).json({ status: 'failed', message: `Could not ${what}. Try again.` });
  }
};

const listAlbums = handle('load your albums', async (me, req) => {
  const open = await settings.openLibrary(me.school);
  return open?.familiesEnabled ? familyAlbums.list(me, req.schoolYear?.schoolYearId ?? null) : [];
});
const openAlbum = handle('open the album', (me, req) => familyAlbums.open(me, req.params.albumId, req.query.cursor));
const openAlbumItem = handle('open that', (me, req) => (req.query.of === 'download'
  ? familyAlbums.download(me, req.params.albumId, req.params.albumItemId)
  : familyAlbums.look(me, req.params.albumId, req.params.albumItemId)));

module.exports = { listAlbums, openAlbum, openAlbumItem };
