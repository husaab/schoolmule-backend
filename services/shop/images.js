// services/shop/images.js
//
// A product photo as the office uploads it, turned into the two copies the
// shop stores: a large WebP (longest side 1600 px) and a thumbnail (480 px).
// Neither is ever enlarged; both are upright (EXIF rotation applied) and
// carry no metadata (sharp writes none unless asked), so a phone photo's GPS
// position never reaches the public bucket.
//
// The file's type is what sharp reads in it, never the name or the type the
// browser claimed: anything that doesn't decode as a JPEG, PNG or WebP is
// refused. Decoding is bounded like every other upload (utils/imageResize.js):
// at most 50 megapixels, and at most two photos worked on at once.

const logger = require('../../logger');
const { runLimited, MAX_INPUT_PIXELS } = require('../../utils/imageResize');
const { ShopError } = require('./common');

// sharp is a native module: if it ever fails to load, the server still boots
// and only adding a photo is refused (as utils/imageResize.js does).
let sharp = null;
try {
  sharp = require('sharp'); // eslint-disable-line global-require
} catch (error) {
  logger.error({ err: error?.message || error }, 'sharp could not be loaded; shop photos cannot be added');
}

const MAX_BYTES = 8 * 1024 * 1024;
const LARGE_EDGE = 1600;
const THUMB_EDGE = 480;
const QUALITY = 82;
const FORMATS = new Set(['jpeg', 'png', 'webp']);

const NOT_A_PHOTO = 'Use a JPEG, PNG or WebP photo.';
const TOO_BIG_BYTES = 'That photo is over 8 MB.';
const TOO_MANY_PIXELS = `That photo is too large to use (over ${MAX_INPUT_PIXELS / 1_000_000} megapixels). Make it smaller and try again.`;

const notAPhoto = () => new ShopError(400, NOT_A_PHOTO, 'NOT_A_PHOTO');
const isPixelLimit = (error) => /pixel limit/i.test(String(error?.message || ''));
const tooManyPixels = () => new ShopError(400, TOO_MANY_PIXELS, 'PHOTO_TOO_LARGE');

// failOn 'error': a damaged file is refused rather than stored half grey;
// libvips's warnings (common in phone photos) are let through.
const open = (input) => sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' });

const fit = (edge) => ({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true });

async function prepareNow(buffer) {
  let meta;
  try {
    meta = await open(buffer).metadata();
  } catch (error) {
    throw isPixelLimit(error) ? tooManyPixels() : notAPhoto();
  }
  if (!FORMATS.has(meta.format) || !meta.width || !meta.height) throw notAPhoto();
  if (meta.width * meta.height > MAX_INPUT_PIXELS) throw tooManyPixels();
  try {
    // rotate() with no angle turns it upright by its EXIF orientation.
    const large = await open(buffer).rotate().resize(fit(LARGE_EDGE)).webp({ quality: QUALITY }).toBuffer({ resolveWithObject: true });
    const thumb = await sharp(large.data).resize(fit(THUMB_EDGE)).webp({ quality: QUALITY }).toBuffer({ resolveWithObject: true });
    return {
      large: large.data,
      thumb: thumb.data,
      width: large.info.width,
      height: large.info.height,
    };
  } catch (error) {
    throw isPixelLimit(error) ? tooManyPixels() : notAPhoto();
  }
}

/**
 * The two WebP copies of an uploaded photo, or a 400 ShopError when it isn't
 * a readable JPEG, PNG or WebP.
 * @param {Buffer} buffer
 * @returns {Promise<{ large: Buffer, thumb: Buffer, width: number, height: number }>}
 */
async function preparePhoto(buffer) {
  if (!sharp) throw new ShopError(503, "Photos can't be added right now. Please try again later.");
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw notAPhoto();
  if (buffer.length > MAX_BYTES) throw new ShopError(413, TOO_BIG_BYTES, 'PHOTO_TOO_BIG');
  return runLimited(() => prepareNow(buffer));
}

module.exports = {
  preparePhoto,
  MAX_BYTES,
  LARGE_EDGE,
  THUMB_EDGE,
  NOT_A_PHOTO,
  TOO_BIG_BYTES,
};
