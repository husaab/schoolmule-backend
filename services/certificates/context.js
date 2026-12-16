// services/certificates/context.js
//
// What a certificate needs to know about its school: the display name, the
// principal, the timezone its date is written in, and the logo, principal's
// signature and stamp as data URIs (the print page has no network).
// Everything is best-effort: a school with nothing on file still prints,
// with its name in place of the logo and a blank signature line.

const db = require('../../config/database');
const logger = require('../../logger');
const { loadSchool, loadAssets } = require('../reportEngine/data/common');
const { inlineAssets } = require('../reportEngine/render');
const { getSchoolName } = require('../../utils/schoolUtils');

const DEFAULT_TIMEZONE = 'America/Toronto';
const NO_ASSETS = Object.freeze({ logo: null, principalSignature: null, stamp: null });

const clean = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * @param {string} schoolCode
 * @param {{ schoolInfo?: object|null }} [known] the schools row when the caller already read it
 * @returns {Promise<{ school: { code, name, principal, timezone }, assets: { logo, principalSignature, stamp } }>}
 */
async function loadCertificateContext(schoolCode, { schoolInfo = null } = {}) {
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
    const inlined = await inlineAssets({
      assets: { logo: signed.logo, principalSignature: signed.principalSignature, stamp: signed.stamp },
    });
    assets = { ...NO_ASSETS, ...inlined.assets };
  } catch (err) {
    logger.warn({ err }, 'certificates: could not load the school images');
  }

  return {
    school: {
      code: schoolCode,
      name: name || getSchoolName(schoolCode) || String(schoolCode || ''),
      principal,
      timezone: timezone || DEFAULT_TIMEZONE,
    },
    assets,
  };
}

module.exports = { loadCertificateContext };
