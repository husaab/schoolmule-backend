// services/schools/logo.js
//
// A school's logo uploaded in Observe → Schools, made into the files each
// surface needs (services/schools/brand.js):
//   <CODE>/brand/logo.webp       512 px square, transparent, for the web and the app
//   <CODE>/brand/logo-email.png  160 px square on white, for emails
// Blank borders are trimmed first so the mark fills its tile. If the school
// has no report-card logo yet (School Assets), the upload becomes that too.

const sharp = require('sharp');
const db = require('../../config/database');
const logger = require('../../logger');
const supabase = require('../../config/supabaseClient');
const schoolAssetsQueries = require('../../queries/schoolAssets.queries');
const { BUCKET, brandPaths, logoUrlsFor } = require('./brand');

const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 };
const WHITE = { r: 255, g: 255, b: 255, alpha: 1 };

/** The three renditions of an uploaded logo, as buffers. */
async function renderLogo(buffer) {
  let source = sharp(buffer, { failOn: 'none' }).rotate();
  try {
    source = sharp(await source.clone().trim({ threshold: 12 }).toBuffer());
  } catch {
    // A plain image has nothing to trim; use it as it is.
  }
  const square = (size, margin, background) => source.clone()
    .resize(size - margin * 2, size - margin * 2, { fit: 'contain', background })
    .extend({ top: margin, bottom: margin, left: margin, right: margin, background });
  const [web, email, report] = await Promise.all([
    square(512, 24, CLEAR).webp({ quality: 90 }).toBuffer(),
    square(160, 8, WHITE).flatten({ background: WHITE }).png().toBuffer(),
    source.clone().resize(800, 800, { fit: 'inside', withoutEnlargement: true }).png().toBuffer(),
  ]);
  return { web, email, report };
}

async function put(path, body, contentType) {
  const { error } = await supabase.storage.from(BUCKET).upload(path, body, { contentType, upsert: true, cacheControl: '300' });
  if (error) throw Object.assign(new Error(`Upload of ${path} failed: ${error.message}`), { storage: true });
}

// The report-card logo (School Assets) gets the upload only while it has none.
async function fillReportCardLogo(code, schoolId, png) {
  try {
    const { rows: [assets] } = await db.query(schoolAssetsQueries.getSchoolAssetsBySchoolId, [schoolId]);
    if (assets?.logo_path) return false;
    const path = `${code}/logo.png`;
    await put(path, png, 'image/png');
    await db.query(schoolAssetsQueries.upsertSchoolAssets, [
      code, schoolId, path, assets?.principal_signature_path ?? null, assets?.school_stamp_path ?? null,
    ]);
    return true;
  } catch (err) {
    logger.warn({ err, code }, 'Report-card logo was not filled from the uploaded school logo');
    return false;
  }
}

/**
 * Store an uploaded logo for school `code` (its schools row must exist).
 * -> { logoUrl, emailLogoUrl, reportCardLogo: boolean }
 */
async function setSchoolLogo(code, buffer) {
  const { rows: [school] } = await db.query('SELECT school_id FROM schools WHERE school_code::text = $1', [code]);
  if (!school) return null;
  const { web, email, report } = await renderLogo(buffer);
  const paths = brandPaths(code);
  await put(paths.logo, web, 'image/webp');
  await put(paths.email, email, 'image/png');
  const { rows: [row] } = await db.query(
    `UPDATE schools SET logo_path = $2, logo_email_path = $3, last_updated_at = NOW()
     WHERE school_id = $1 RETURNING logo_path, logo_email_path, last_updated_at`,
    [school.school_id, paths.logo, paths.email],
  );
  const reportCardLogo = await fillReportCardLogo(code, school.school_id, report);
  return { ...logoUrlsFor(row), reportCardLogo };
}

/** Back to the built-in logo (or the initial). The report-card logo is left alone. */
async function removeSchoolLogo(code) {
  const { rows: [row] } = await db.query(
    `UPDATE schools SET logo_path = NULL, logo_email_path = NULL, last_updated_at = NOW()
     WHERE school_code::text = $1 RETURNING school_id`,
    [code],
  );
  if (!row) return false;
  const paths = brandPaths(code);
  const { error } = await supabase.storage.from(BUCKET).remove([paths.logo, paths.email]);
  if (error) logger.warn({ err: error, code }, 'Uploaded school logo files were not removed from storage');
  return true;
}

/** Storage cleanup after a school is deleted (best effort). */
async function removeAllLogoFiles(code) {
  const paths = brandPaths(code);
  const { error } = await supabase.storage.from(BUCKET).remove([paths.logo, paths.email, `${code}/logo.png`]);
  if (error) logger.warn({ err: error, code }, 'Logo files of a deleted school were not removed from storage');
}

module.exports = { renderLogo, setSchoolLogo, removeSchoolLogo, removeAllLogoFiles };
