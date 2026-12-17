// services/certificates/templates.js
//
// Which design a certificate prints with, and what one print needs.
//
// A print's design, first match wins:
//   1. the template the caller picked for this print
//   2. the template the Student View remembers
//   3. the school's default template
//   4. the built-in design (the school's logo colours in SCHOOL_DESIGNS, else charcoal)
// A template of another school, or a deleted one, is skipped like a missing one.
// Picking 'default' for a print skips the view's own template (2).

const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/certificateTemplates.queries');
const { designFor, normalizeDesign, uploadsOf, PAPERS } = require('./design');
const { loadCertificateContext } = require('./context');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
/** "The school's default, whatever this view remembers." */
const SCHOOL_DEFAULT = 'default';

/** What a preview prints when no real student is given. */
const SAMPLE = Object.freeze({
  viewName: 'Academic Excellence',
  viewDescription: 'Awarded for outstanding achievement this term.',
  student: Object.freeze({ studentName: 'Sample Student', grade: '5', metric: 94.5 }),
});

async function templateById(templateId, school) {
  if (!isUuid(templateId)) return null;
  const { rows } = await db.query(q.selectTemplate, [templateId, school]);
  return rows[0] || null;
}

/**
 * @param {{ school: string, viewTemplateId?: string|null, templateId?: string|null, paper?: string }} p
 * @returns {Promise<{ design: object, template: { templateId, name }|null }>}
 */
async function resolveDesign({ school, viewTemplateId = null, templateId = null, paper } = {}) {
  let row = null;
  try {
    row = (await templateById(templateId, school))
      || (templateId === SCHOOL_DEFAULT ? null : await templateById(viewTemplateId, school));
    if (!row) {
      const { rows } = await db.query(q.selectDefaultTemplate, [school]);
      row = rows[0] || null;
    }
  } catch (err) {
    // A certificate still prints (in the built-in design) when templates can't be read.
    logger.warn({ err }, 'certificates: could not read templates, using the built-in design');
  }
  const paperChoice = PAPERS.includes(paper) ? paper : undefined;
  if (!row) return { design: designFor(school, { paper: paperChoice }), template: null };
  const design = normalizeDesign({ ...row.design, ...(paperChoice ? { paper: paperChoice } : {}) });
  return { design, template: { templateId: row.template_id, name: row.name } };
}

/**
 * What every certificate of one request shares: the school's name, principal
 * and images, the design it prints with and the moment it was issued.
 * @param {{ school: string, certificate_template_id?: string|null }} view
 * @param {{ schoolInfo?: object|null, templateId?: string|null, paper?: string }} [options]
 */
async function certificateSetup(view, { schoolInfo = null, templateId = null, paper } = {}) {
  // The design first: it says which of the school's uploaded pictures to read.
  const resolved = await resolveDesign({ school: view.school, viewTemplateId: view.certificate_template_id, templateId, paper });
  const context = await loadCertificateContext(view.school, { schoolInfo, uploads: uploadsOf(resolved.design) });
  return { ...context, design: resolved.design, template: resolved.template, issuedAt: new Date() };
}

module.exports = { SAMPLE, SCHOOL_DEFAULT, isUuid, resolveDesign, certificateSetup };
