// services/schools/publicSchool.js
//
// The school a public page belongs to (a form, its files, the shop), by the
// name in its address, for somebody who isn't signed in.

const db = require('../../config/database');
const { selectSchoolBySlug } = require('../../queries/registrationPublic.queries');
const { isReadOnly } = require('./standing');

/**
 * @param {string} slug
 * @returns {Promise<{ school_id: string, school_code: string, name: string, slug: string }|null>}
 *   null when there is none, or it is suspended or read-only: its public pages are down until it isn't
 */
async function openSchoolBySlug(slug) {
  const { rows: [school] } = await db.query(selectSchoolBySlug, [String(slug || '')]);
  return school && !(await isReadOnly(school.school_code)) ? school : null;
}

module.exports = { openSchoolBySlug };
