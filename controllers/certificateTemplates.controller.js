/*
  controllers/certificateTemplates.controller.js
  Certificate Templates (/api/certificate-templates, routes/certificateTemplates.routes.js).

  A school's saved certificate designs for Student Views. A design is a closed
  set of choices (services/certificates/design.js): whatever is sent is
  normalized before it is stored, previewed or printed. One template per
  school may be the default; a Student View can remember another
  (PUT /api/student-views/:viewId/certificate-template).

  Every id is the caller's school's: anything else reads as missing (404).
  Bodies are plain JSON (no { status, data } envelope); errors carry
  { status: 'failed', message }.
*/

const crypto = require('crypto');
const multer = require('multer');
const sharp = require('sharp');
const db = require('../config/database');
const supabase = require('../config/supabaseClient');
const logger = require('../logger');
const q = require('../queries/certificateTemplates.queries');
const aiUsage = require('../services/aiUsage');
const { can } = require('../services/access/access');
const certificateTemplate = require('../templates/certificateTemplate');
const { createPDFBuffer, createPNGBuffer } = require('../utils/pdfGenerator');
const { loadCertificateContext, uploadFolder, UPLOADS_BUCKET } = require('../services/certificates/context');
const { toFreeLayout } = require('../services/certificates/layout');
const { suggestColors, dataUriBytes } = require('../services/certificates/colors');
const { suggestDesigns, MAX_PROMPT } = require('../services/certificates/suggest');
const { SAMPLE, resolveDesign } = require('../services/certificates/templates');
const {
  DEFAULT_DESIGN,
  FRAMES,
  LETTERINGS,
  PAPERS,
  HEADERS,
  DATE_POSITIONS,
  DATE_FORMATS,
  NAME_SIZES,
  ORIENTATIONS,
  TEXT_FONTS,
  MAX_ELEMENTS,
  normalizeDesign,
  designFor,
  uploadsOf,
  pageOf,
} = require('../services/certificates/design');

const MAX_NAME = 100;
const MAX_TEMPLATES = 50;
const DUPLICATE_NAME = 'Another certificate template already has that name.';
const DEFAULT_MOVED = 'The default certificate was changed somewhere else at the same moment. Try again.';
// Two saves moving the default at once: the one-default index stops the second.
const conflictMessage = (err) => (err.constraint === 'certificate_templates_one_default' ? DEFAULT_MOVED : DUPLICATE_NAME);
const CERTIFICATE_PDF = { preferCSSPageSize: true, margin: { top: '0', bottom: '0', left: '0', right: '0' } };
// A picture a school uploads for its certificates: a border, a seal, a background.
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_UPLOAD_SIDE = 2400;
const UPLOAD_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const uploadPicture = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: (req, file, cb) => cb(null, UPLOAD_TYPES.includes(file.mimetype)),
}).single('file');

const fail = (res, status, message, extra = {}) => res.status(status).json({ status: 'failed', message, ...extra });
const notFound = (res) => fail(res, 404, 'Template not found');

const toTemplate = (row) => ({
  templateId: row.template_id,
  name: row.name,
  design: normalizeDesign(row.design),
  isDefault: !!row.is_default,
  viewCount: row.view_count ?? 0,
  updatedAt: row.updated_at,
});

function readName(value) {
  if (typeof value !== 'string' || !value.trim()) return { error: 'Give the template a name.' };
  const name = value.replace(/\s+/g, ' ').trim();
  if (name.length > MAX_NAME) return { error: `A template name can be at most ${MAX_NAME} characters.` };
  return { name };
}

const isDesign = (v) => v && typeof v === 'object' && !Array.isArray(v);
const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/**
 * The student and award a preview prints: the caller's (escaped by the
 * template) or the sample. Only what the caller leaves out is the sample's:
 * a real student with no average (`metric: null`) or no grade previews
 * without one, as their certificate will print.
 */
function readSample(body) {
  const s = isDesign(body?.sample) ? body.sample : {};
  const has = (key) => Object.prototype.hasOwnProperty.call(s, key);
  const metric = typeof s.metric === 'number' && Number.isFinite(s.metric) ? Number(s.metric.toFixed(2)) : null;
  return {
    viewName: text(s.viewName, 120) || SAMPLE.viewName,
    viewDescription: has('viewDescription') ? text(s.viewDescription, 600) : SAMPLE.viewDescription,
    student: {
      studentName: text(s.studentName, 120) || SAMPLE.student.studentName,
      grade: has('grade') ? text(String(s.grade ?? ''), 12) : SAMPLE.student.grade,
      metric: has('metric') ? metric : SAMPLE.student.metric,
    },
  };
}

/** The design a preview shows: the one sent, else a saved template, else what the school prints today. */
async function previewDesign(req) {
  const { design, templateId, paper } = req.body ?? {};
  if (isDesign(design)) return normalizeDesign(PAPERS.includes(paper) ? { ...design, paper } : design);
  return (await resolveDesign({ school: req.user.school, templateId, paper })).design;
}

function previewHtml({ design, context, sample, preview = null }) {
  return certificateTemplate({
    design,
    school: context.school,
    assets: context.assets,
    uploads: context.uploads,
    viewName: sample.viewName,
    viewDescription: sample.viewDescription,
    students: [sample.student],
    preview,
  });
}

// ─────────────────────────────────────────────────────────── reads ──

// GET /api/certificate-templates
const listTemplates = async (req, res) => {
  try {
    const { rows } = await db.query(q.listTemplates, [req.user.school]);
    return res.status(200).json({
      templates: rows.map(toTemplate),
      // What prints while the school has no default template of its own.
      builtIn: { design: designFor(req.user.school) },
      canDesign: can(req, 'school_setup'),
    });
  } catch (err) {
    logger.error({ err }, 'Failed to list certificate templates');
    return fail(res, 500, 'Error loading certificate templates');
  }
};

// GET /api/certificate-templates/setup
// What the builder needs before it opens: what the school has on file, two
// colours picked from its logo, and the choices a design is made of.
const getSetup = async (req, res) => {
  try {
    const context = await loadCertificateContext(req.user.school);
    const suggested = await suggestColors(dataUriBytes(context.assets.logo));
    return res.status(200).json({
      school: { name: context.school.name, principal: context.school.principal },
      has: {
        logo: !!context.assets.logo,
        principalSignature: !!context.assets.principalSignature,
        stamp: !!context.assets.stamp,
      },
      suggested,
      defaultDesign: normalizeDesign({
        ...designFor(req.user.school),
        ...(suggested ? { color: suggested.color, ...(suggested.accent ? { accent: suggested.accent } : {}) } : {}),
      }),
      options: {
        frames: FRAMES,
        letterings: LETTERINGS,
        papers: PAPERS,
        headers: HEADERS,
        datePositions: DATE_POSITIONS,
        dateFormats: DATE_FORMATS,
        nameSizes: NAME_SIZES,
        orientations: ORIENTATIONS,
        textFonts: TEXT_FONTS,
        maxElements: MAX_ELEMENTS,
        blanks: ['student', 'grade', 'average', 'award', 'school', 'date'],
      },
      neutral: { color: DEFAULT_DESIGN.color, accent: DEFAULT_DESIGN.accent },
    });
  } catch (err) {
    logger.error({ err }, 'Failed to load the certificate builder setup');
    return fail(res, 500, 'Error loading the certificate builder');
  }
};

// GET /api/certificate-templates/:id
const getTemplate = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectTemplate, [req.params.id, req.user.school]);
    if (rows.length === 0) return notFound(res);
    return res.status(200).json(toTemplate(rows[0]));
  } catch (err) {
    logger.error({ err, templateId: req.params.id }, 'Failed to load certificate template');
    return fail(res, 500, 'Error loading the template');
  }
};

// ──────────────────────────────────────────────────────── previews ──

// POST /api/certificate-templates/preview  { design? | templateId?, paper?, sample? }
// The certificate as a page to show in a frame: fonts come from the web app's
// own copies and images are 1-hour links, so the answer is small.
const preview = async (req, res) => {
  try {
    const design = await previewDesign(req);
    const context = await loadCertificateContext(req.user.school, { inline: false, uploads: uploadsOf(design) });
    const html = previewHtml({ design, context, sample: readSample(req.body), preview: { fontBase: '' } });
    return res.status(200).json({ html, design, page: pageOf(design).px });
  } catch (err) {
    logger.error({ err }, 'Failed to preview a certificate');
    return fail(res, 500, 'Error drawing the preview');
  }
};

// POST /api/certificate-templates/preview.pdf  { design? | templateId?, paper?, sample? }
const previewPdf = async (req, res) => {
  try {
    const design = await previewDesign(req);
    const context = await loadCertificateContext(req.user.school, { uploads: uploadsOf(design) });
    const pdf = await createPDFBuffer(previewHtml({ design, context, sample: readSample(req.body) }), CERTIFICATE_PDF);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="certificate_preview.pdf"');
    return res.send(pdf);
  } catch (err) {
    logger.error({ err }, 'Failed to print a certificate preview');
    return fail(res, 500, 'Error making the preview PDF');
  }
};

// POST /api/certificate-templates/preview.png  { design? | templateId?, paper?, sample? }
// A picture of the certificate, for the app (which can't show the page).
const previewPng = async (req, res) => {
  try {
    const design = await previewDesign(req);
    const context = await loadCertificateContext(req.user.school, { uploads: uploadsOf(design) });
    const png = await createPNGBuffer(previewHtml({ design, context, sample: readSample(req.body) }), pageOf(design).px);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(png);
  } catch (err) {
    logger.error({ err }, 'Failed to draw a certificate picture');
    return fail(res, 500, 'Error drawing the preview');
  }
};

// ────────────────────────────────────────────────────────── writes ──

async function withTransaction(work) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// POST /api/certificate-templates  { name, design, isDefault? }
// The school's first template becomes its default.
const createTemplate = async (req, res) => {
  const { school, userId } = req.user;
  const body = req.body ?? {};
  const named = readName(body.name);
  if (named.error) return fail(res, 400, named.error);
  if (!isDesign(body.design)) return fail(res, 400, 'design is required');
  const design = normalizeDesign(body.design);

  try {
    const created = await withTransaction(async (client) => {
      const { rows: [{ n }] } = await client.query(q.countTemplates, [school]);
      if (n >= MAX_TEMPLATES) return { full: true };
      const makeDefault = n === 0 || body.isDefault === true;
      if (makeDefault) await client.query(q.clearDefault, [school]);
      const { rows } = await client.query(q.insertTemplate, [school, named.name, JSON.stringify(design), makeDefault, userId]);
      return { row: rows[0] };
    });
    if (created.full) return fail(res, 409, `A school can keep up to ${MAX_TEMPLATES} certificate templates. Delete one first.`);
    logger.info({ actor: userId, school, templateId: created.row.template_id }, 'Certificate template created');
    return res.status(201).json(toTemplate(created.row));
  } catch (err) {
    if (err.code === '23505') return fail(res, 409, conflictMessage(err));
    logger.error({ err }, 'Failed to create certificate template');
    return fail(res, 500, 'Error creating the template');
  }
};

// PATCH /api/certificate-templates/:id  { name?, design?, isDefault? }
// Only what the body names changes.
const updateTemplate = async (req, res) => {
  const { school, userId } = req.user;
  const body = req.body ?? {};
  let name = null;
  if (body.name !== undefined) {
    const named = readName(body.name);
    if (named.error) return fail(res, 400, named.error);
    name = named.name;
  }
  if (body.design !== undefined && !isDesign(body.design)) return fail(res, 400, 'design must be an object');
  if (body.isDefault !== undefined && typeof body.isDefault !== 'boolean') return fail(res, 400, 'isDefault must be true or false');
  const design = body.design !== undefined ? JSON.stringify(normalizeDesign(body.design)) : null;

  try {
    const row = await withTransaction(async (client) => {
      const { rows } = await client.query(q.updateTemplate, [req.params.id, school, name, design, userId]);
      if (rows.length === 0) return null;
      if (body.isDefault === true) {
        await client.query(q.clearDefault, [school]);
        return (await client.query(q.setDefault, [req.params.id, school])).rows[0];
      }
      if (body.isDefault === false) return (await client.query(q.unsetDefault, [req.params.id, school])).rows[0];
      return rows[0];
    });
    if (!row) return notFound(res);
    return res.status(200).json(toTemplate(row));
  } catch (err) {
    if (err.code === '23505') return fail(res, 409, conflictMessage(err));
    logger.error({ err, templateId: req.params.id }, 'Failed to update certificate template');
    return fail(res, 500, 'Error saving the template');
  }
};

// DELETE /api/certificate-templates/:id
// Views that printed with it go back to the school's default.
const deleteTemplate = async (req, res) => {
  const { school, userId } = req.user;
  try {
    const { rows } = await db.query(q.deleteTemplate, [req.params.id, school]);
    if (rows.length === 0) return notFound(res);
    logger.info({ actor: userId, school, templateId: req.params.id }, 'Certificate template deleted');
    return res.status(200).json({ deleted: true, templateId: req.params.id });
  } catch (err) {
    logger.error({ err, templateId: req.params.id }, 'Failed to delete certificate template');
    return fail(res, 500, 'Error deleting the template');
  }
};

// ───────────────────────────────────────────────────── free layout ──

// POST /api/certificate-templates/free-layout  { design }
// The design as loose pieces, laid out to match what it prints now. Nothing
// is saved: the builder shows it and the person saves when they are happy.
const freeLayout = async (req, res) => {
  if (!isDesign(req.body?.design)) return fail(res, 400, 'design is required');
  try {
    const design = normalizeDesign(req.body.design);
    if (design.layout) return res.status(200).json({ design });
    const context = await loadCertificateContext(req.user.school, { inline: false });
    return res.status(200).json({
      design: toFreeLayout(design, {
        hasLogo: !!context.assets.logo,
        hasSignature: !!context.assets.principalSignature,
        hasStamp: !!context.assets.stamp,
      }),
    });
  } catch (err) {
    logger.error({ err }, 'Failed to make a free layout');
    return fail(res, 500, 'Error switching to free layout');
  }
};

// POST /api/certificate-templates/uploads  (multipart: file)
// A picture of the school's own for a free layout. It is redrawn as WebP (so
// only a real picture is ever kept, at a size that prints well) under the
// school's own folder; the answer is the path a picture piece carries.
const upload = (req, res) => {
  uploadPicture(req, res, async (uploadError) => {
    if (uploadError) {
      const tooBig = uploadError.code === 'LIMIT_FILE_SIZE';
      return fail(res, 400, tooBig ? 'That picture is over 8 MB. Choose a smaller one.' : 'The picture could not be read.');
    }
    if (!req.file) return fail(res, 400, 'Choose a PNG, JPEG or WebP picture.');
    const { school, userId } = req.user;
    try {
      let picture;
      try {
        picture = await sharp(req.file.buffer)
          .rotate()
          .resize({ width: MAX_UPLOAD_SIDE, height: MAX_UPLOAD_SIDE, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 90 })
          .toBuffer();
      } catch (err) {
        return fail(res, 400, 'That file is not a picture we can read. Choose a PNG, JPEG or WebP.');
      }
      const path = `${uploadFolder(school)}${crypto.randomUUID()}.webp`;
      const { error } = await supabase.storage.from(UPLOADS_BUCKET).upload(path, picture, { contentType: 'image/webp', upsert: false });
      if (error) throw new Error(error.message || 'Upload to storage failed');
      logger.info({ actor: userId, school, path, bytes: picture.length }, 'Certificate picture uploaded');
      return res.status(201).json({ path });
    } catch (err) {
      logger.error({ err }, 'Failed to upload a certificate picture');
      return fail(res, 500, 'The picture could not be saved. Try again.');
    }
  });
};

// ─────────────────────────────────────────────────────────────── AI ──

// POST /api/certificate-templates/suggest  { prompt, design? }
// Three designs for the occasion described, built on `design` (the one the
// builder has open) so they keep the school's colours, paper and signers.
const suggest = async (req, res) => {
  const { school, userId } = req.user;
  const prompt = text(req.body?.prompt, MAX_PROMPT);
  if (prompt.length < 3) return fail(res, 400, 'Describe the certificate in a few words.');
  const base = isDesign(req.body?.design) ? normalizeDesign(req.body.design) : designFor(school);

  try {
    const verdict = await aiUsage.start({ school, userId, feature: 'certificate_design' });
    if (!verdict.ok) return fail(res, 429, verdict.message, { code: verdict.code });

    const context = await loadCertificateContext(school, { inline: false });
    const result = await suggestDesigns({ prompt, schoolName: context.school.name, base });
    if (result.unavailable) return fail(res, 503, 'Designing with AI is not available right now.');
    if (result.usage) {
      await aiUsage.record({
        school,
        userId,
        feature: 'certificate_design',
        inputTokens: result.usage.prompt_tokens,
        cachedInputTokens: result.usage.prompt_tokens_details?.cached_tokens,
        outputTokens: result.usage.completion_tokens,
      });
    }
    if (result.designs.length === 0) return fail(res, 502, 'No designs came back. Try describing it another way.');
    return res.status(200).json({ designs: result.designs });
  } catch (err) {
    logger.error({ err }, 'Failed to suggest certificate designs');
    return fail(res, 502, 'The designs could not be made. Try again in a moment.');
  }
};

module.exports = {
  listTemplates,
  getSetup,
  getTemplate,
  preview,
  previewPdf,
  previewPng,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  freeLayout,
  upload,
  suggest,
};
