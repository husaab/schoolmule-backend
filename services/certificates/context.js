// services/certificates/context.js
//
// What a certificate needs to know about its school: the display name, the
// principal, the timezone its date is written in, and the logo, principal's
// signature and stamp as data URIs (the print page has no network). The
// on-screen preview asks for the images as 1-hour links instead (`inline: false`).
// Everything is best-effort: a school with nothing on file still prints,
// with its name in place of the logo and a blank signature line.

const db = require('../../config/database');
const supabase = require('../../config/supabaseClient');
const logger = require('../../logger');
const { loadSchool, loadAssets } = require('../reportEngine/data/common');
const { inlineAssets } = require('../reportEngine/render');
const { getSchoolName } = require('../../utils/schoolUtils');

const DEFAULT_TIMEZONE = 'America/Toronto';
const UPLOADS_BUCKET = 'school-assets';
const SIGNED_URL_SECONDS = 3600;

/** Where a school's own certificate pictures are kept: <SCHOOL>/certificates/. */
const uploadFolder = (schoolCode) => `${String(schoolCode || '').toUpperCase()}/certificates/`;

/**
 * The school's uploaded pictures a free layout prints, as { path: link }.
 * A path outside the school's own folder is never read, whatever a design
 * says; one that can't be signed is left out and prints nothing.
 */
async function signUploads(schoolCode, paths) {
  const own = [...new Set(paths || [])].filter((p) => typeof p === 'string' && p.startsWith(uploadFolder(schoolCode)));
  const out = {};
  await Promise.all(
    own.map(async (path) => {
      try {
        const { data } = await supabase.storage.from(UPLOADS_BUCKET).createSignedUrl(path, SIGNED_URL_SECONDS);
        if (data?.signedUrl) out[path] = data.signedUrl;
      } catch (err) {
        logger.warn({ err: err.message }, 'certificates: could not sign an uploaded picture');
      }
    }),
  );
  return out;
}
const NO_ASSETS = Object.freeze({ logo: null, principalSignature: null, stamp: null });

const clean = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * @param {string} schoolCode
 * @param {{ schoolInfo?: object|null, inline?: boolean, uploads?: string[] }} [options] `schoolInfo`: the
 *   schools row when the caller already read it; `inline: false`: images as signed URLs, not data URIs;
 *   `uploads`: the uploaded pictures the design prints (design.uploadsOf)
 * @returns {Promise<{ school: { code, name, principal, timezone }, assets: { logo, principalSignature, stamp }, uploads: Object<string, string> }>}
 */
async function loadCertificateContext(schoolCode, { schoolInfo = null, inline = true, uploads: uploadPaths = [] } = {}) {
  let schoolId = schoolInfo?.school_id || null;
  let name = clean(schoolInfo?.name);
  let principal = clean(schoolInfo?.principal_name);
  let timezone = clean(schoolInfo?.timezone);

  if (!schoolInfo) {
    try {
      const loaded = await loadSchool(db, schoolCode);
      schoolId = loaded.schoolId;
      timezone = loaded.timezone;
      // loadSchool falls back to the code as the name; the code never prints.
      if (schoolId) name = clean(loaded.info.name);
      principal = clean(loaded.info.principal);
    } catch (err) {
      logger.warn({ err }, 'certificates: could not read the school');
    }
  }

  let assets = { ...NO_ASSETS };
  try {
    const signed = await loadAssets(db, { schoolId, code: schoolCode });
    const wanted = { logo: signed.logo, principalSignature: signed.principalSignature, stamp: signed.stamp };
    assets = { ...NO_ASSETS, ...(inline ? (await inlineAssets({ assets: wanted })).assets : wanted) };
  } catch (err) {
    logger.warn({ err }, 'certificates: could not load the school images');
  }

  let uploads = {};
  if (uploadPaths.length > 0) {
    try {
      const signed = await signUploads(schoolCode, uploadPaths);
      uploads = inline ? Object.fromEntries(Object.entries((await inlineAssets({ assets: signed })).assets).filter(([, v]) => v)) : signed;
    } catch (err) {
      logger.warn({ err }, 'certificates: could not load the uploaded pictures');
    }
  }

  return {
    uploads,
    school: {
      code: schoolCode,
      name: name || getSchoolName(schoolCode) || String(schoolCode || ''),
      principal,
      timezone: timezone || DEFAULT_TIMEZONE,
    },
    assets,
  };
}

module.exports = { loadCertificateContext, uploadFolder, UPLOADS_BUCKET };
