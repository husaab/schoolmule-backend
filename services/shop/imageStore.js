// services/shop/imageStore.js
//
// Where product photos are kept. Every storage call of the shop goes
// through here, so the rest never knows which driver is in use:
//
//   - Supabase (the default): the public `shop-products` bucket.
//   - Local disk, only when SHOP_IMAGES_LOCAL_DIR is set (local development
//     and tests): files go under that folder and the backend serves them at
//     GET /api/shop/local-images/<path> (no sign-in, like the public bucket;
//     mounted only when the variable is set).
//
// The driver is read on every call, so a test can switch it.
//
// Paths are <school>/<productId>/<imageId>.webp and <imageId>-thumb.webp;
// the shop's banner <school>/banner/<bannerId>.webp and <bannerId>-small.webp.

const fs = require('fs/promises');
const path = require('path');
const supabase = require('../../config/supabaseClient');
const logger = require('../../logger');

const BUCKET = 'shop-products';
const LOCAL_ROUTE = '/api/shop/local-images';
const CONTENT_TYPE = 'image/webp';
// A path never holds new bytes (each upload gets a new image id).
const CACHE_SECONDS = 31536000;

const localDir = () => process.env.SHOP_IMAGES_LOCAL_DIR || null;

const pathsFor = (school, productId, imageId) => ({
  path: `${school}/${productId}/${imageId}.webp`,
  thumbPath: `${school}/${productId}/${imageId}-thumb.webp`,
});

/** The banner's two files (each upload a new id, so a path never holds new bytes). */
const bannerPathsFor = (school, bannerId) => ({
  path: `${school}/banner/${bannerId}.webp`,
  smallPath: `${school}/banner/${bannerId}-small.webp`,
});

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

// ─── Local disk ──────────────────────────────────────────────────────

/** The file for a stored path, refusing anything that would leave the folder. */
function localFile(dir, storedPath) {
  const root = path.resolve(dir);
  const file = path.resolve(root, storedPath);
  if (!file.startsWith(`${root}${path.sep}`)) throw new Error(`Refused a photo path outside the folder: ${storedPath}`);
  return file;
}

const local = (dir) => ({
  async put(storedPath, buffer) {
    const file = localFile(dir, storedPath);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, buffer);
  },
  async remove(storedPaths) {
    await Promise.all(storedPaths.map(async (p) => {
      try {
        await fs.unlink(localFile(dir, p));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }));
  },
  url(storedPath) {
    const base = (process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 4000}`).replace(/\/+$/, '');
    return `${base}${LOCAL_ROUTE}/${encodePath(storedPath)}`;
  },
});

// ─── Supabase ────────────────────────────────────────────────────────

const bucket = {
  async put(storedPath, buffer) {
    const { error } = await supabase.storage.from(BUCKET).upload(storedPath, buffer, {
      contentType: CONTENT_TYPE,
      cacheControl: String(CACHE_SECONDS),
      upsert: false,
    });
    if (error) throw new Error(`Supabase upload failed: ${error.message || error}`);
  },
  async remove(storedPaths) {
    const { error } = await supabase.storage.from(BUCKET).remove(storedPaths);
    if (error) throw new Error(`Supabase remove failed: ${error.message || error}`);
  },
  url(storedPath) {
    return `${process.env.SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${encodePath(storedPath)}`;
  },
};

const driver = () => (localDir() ? local(localDir()) : bucket);

/** Stores a WebP at `storedPath`. Throws when storage refuses it. */
const put = (storedPath, buffer) => driver().put(storedPath, buffer);

/** Removes the files (one already gone is fine). Throws when storage fails. */
const remove = (storedPaths) => (storedPaths.length ? driver().remove(storedPaths) : Promise.resolve());

/**
 * Removes files whose rows are already gone (a deleted photo or product).
 * A storage failure is logged and never fails the office's request: the
 * row is what the shop reads, so a leftover file is only unused space.
 */
async function discard(storedPaths, context = {}) {
  try {
    await remove(storedPaths);
  } catch (error) {
    logger.error({ err: error, paths: storedPaths, ...context }, 'Shop: a photo file could not be removed from storage');
  }
}

/** The public URL of a stored path. */
const publicUrl = (storedPath) => (storedPath ? driver().url(storedPath) : null);

module.exports = {
  BUCKET,
  CONTENT_TYPE,
  CACHE_SECONDS,
  LOCAL_ROUTE,
  localDir,
  localFile,
  pathsFor,
  bannerPathsFor,
  put,
  remove,
  discard,
  publicUrl,
};
