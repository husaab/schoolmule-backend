const db = require('../config/database');
const registrationQueries = require('../queries/registration.queries');
const statusQueries = require('../queries/registrationStatus.queries');
const googleSheetsQueries = require('../queries/googleSheets.queries');
const logger = require('../logger');
const { formCreatorFilter } = require('../middleware/requireFormAccess');
const supabase = require('../config/supabaseClient');
const multer = require('multer');
const path = require('path');
const ExcelJS = require('exceljs');
const {
  buildSubmissionsQuery,
  SUBMISSION_SELECT,
  parseSorts,
  parseFieldFilters,
  parseImportState,
  parsePaymentState,
} = require('../services/submissionFilters');
const { can } = require('../services/access/access');
const chargeQueries = require('../queries/charges.queries');
const charges = require('../services/payments/charges');
const { normalizePaymentConfig, staffPaymentConfig, PaymentFieldError, formatCents } = require('../services/payments/paymentField');
const { paidWith } = require('../services/payments/emails');
const taxSettings = require('../services/payments/taxSettings');
const officePayments = require('../services/payments/officePayments');
const formFileQueries = require('../queries/formFiles.queries');
const formFilesCleanup = require('../services/forms/cleanup');
const {
  SERVER_WRITTEN, FIXED_TYPES, readTicks, ticksGiven, answersForClient, answerText, answerCell, csvSafe, changedSinceSigning,
} = require('../services/forms/answers');

// ─── Helpers ──────────────────────────────────────────────────────────

// Link names a form can't have: the school's shop lives at /<school>/shop.
const RESERVED_SLUGS = new Set(['shop']);
const RESERVED_SLUG_MESSAGE = 'That link name is used by the school shop. Choose another.';

function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function toCamelForm(row) {
  return {
    formId: row.form_id,
    school: row.school,
    title: row.title,
    slug: row.slug,
    description: row.description,
    bannerImagePath: row.banner_image_path,
    status: row.status,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
    closedAt: row.closed_at,
    newSubmissionsCount: parseInt(row.new_submissions_count || '0', 10),
    fields: row.fields || [],
  };
}

// The payment on a response, as staff see it. A waived fee reads "settled"
// to anyone without `finance` (services/payments/charges.visibleStatus).
function toSubmissionPayment(payment, finance) {
  if (!payment) return null;
  return { ...payment, status: charges.visibleStatus(payment.status, finance) };
}

const PAYMENT_LABELS = {
  unpaid: 'Unpaid', partially_paid: 'Part paid', paid: 'Paid', partially_refunded: 'Part refunded',
  refunded: 'Refunded', waived: 'Waived', settled: 'Settled',
};

// A signature as staff see it: who, how, when, and what was changed since.
const toSignature = (answers) => ({ signedAnswers, ...sig }) => ({ ...sig, changedAnswers: changedSinceSigning(signedAnswers, answers) });

function toCamelSubmission(row, { finance = false } = {}) {
  // Answers are sent as text, a tick list's options beside them in `choices`.
  const { answers, choices } = answersForClient(row.answers);
  return {
    submissionId: row.submission_id,
    formId: row.form_id,
    school: row.school,
    answers,
    choices,
    files: row.files || [],
    signatures: (row.signatures || []).map(toSignature(row.answers)),
    answersEditedAt: row.answers_edited_at || null,
    answersEditedByName: row.answers_edited_by_name || null,
    submittedAt: row.submitted_at,
    ipAddress: row.ip_address,
    status: row.status,
    // Import provenance — null until this submission has been imported as a
    // student. `status` deliberately stays a human workflow field (new /
    // reviewed / archived) and is not overloaded to mean "imported".
    importedStudentId: row.imported_student_id || null,
    importedAt: row.imported_at || null,
    importedBy: row.imported_by || null,
    importedStudentName: row.imported_student_name || null,
    // The child a signed-in parent picked on the form (or the office linked later).
    studentId: row.student_id || null,
    studentName: row.linked_student?.name || null,
    studentGrade: row.linked_student?.grade || null,
    // Set when the office entered the response for the family (a payment for a student who never sent the form).
    enteredByName: row.entered_by_name || null,
    payment: toSubmissionPayment(row.payment, finance),
  };
}

/** A field as staff read it: a payment field's items carry their tax rate (`tax`). */
const staffField = (rates) => (field) => (field.fieldType === 'payment' && field.payment
  ? { ...field, payment: staffPaymentConfig(field.payment, rates) }
  : field);

const isFinance = (req) => can(req, 'finance');

// Multer config for banner upload
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Invalid file type. Only JPEG, PNG, GIF, and WebP are allowed.'));
  },
});

// ─── Forms CRUD ───────────────────────────────────────────────────────

const getForms = async (req, res) => {
  try {
    const school = req.user.school;
    // Every form of the school with `forms`, otherwise the caller's own (D8).
    const { rows } = await db.query(registrationQueries.selectFormsBySchool, [school, formCreatorFilter(req)]);
    return res.status(200).json({
      status: 'success',
      data: rows.map(toCamelForm),
    });
  } catch (error) {
    logger.error({ err: error }, 'Error fetching registration forms');
    return res.status(500).json({ status: 'failed', message: 'Error fetching forms' });
  }
};

const getForm = async (req, res) => {
  try {
    const { formId } = req.params;
    const school = req.user.school;
    const { rows } = await db.query(registrationQueries.selectFormWithFields, [formId, school]);
    if (rows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Form not found' });
    }
    const form = toCamelForm(rows[0]);
    if (form.fields.some((f) => f.fieldType === 'payment')) form.fields = form.fields.map(staffField(await taxSettings.ratesById(school)));
    return res.status(200).json({ status: 'success', data: form });
  } catch (error) {
    logger.error({ err: error }, 'Error fetching registration form');
    return res.status(500).json({ status: 'failed', message: 'Error fetching form' });
  }
};

const createForm = async (req, res) => {
  try {
    const school = req.user.school;
    const userId = req.user.userId;
    const { title, description } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ status: 'failed', message: 'Title is required' });
    }

    // Generate slug and ensure uniqueness
    let slug = slugify(title);
    const nilUUID = '00000000-0000-0000-0000-000000000000';
    const { rows: existing } = await db.query(registrationQueries.checkSlugExists, [school, slug, nilUUID]);
    // A reserved name is treated as taken.
    if (existing.length > 0 || RESERVED_SLUGS.has(slug)) {
      slug = `${slug}-${Date.now()}`;
    }

    const { rows } = await db.query(registrationQueries.insertForm, [
      school, title.trim(), slug, description || null, userId,
    ]);

    return res.status(201).json({ status: 'success', data: toCamelForm(rows[0]) });
  } catch (error) {
    logger.error({ err: error }, 'Error creating registration form');
    return res.status(500).json({ status: 'failed', message: 'Error creating form' });
  }
};

const updateForm = async (req, res) => {
  try {
    const { formId } = req.params;
    const school = req.user.school;
    const { title, description, slug: customSlug } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ status: 'failed', message: 'Title is required' });
    }

    // Use custom slug if provided, otherwise generate from title
    let slug = customSlug ? slugify(customSlug) : slugify(title);
    if (!slug) {
      return res.status(400).json({ status: 'failed', message: 'Slug cannot be empty' });
    }

    if (RESERVED_SLUGS.has(slug)) {
      return res.status(409).json({ status: 'failed', code: 'SLUG_RESERVED', message: RESERVED_SLUG_MESSAGE });
    }

    // Ensure uniqueness (excluding current form)
    const { rows: existing } = await db.query(registrationQueries.checkSlugExists, [school, slug, formId]);
    if (existing.length > 0) {
      return res.status(409).json({ status: 'failed', message: `The URL slug "${slug}" is already in use by another form` });
    }

    const { rows } = await db.query(registrationQueries.updateForm, [
      title.trim(), slug, description || null, formId, school,
    ]);

    if (rows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Form not found' });
    }

    return res.status(200).json({ status: 'success', data: toCamelForm(rows[0]) });
  } catch (error) {
    logger.error({ err: error }, 'Error updating registration form');
    return res.status(500).json({ status: 'failed', message: 'Error updating form' });
  }
};

/**
 * Why a form with a payment field can't be published yet, or null. The family
 * needs an email field (for the receipt), and a way to pay: card payments on,
 * or paying at the office allowed.
 */
async function paymentPublishProblem(formId, school) {
  const { rows: fields } = await db.query(registrationQueries.selectFieldsByFormId, [formId]);
  const payment = fields.find((f) => f.field_type === 'payment');
  if (!payment) return null;
  if (!fields.some((f) => f.field_type === 'email')) {
    return 'Add an Email field before publishing: the receipt for the payment is sent there.';
  }
  if (!payment.payment_config?.allowOffline) {
    const { online } = await charges.availability(school);
    if (!online) {
      return 'Card payments aren’t switched on for your school. Connect Stripe in Finance → Payments, or allow paying at the office in the payment field.';
    }
  }
  return null;
}

const updateFormStatus = async (req, res) => {
  try {
    const { formId } = req.params;
    const school = req.user.school;
    const { status: newStatus } = req.body;

    const validStatuses = ['draft', 'published', 'closed'];
    if (!validStatuses.includes(newStatus)) {
      return res.status(400).json({ status: 'failed', message: 'Invalid status' });
    }

    // Check current form exists (use a simple query to avoid subquery issues)
    const { rows: current } = await db.query(
      'SELECT form_id, status FROM registration_forms WHERE form_id = $1 AND school = $2',
      [formId, school]
    );
    if (current.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Form not found' });
    }

    // Enforce valid transitions
    const currentStatus = current[0].status;
    const validTransitions = {
      draft: ['published'],
      published: ['closed'],
      closed: ['draft'],
    };

    if (!validTransitions[currentStatus]?.includes(newStatus)) {
      return res.status(400).json({
        status: 'failed',
        message: `Cannot change status from '${currentStatus}' to '${newStatus}'`,
      });
    }

    if (newStatus === 'published') {
      const problem = await paymentPublishProblem(formId, school);
      if (problem) return res.status(400).json({ status: 'failed', code: 'PAYMENT_NOT_READY', message: problem });
    }

    const { rows } = await db.query(registrationQueries.updateFormStatus, [newStatus, formId, school, newStatus, newStatus]);
    if (rows.length === 0) {
      return res.status(500).json({ status: 'failed', message: 'Status update failed unexpectedly' });
    }

    return res.status(200).json({ status: 'success', data: toCamelForm(rows[0]) });
  } catch (error) {
    logger.error({ err: error }, 'Error updating form status');
    return res.status(500).json({ status: 'failed', message: error.message || 'Error updating form status' });
  }
};

const deleteForm = async (req, res) => {
  try {
    const { formId } = req.params;
    const school = req.user.school;

    // Money was asked for through this form: its record has to stay.
    const { rows: [paid] } = await db.query(chargeQueries.countChargesForForm, [formId]);
    if (paid && paid.n > 0) {
      return res.status(409).json({
        status: 'failed',
        code: 'FORM_HAS_PAYMENTS',
        message: 'This form has payments, so it can’t be deleted. Close it instead.',
      });
    }

    const { rows } = await db.query(registrationQueries.deleteForm, [formId, school]);
    if (rows.length === 0) {
      return res.status(400).json({
        status: 'failed',
        message: 'Form not found or cannot delete (only draft forms can be deleted)',
      });
    }

    // Clean up banner image from storage if it exists
    if (rows[0].banner_image_path) {
      await supabase.storage.from('registration-forms').remove([rows[0].banner_image_path]);
    }
    // The families' files went into the deletion queue with their rows.
    await formFilesCleanup.drainSoon();

    return res.status(200).json({ status: 'success', message: 'Form deleted successfully' });
  } catch (error) {
    logger.error({ err: error }, 'Error deleting registration form');
    return res.status(500).json({ status: 'failed', message: 'Error deleting form' });
  }
};

// ─── Banner Upload ──────────────────────────────────────────────────

const uploadBanner = async (req, res) => {
  try {
    const { formId } = req.params;
    const school = req.user.school;
    const file = req.file;

    if (!file) {
      return res.status(400).json({ status: 'failed', message: 'No file provided' });
    }

    // Verify form exists and belongs to this school
    const { rows: formRows } = await db.query(registrationQueries.selectFormById, [formId, school]);
    if (formRows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Form not found' });
    }

    // Delete old banner if exists
    if (formRows[0].banner_image_path) {
      await supabase.storage.from('registration-forms').remove([formRows[0].banner_image_path]);
    }

    const schoolFolder = school.replace(/\s+/g, '').toUpperCase();
    const ext = path.extname(file.originalname);
    const fileName = `${schoolFolder}/${formId}/banner${ext}`;

    const { error } = await supabase.storage
      .from('registration-forms')
      .upload(fileName, file.buffer, { contentType: file.mimetype, upsert: true });

    if (error) {
      logger.error({ err: error }, 'Supabase banner upload error');
      throw new Error('Upload to storage failed');
    }

    const { rows } = await db.query(registrationQueries.updateFormBanner, [fileName, formId, school]);
    return res.status(200).json({
      status: 'success',
      message: 'Banner uploaded successfully',
      data: toCamelForm(rows[0]),
    });
  } catch (error) {
    logger.error({ err: error }, 'Error uploading banner');
    return res.status(500).json({ status: 'failed', message: 'Error uploading banner' });
  }
};

const deleteBanner = async (req, res) => {
  try {
    const { formId } = req.params;
    const school = req.user.school;

    const { rows: formRows } = await db.query(registrationQueries.selectFormById, [formId, school]);
    if (formRows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Form not found' });
    }

    if (formRows[0].banner_image_path) {
      await supabase.storage.from('registration-forms').remove([formRows[0].banner_image_path]);
    }

    const { rows } = await db.query(registrationQueries.updateFormBanner, [null, formId, school]);
    return res.status(200).json({ status: 'success', data: toCamelForm(rows[0]) });
  } catch (error) {
    logger.error({ err: error }, 'Error deleting banner');
    return res.status(500).json({ status: 'failed', message: 'Error deleting banner' });
  }
};

// ─── Fields Bulk Upsert ─────────────────────────────────────────────

const upsertFields = async (req, res) => {
  const client = await db.connect();
  try {
    const { formId } = req.params;
    const school = req.user.school;
    const { fields } = req.body;

    if (!Array.isArray(fields)) {
      return res.status(400).json({ status: 'failed', message: 'Fields must be an array' });
    }

    // Verify form exists and belongs to this school
    const { rows: formRows } = await client.query(registrationQueries.selectFormById, [formId, school]);
    if (formRows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Form not found' });
    }

    await client.query('BEGIN');

    // Fetch existing field IDs so we know which to update vs insert
    const { rows: existingFields } = await client.query(registrationQueries.selectFieldsByFormId, [formId]);
    const existingIds = new Set(existingFields.map(f => f.field_id));
    // A payment item may name one of the school's live tax rates, or keep a
    // removed one this form's payment field already had.
    const rates = await taxSettings.ratesById(school, client);
    const keepArchived = existingFields
      .filter((f) => f.field_type === 'payment')
      .flatMap((f) => (f.payment_config?.items || []).map((item) => item.taxRateId).filter(Boolean));

    const validTypes = ['text', 'email', 'phone', 'date', 'select', 'radio', 'textarea', 'payment', 'file', 'checkbox', 'signature'];
    const existingById = new Map(existingFields.map((f) => [f.field_id, f]));
    const incomingIds = new Set();

    if (fields.filter((f) => f && f.fieldType === 'payment').length > 1) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'failed', message: 'A form can have one payment field. Put every item in it.' });
    }

    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (!f.fieldType || !validTypes.includes(f.fieldType)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'failed', message: `Invalid field type: ${f.fieldType}` });
      }
      if (!f.label || !f.label.trim()) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'failed', message: 'Field label is required' });
      }
      const existing = f.fieldId ? existingById.get(f.fieldId) : null;
      if (existing && existing.field_type !== f.fieldType && (FIXED_TYPES.has(existing.field_type) || FIXED_TYPES.has(f.fieldType))) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'failed', message: `"${f.label.trim()}" can’t change its type. Delete it and add a new question.` });
      }
      if (f.fieldType === 'checkbox') {
        // No options: one box. Otherwise a list, each option once.
        const options = [...new Set((Array.isArray(f.options) ? f.options : []).map((o) => String(o).trim()).filter(Boolean))];
        f.options = options.length > 0 ? options : null;
      }
      // An app version from before instructions existed doesn't send them: keep what is there.
      const helpText = f.helpText === undefined ? existing?.help_text ?? null : String(f.helpText || '').trim().slice(0, 5000) || null;
      // A payment field's price list is checked and tidied here; it has no
      // options, and whether it must be paid comes from its required items.
      let paymentConfig = null;
      if (f.fieldType === 'payment') {
        try {
          paymentConfig = normalizePaymentConfig(f.payment, { rates, keepArchived });
        } catch (error) {
          await client.query('ROLLBACK');
          if (error instanceof PaymentFieldError) return res.status(400).json({ status: 'failed', message: error.message });
          throw error;
        }
        f.options = null;
        f.isRequired = false;
      }

      if (f.fieldId && existingIds.has(f.fieldId)) {
        // Update existing field — preserves the UUID
        await client.query(registrationQueries.updateField, [
          f.fieldType,
          f.label.trim(),
          f.placeholder || null,
          f.isRequired || false,
          f.options ? JSON.stringify(f.options) : null,
          i,
          f.fieldId,
          formId,
          paymentConfig ? JSON.stringify(paymentConfig) : null,
          helpText,
        ]);
        incomingIds.add(f.fieldId);
      } else {
        // Insert new field — gets a new UUID
        await client.query(registrationQueries.insertField, [
          formId,
          f.fieldType,
          f.label.trim(),
          f.placeholder || null,
          f.isRequired || false,
          f.options ? JSON.stringify(f.options) : null,
          i,
          paymentConfig ? JSON.stringify(paymentConfig) : null,
          helpText,
        ]);
      }
    }

    // Delete fields that were removed by the admin
    const removedIds = existingFields
      .map(f => f.field_id)
      .filter(id => !incomingIds.has(id));
    if (removedIds.length > 0) {
      await client.query(registrationQueries.deleteFieldsByIds, [formId, removedIds]);
    }

    await client.query('COMMIT');

    // Return updated fields
    const { rows: updatedFields } = await client.query(registrationQueries.selectFieldsByFormId, [formId]);
    return res.status(200).json({
      status: 'success',
      data: updatedFields.map(ff => ({
        fieldId: ff.field_id,
        fieldType: ff.field_type,
        label: ff.label,
        placeholder: ff.placeholder,
        helpText: ff.help_text,
        isRequired: ff.is_required,
        options: ff.options,
        payment: ff.field_type === 'payment' && ff.payment_config ? staffPaymentConfig(ff.payment_config, rates) : ff.payment_config,
        sortOrder: ff.sort_order,
      })),
    });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error({ err: error }, 'Error upserting fields');
    return res.status(500).json({ status: 'failed', message: 'Error saving fields' });
  } finally {
    client.release();
  }
};


// Queues a Google Sheets refresh for a form. Best-effort by design: a sheet
// that briefly lags is far better than an admin action failing because Google
// or the outbox is unavailable. The enqueue is a no-op for unlinked forms and
// coalesces when a job is already pending.
async function queueSheetSync(formId) {
  try {
    await db.query(googleSheetsQueries.enqueueJob, [formId]);
  } catch (error) {
    logger.warn({ err: error, formId }, 'Could not queue sheet sync');
  }
}

// ─── Submissions ────────────────────────────────────────────────────

const getSubmissions = async (req, res) => {
  try {
    const { formId } = req.params;
    const school = req.user.school;
    const {
      status: filterStatus,
      dateFrom,
      dateTo,
      page = 1,
      limit = 25,
    } = req.query;
    const sorts = parseSorts(req.query);
    const fieldFilters = parseFieldFilters(req.query);
    const importState = parseImportState(req.query);
    const paymentState = parsePaymentState(req.query);

    // Verify form belongs to school
    const { rows: formRows } = await db.query(registrationQueries.selectFormById, [formId, school]);
    if (formRows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Form not found' });
    }

    // Load the form's fields so we can validate sortFieldId and look up
    // the field type/options for natural ordering.
    const { rows: fields } = await db.query(registrationQueries.selectFieldsByFormId, [formId]);

    const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);

    const { whereClause, orderClause, params, countParams, nextParamIndex } =
      buildSubmissionsQuery(formId, fields, {
        status: filterStatus,
        dateFrom,
        dateTo,
        fieldFilters,
        importState,
        paymentState,
      }, sorts);

    const sql = `
      SELECT ${SUBMISSION_SELECT}
      FROM registration_form_submissions
      WHERE ${whereClause}
      ORDER BY ${orderClause}
      LIMIT $${nextParamIndex} OFFSET $${nextParamIndex + 1}
    `;

    const { rows } = await db.query(sql, [...params, parseInt(limit, 10), offset]);

    // Count uses the same WHERE so pagination.total reflects field filters.
    const countSql = `SELECT COUNT(*) FROM registration_form_submissions WHERE ${whereClause}`;
    const { rows: countRows } = await db.query(countSql, countParams);

    return res.status(200).json({
      status: 'success',
      data: rows.map((row) => toCamelSubmission(row, { finance: isFinance(req) })),
      pagination: {
        total: parseInt(countRows[0].count, 10),
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
      },
    });
  } catch (error) {
    logger.error({ err: error }, 'Error fetching submissions');
    return res.status(500).json({ status: 'failed', message: 'Error fetching submissions' });
  }
};

const getSubmission = async (req, res) => {
  try {
    const { submissionId } = req.params;
    const school = req.user.school;
    const { rows } = await db.query(registrationQueries.selectSubmissionById, [submissionId, school]);
    if (rows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Submission not found' });
    }
    const data = toCamelSubmission(rows[0], { finance: isFinance(req) });
    if (data.signatures.length > 0) {
      // One open response also gets the drawing and the wording that was signed.
      const { rows: records } = await db.query(formFileQueries.selectSignatureRecords, [submissionId, school]);
      const byId = new Map(records.map((r) => [r.signature_id, r]));
      data.signatures = data.signatures.map((s) => ({
        ...s, drawing: byId.get(s.signatureId)?.drawing ?? null, wording: byId.get(s.signatureId)?.wording ?? null,
      }));
    }
    return res.status(200).json({ status: 'success', data });
  } catch (error) {
    logger.error({ err: error }, 'Error fetching submission');
    return res.status(500).json({ status: 'failed', message: 'Error fetching submission' });
  }
};

const updateSubmission = async (req, res) => {
  try {
    const { submissionId } = req.params;
    const { status } = req.body;

    // Statuses are per-school and user-editable, so the valid set comes from
    // the school's vocabulary rather than a hardcoded list.
    const { rows: known } = await db.query(
      statusQueries.selectStatusByKey, [req.user.school, status],
    );
    if (known.length === 0) {
      return res.status(400).json({ status: 'failed', message: 'Invalid status' });
    }
    const { rows } = await db.query(registrationQueries.updateSubmissionStatus, [status, submissionId, req.user.school]);
    if (rows.length > 0) await queueSheetSync(rows[0].form_id);
    if (rows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Submission not found' });
    }
    // Read back with its payment, so the row the page swaps in still shows it.
    const { rows: fresh } = await db.query(registrationQueries.selectSubmissionById, [submissionId, req.user.school]);
    return res.status(200).json({ status: 'success', data: toCamelSubmission(fresh[0] || rows[0], { finance: isFinance(req) }) });
  } catch (error) {
    logger.error({ err: error }, 'Error updating submission');
    return res.status(500).json({ status: 'failed', message: 'Error updating submission' });
  }
};

const updateSubmissionAnswers = async (req, res) => {
  try {
    const { submissionId } = req.params;
    const { answers } = req.body;
    const school = req.user.school;

    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      return res.status(400).json({ status: 'failed', message: 'Answers must be an object' });
    }

    // Look up the submission (and confirm it exists) to get its form_id.
    const { rows: subRows } = await db.query(registrationQueries.selectSubmissionById, [submissionId, school]);
    if (subRows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Submission not found' });
    }

    // Fetch the form's fields to validate against.
    const { rows: fields } = await db.query(registrationQueries.selectFieldsByFormId, [subRows[0].form_id]);
    const fieldMap = new Map(fields.map(f => [f.field_id, f]));

    // Validate required fields, allowed options, and strip unknown keys —
    // mirrors the public submit handler in registrationPublic.controller.js.
    const missingFields = [];
    const stored = subRows[0].answers || {};
    const ticks = {};
    for (const field of fields) {
      // Files and signatures are the family's: staff neither add nor change them.
      if (field.field_type === 'file' || field.field_type === 'signature') continue;
      if (field.field_type === 'checkbox') {
        const read = readTicks(field, answers[field.field_id], stored[field.field_id]);
        if (read.error) return res.status(400).json({ status: 'failed', message: read.error });
        ticks[field.field_id] = read.value;
        if (field.is_required && !ticksGiven(field, read.value)) missingFields.push(field.label);
        continue;
      }
      if (field.is_required) {
        const answer = answers[field.field_id];
        if (answer === undefined || answer === null || String(answer).trim() === '') {
          missingFields.push(field.label);
        }
      }
    }
    if (missingFields.length > 0) {
      return res.status(400).json({
        status: 'failed',
        message: `Missing required fields: ${missingFields.join(', ')}`,
      });
    }

    const sanitizedAnswers = {};
    // The payment's, files' and signature's answers are written by the server; they are never edited here.
    for (const field of fields) {
      if (SERVER_WRITTEN.has(field.field_type) && stored[field.field_id] !== undefined) {
        sanitizedAnswers[field.field_id] = stored[field.field_id];
      }
    }
    // On a signed response, answers to questions since taken off the form stay: they were signed too.
    if (subRows[0].signatures) {
      for (const [id, value] of Object.entries(stored)) {
        if (!fieldMap.has(id)) sanitizedAnswers[id] = value;
      }
    }
    for (const [id, value] of Object.entries(ticks)) {
      if (value.length > 0) sanitizedAnswers[id] = value;
    }
    for (const [key, value] of Object.entries(answers)) {
      const field = fieldMap.get(key);
      if (!field) continue; // ignore unknown field IDs
      if (SERVER_WRITTEN.has(field.field_type) || field.field_type === 'checkbox') continue;

      const cleaned = String(value)
        .replace(/<[^>]*>/g, '') // strip HTML tags
        .trim()
        .slice(0, 5000); // max 5000 chars per answer

      // For select/radio fields, only accept values within the field's options
      // (empty string allowed for optional fields that were cleared).
      if ((field.field_type === 'select' || field.field_type === 'radio') && cleaned !== '') {
        const options = Array.isArray(field.options) ? field.options : [];
        if (!options.includes(cleaned)) {
          return res.status(400).json({
            status: 'failed',
            message: `Invalid value for "${field.label}"`,
          });
        }
      }

      sanitizedAnswers[key] = cleaned;
    }

    // Save pressed with nothing changed is not an edit.
    const ids = new Set([...Object.keys(stored), ...Object.keys(sanitizedAnswers)]);
    if ([...ids].every((id) => answerText(stored[id]) === answerText(sanitizedAnswers[id]))) {
      return res.status(200).json({ status: 'success', data: toCamelSubmission(subRows[0], { finance: isFinance(req) }) });
    }

    const { rows } = await db.query(registrationQueries.updateSubmissionAnswers, [
      JSON.stringify(sanitizedAnswers),
      submissionId,
      school,
      req.user.userId,
    ]);
    if (rows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Submission not found' });
    }
    await queueSheetSync(rows[0].form_id);
    const { rows: fresh } = await db.query(registrationQueries.selectSubmissionById, [submissionId, school]);
    return res.status(200).json({ status: 'success', data: toCamelSubmission(fresh[0] || rows[0], { finance: isFinance(req) }) });
  } catch (error) {
    logger.error({ err: error }, 'Error updating submission answers');
    return res.status(500).json({ status: 'failed', message: 'Error updating submission answers' });
  }
};

const deleteSubmission = async (req, res) => {
  try {
    const { submissionId } = req.params;
    // A response whose payment has any history (paid, recorded, waived,
    // refunded) is a financial record and stays. An unpaid one with no
    // history goes, with its charge.
    const { rows: [charge] } = await db.query(chargeQueries.selectChargeForSubmission, [submissionId]);
    if (charge) {
      const { rows: [count] } = await db.query(chargeQueries.countPayments, [charge.charge_id]);
      if (count.n > 0 || charge.school !== req.user.school) {
        return res.status(409).json({
          status: 'failed',
          code: 'SUBMISSION_HAS_PAYMENT',
          message: 'This response has a payment recorded, so it can’t be deleted. Refund or remove the payment first, or change its status instead.',
        });
      }
      await db.query(chargeQueries.deleteCharge, [charge.charge_id]);
    }
    const { rows } = await db.query(registrationQueries.deleteSubmission, [submissionId, req.user.school]);
    if (rows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Submission not found' });
    }
    // The row stays in the sheet; the reconciler marks it (deleted) so the
    // school's notes on that family are not destroyed.
    await queueSheetSync(rows[0].form_id);
    await formFilesCleanup.drainSoon();
    return res.status(200).json({ status: 'success', message: 'Submission deleted' });
  } catch (error) {
    logger.error({ err: error }, 'Error deleting submission');
    return res.status(500).json({ status: 'failed', message: 'Error deleting submission' });
  }
};

// ─── CSV Export ─────────────────────────────────────────────────────

const exportSubmissions = async (req, res) => {
  try {
    const { formId } = req.params;
    const school = req.user.school;
    const { status: filterStatus, dateFrom, dateTo } = req.query;
    const sorts = parseSorts(req.query);
    const fieldFilters = parseFieldFilters(req.query);
    const importState = parseImportState(req.query);
    const paymentState = parsePaymentState(req.query);

    // Verify form belongs to school
    const { rows: formRows } = await db.query(registrationQueries.selectFormById, [formId, school]);
    if (formRows.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'Form not found' });
    }

    // Get field definitions for column headers
    const { rows: fields } = await db.query(registrationQueries.selectFieldsByFormId, [formId]);

    // Explicit sort wins; otherwise Grade ASC, Name ASC.
    const { whereClause, orderClause, params } = buildSubmissionsQuery(
      formId,
      fields,
      { status: filterStatus, dateFrom, dateTo, fieldFilters, importState, paymentState },
      sorts,
      true, // useExportDefault — multi-column Grade+Name when no explicit sort
    );

    const sql = `
      SELECT ${SUBMISSION_SELECT}
      FROM registration_form_submissions
      WHERE ${whereClause}
      ORDER BY ${orderClause}
    `;

    const { rows: submissions } = await db.query(sql, params);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Submissions');

    // Build headers. A form that asks for payment gets the payment's columns too,
    // and who entered a response when the office did it for the family.
    const hasPayment = fields.some((f) => f.field_type === 'payment');
    const hasOffice = hasPayment || submissions.some((sub) => sub.entered_by);
    const finance = isFinance(req);
    const headers = ['Submission Date', 'Status'];
    fields.forEach(f => headers.push(f.label));
    if (hasPayment) headers.push('Payment', 'Amount', 'Paid', 'Refunded', 'Paid with');
    if (hasOffice) headers.push('Entered by');
    sheet.addRow(headers);

    // Style header row
    sheet.getRow(1).font = { bold: true };

    // Build data rows
    submissions.forEach(sub => {
      const row = [
        new Date(sub.submitted_at).toLocaleString('en-CA', { timeZone: 'America/Toronto' }),
        sub.status,
      ];
      fields.forEach(f => {
        const cell = answerCell(f, sub);
        row.push(f.field_type === 'file' || f.field_type === 'signature' ? csvSafe(cell) : cell);
      });
      if (hasPayment) {
        const pay = toSubmissionPayment(sub.payment, finance);
        if (pay) {
          const last = pay.lastPayment;
          row.push(
            PAYMENT_LABELS[pay.status] || pay.status,
            formatCents(pay.amountCents),
            formatCents(pay.amountPaidCents),
            pay.amountRefundedCents ? formatCents(pay.amountRefundedCents) : '',
            last ? paidWith({ kind: last.kind, card_brand: last.cardBrand, card_last4: last.cardLast4, wallet: last.wallet }) : '',
          );
        } else {
          row.push('Nothing to pay', '', '', '', '');
        }
      }
      if (hasOffice) row.push(sub.entered_by ? 'Entered by the office' : '');
      sheet.addRow(row);
    });

    // Auto-fit column widths
    sheet.columns.forEach(col => {
      let maxLen = 10;
      col.eachCell(cell => {
        const len = cell.value ? String(cell.value).length : 0;
        if (len > maxLen) maxLen = Math.min(len, 50);
      });
      col.width = maxLen + 2;
    });

    // Build a clean filename from the form's title:
    //   "Al Haadi Academy ... 2026-2027" → "Al_Haadi_Academy_..._2026_2027_Submissions.csv"
    const formTitle = formRows[0].title
      .replace(/[^a-zA-Z0-9]+/g, '_') // collapse runs of non-alphanumeric → single underscore
      .replace(/^_+|_+$/g, '');         // trim leading/trailing underscores
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${formTitle}_Submissions.csv"`);
    // ExcelJS closes the stream itself — don't call res.end() after.
    await workbook.csv.write(res);
  } catch (error) {
    logger.error({ err: error }, 'Error exporting submissions');
    // If streaming has already started, headers are sent — cannot send JSON error
    if (!res.headersSent) {
      return res.status(500).json({ status: 'failed', message: 'Error exporting submissions' });
    }
  }
};

// ─── Payments availability (for the builder) ──────────────────────

/** Whether this school can take card payments now, for the builder's payment field. Anyone who builds forms may ask. */
const getPaymentAvailability = async (req, res) => {
  try {
    const [{ client, account, online }, rates] = await Promise.all([
      charges.availability(req.user.school),
      taxSettings.listRates(db, req.user.school),
    ]);
    return res.status(200).json({
      status: 'success',
      data: {
        configured: Boolean(client),
        mode: client ? client.mode : null,
        online,
        accountStatus: account ? account.status : null,
        // The school's live rates, for each item's Tax picker (they are edited in Finance → Payments → Settings).
        taxRates: rates.filter((r) => !r.archived).map(({ taxRateId, name, rateMilli }) => ({ taxRateId, name, rateMilli })),
      },
    });
  } catch (error) {
    logger.error({ err: error }, 'Error loading payment availability');
    return res.status(500).json({ status: 'failed', message: 'Error loading payment availability' });
  }
};

// ─── A payment the office takes for a student (no response yet) ──────

/**
 * POST /api/registration/forms/:formId/office-payments: cash, a cheque or
 * another payment for a student whose family never sent the form. Makes the
 * response, its charge and the payment together (services/payments/officePayments.js).
 * Needs `finance` and access to the form.
 */
const recordOfficePayment = async (req, res) => {
  try {
    const charge = await officePayments.recordForStudent({
      school: req.user.school, formId: req.params.formId, body: req.body || {}, user: req.user,
    });
    return res.status(201).json({ status: 'success', data: charge });
  } catch (error) {
    if (error instanceof charges.ChargeError) {
      return res.status(error.status).json({
        status: 'failed', code: error.code || undefined, message: error.message, ...(error.data !== undefined ? { data: error.data } : {}),
      });
    }
    logger.error({ err: error }, 'Error recording an office payment');
    return res.status(500).json({ status: 'failed', message: 'Error recording the payment' });
  }
};

// ─── New Count (for badge) ──────────────────────────────────────────

const getNewCount = async (req, res) => {
  try {
    const school = req.user.school;
    const { rows } = await db.query(registrationQueries.countNewSubmissionsBySchool, [school, formCreatorFilter(req)]);
    return res.status(200).json({
      status: 'success',
      data: { count: parseInt(rows[0].count, 10) },
    });
  } catch (error) {
    logger.error({ err: error }, 'Error fetching new submission count');
    return res.status(500).json({ status: 'failed', message: 'Error fetching count' });
  }
};

module.exports = {
  upload,
  getForms,
  getForm,
  createForm,
  updateForm,
  updateFormStatus,
  deleteForm,
  uploadBanner,
  deleteBanner,
  upsertFields,
  getSubmissions,
  getSubmission,
  updateSubmission,
  updateSubmissionAnswers,
  deleteSubmission,
  exportSubmissions,
  getNewCount,
  getPaymentAvailability,
  recordOfficePayment,
};
