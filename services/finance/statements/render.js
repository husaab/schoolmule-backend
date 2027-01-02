// services/finance/statements/render.js
//
// Prints a statement snapshot: the PDF (preview, download, test email, every
// send, the history) and a picture of it for the app. One template
// (templates/tuitionStatementTemplate.js) and the backend's one Puppeteer
// path (utils/pdfGenerator.js). Nothing is rendered ahead of time: a
// preview prints one family, the outbox prints each family as its email goes.
//
// The school's name, address, timezone and logo are read when printing (the
// logo as a data URI: the print page has no network), kept for a few minutes
// so a send's emails don't read them once per family.

const defaultDb = require('../../../config/database');
const logger = require('../../../logger');
const { loadSchool, loadAssets } = require('../../reportEngine/data/common');
const { inlineAssets } = require('../../reportEngine/render');
const { getSchoolName } = require('../../../utils/schoolUtils');
const { createPDFBuffer, createPNGBuffer } = require('../../../utils/pdfGenerator');
const { tuitionStatementHtml, statementFileName } = require('../../../templates/tuitionStatementTemplate');

const DEFAULT_TIMEZONE = 'America/Toronto';
const CONTEXT_TTL_MS = 5 * 60 * 1000;
const PDF_OPTIONS = { format: 'Letter', margin: { top: '0.55in', bottom: '0.6in', left: '0.6in', right: '0.6in' } };
// A Letter page at 96 CSS pixels to the inch, drawn at twice the size for a sharp phone screen.
const PNG_OPTIONS = { width: 816, height: 1056, scale: 2, fullPage: true };

const contexts = new Map();

/**
 * What a statement prints about its school. Never throws: a school with
 * nothing on file prints its name and no logo.
 * @returns {Promise<{ name, address, phone, email, timeZone, logo }>}
 */
async function statementSchool(schoolCode, { db = defaultDb } = {}) {
  const hit = contexts.get(schoolCode);
  if (hit && Date.now() - hit.at < CONTEXT_TTL_MS) return hit.value;

  let value = { name: getSchoolName(schoolCode) || String(schoolCode || ''), address: '', phone: '', email: '', timeZone: DEFAULT_TIMEZONE, logo: null };
  try {
    const school = await loadSchool(db, schoolCode);
    value = {
      name: (school.schoolId && school.info.name) || value.name,
      address: school.info.address || '',
      phone: school.info.phone || '',
      email: school.info.email || '',
      timeZone: school.timezone || DEFAULT_TIMEZONE,
      logo: null,
    };
    const signed = await loadAssets(db, { schoolId: school.schoolId, code: schoolCode });
    if (signed.logo) value.logo = (await inlineAssets({ assets: { logo: signed.logo } })).assets.logo || null;
  } catch (err) {
    logger.warn({ err, school: schoolCode }, 'Tuition statement: could not read the school');
  }
  contexts.set(schoolCode, { value, at: Date.now() });
  return value;
}

/** Forget the cached school details (tests, and after School Settings change nothing waits long). */
function clearSchoolCache() {
  contexts.clear();
}

function htmlFor(snapshot, school, { contactEmail, note }, mode) {
  return tuitionStatementHtml({
    snapshot,
    school,
    logo: school.logo,
    contactEmail,
    note,
    timeZone: school.timeZone,
    mode,
  });
}

/** The statement as a PDF Buffer. */
async function renderStatementPdf(snapshot, school, words) {
  return Buffer.from(await createPDFBuffer(htmlFor(snapshot, school, words, 'pdf'), PDF_OPTIONS));
}

/** A picture of the whole statement (the app shows it; it can't show the PDF inline). */
async function renderStatementPng(snapshot, school, words) {
  return createPNGBuffer(htmlFor(snapshot, school, words, 'png'), PNG_OPTIONS);
}

module.exports = { statementSchool, clearSchoolCache, renderStatementPdf, renderStatementPng, statementFileName, htmlFor };
