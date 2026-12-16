// services/certificates/colors.js
//
// Two colours for a certificate, picked from the school's logo: a dark one
// its text can be set in and a second one for the frame's accent. A logo
// with nothing usable (or no logo) answers null and the caller keeps the
// default charcoal and silver.

const sharp = require('sharp');
const logger = require('../../logger');

const SIZE = 64;
const hex = ([r, g, b]) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

/** WCAG relative luminance, 0 (black) to 1 (white). */
function luminance([r, g, b]) {
  const lin = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Contrast against white paper. */
const contrastOnWhite = (rgb) => 1.05 / (luminance(rgb) + 0.05);

function saturation([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max === 0 ? 0 : (max - min) / max;
}

function hue([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

const hueDistance = (a, b) => {
  const d = Math.abs(hue(a) - hue(b));
  return Math.min(d, 360 - d);
};

/** Darken a colour until text in it reads on white (4.5:1). */
function readable(rgb) {
  let c = rgb;
  for (let i = 0; i < 12 && contrastOnWhite(c) < 4.5; i++) c = c.map((v) => v * 0.88);
  return c;
}

/**
 * The logo's colours, most used first: [{ rgb, share }]. Transparent and
 * near-white pixels are the paper, not the logo, and are left out.
 */
function palette(pixels) {
  const buckets = new Map();
  let counted = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const [r, g, b, a] = [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]];
    if (a < 128) continue;
    if (r > 238 && g > 238 && b > 238) continue;
    counted += 1;
    const key = `${r >> 4},${g >> 4},${b >> 4}`;
    const bucket = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    bucket.n += 1;
    bucket.r += r;
    bucket.g += g;
    bucket.b += b;
    buckets.set(key, bucket);
  }
  if (counted === 0) return [];
  return [...buckets.values()]
    .map((k) => ({ rgb: [k.r / k.n, k.g / k.n, k.b / k.n], share: k.n / counted }))
    .sort((a, b) => b.share - a.share);
}

/** { color, accent } from a palette, or null when it has no colour to speak of. */
function pickColors(colors) {
  // Anti-aliased edges make many faint buckets: only real areas count.
  const real = colors.filter((c) => c.share >= 0.02);
  if (real.length === 0) return null;

  // Text: the most used colour that is dark enough, or can be made so.
  const dark = real.find((c) => luminance(c.rgb) < 0.35) || real[0];
  const color = readable(dark.rgb);

  // Accent: the most used colour that is clearly another colour.
  const other = real.find(
    (c) => c !== dark && saturation(c.rgb) > 0.25 && (hueDistance(c.rgb, dark.rgb) > 40 || saturation(dark.rgb) < 0.2),
  );
  return { color: hex(color), accent: other ? hex(other.rgb) : null };
}

/**
 * @param {Buffer|null} image the logo's bytes (any format sharp reads)
 * @returns {Promise<{ color: string, accent: string|null }|null>}
 */
async function suggestColors(image) {
  if (!image || image.length === 0) return null;
  try {
    const { data } = await sharp(image)
      .resize(SIZE, SIZE, { fit: 'inside' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return pickColors(palette(data));
  } catch (err) {
    logger.warn({ err: err.message }, 'certificates: could not read colours from the logo');
    return null;
  }
}

/** The bytes of an image data URI, or null. */
function dataUriBytes(uri) {
  const m = typeof uri === 'string' ? /^data:[^;,]+;base64,(.+)$/.exec(uri) : null;
  return m ? Buffer.from(m[1], 'base64') : null;
}

module.exports = { suggestColors, pickColors, palette, dataUriBytes, contrastOnWhite };
