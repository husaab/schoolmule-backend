// services/shop/banner.js
//
// The shop's banner (slice 5): one optional picture at the top of the
// shop's home page. Same file rules as a product photo (JPEG, PNG or WebP,
// up to 8 MB, checked and decoded by services/shop/images.js), stored as two
// WebP copies through services/shop/imageStore.js: at most 2000 px wide, and
// an 800 px wide copy for phones, under <school>/banner/.
//
// Rules this module keeps:
//   - A new upload replaces the old one: the new files are stored, the row
//     points at them (the settings row locked), then the old files are
//     removed. A storage failure while storing answers 502 and keeps
//     nothing; one while removing old files is logged, never shown.
//   - Removing it clears both paths, then removes the files.

const crypto = require('crypto');
const logger = require('../../logger');
const q = require('../../queries/shop.queries');
const images = require('./images');
const imageStore = require('./imageStore');
const settings = require('./settings');
const { ShopError, inTransaction } = require('./common');

const NO_PICTURE = 'Choose a picture for the banner.';
const NOT_SAVED = "The picture couldn't be saved. Please try again.";

/** The old banner's files, after the row was pointed at `next` ({ path, smallPath } or nulls). */
function swapIn(school, next, user) {
  return inTransaction(async (tx) => {
    await tx.query(q.ensureSettings, [school]);
    const { rows: [current] } = await tx.query(q.lockSettings, [school]);
    await tx.query(q.setBanner, [school, next.path, next.smallPath, user?.userId || null]);
    return [current.banner_path, current.banner_small_path].filter(Boolean);
  });
}

/** POST /api/shop/settings/banner (multipart: `image`): ShopSettings. */
async function setBanner({ school, file, user }) {
  if (!file) throw new ShopError(400, NO_PICTURE, 'NO_PHOTO');
  const prepared = await images.preparePhoto(file.buffer, images.BANNER);
  const { path, smallPath } = imageStore.bannerPathsFor(school, crypto.randomUUID());
  try {
    await imageStore.put(path, prepared.large);
    await imageStore.put(smallPath, prepared.thumb);
  } catch (error) {
    logger.error({ err: error, school }, 'Shop: the banner could not be stored');
    await imageStore.discard([path, smallPath], { school, banner: true });
    throw new ShopError(502, NOT_SAVED);
  }
  let old;
  try {
    old = await swapIn(school, { path, smallPath }, user);
  } catch (error) {
    await imageStore.discard([path, smallPath], { school, banner: true });
    throw error;
  }
  await imageStore.discard(old, { school, banner: true });
  return settings.load(school);
}

/** DELETE /api/shop/settings/banner: ShopSettings (no banner is fine). */
async function removeBanner({ school, user }) {
  const old = await swapIn(school, { path: null, smallPath: null }, user);
  await imageStore.discard(old, { school, banner: true });
  return settings.load(school);
}

module.exports = { setBanner, removeBanner, NO_PICTURE, NOT_SAVED };
