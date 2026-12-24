// services/submissionFilters.js
//
// Dynamic SQL builders for querying registration form submissions.
//
// Submissions store their answers as a single JSONB blob keyed by field UUID,
// so sorting and filtering have to happen at the DB level (the list is
// paginated — we can't sort in JS after the fact).
//
// These live outside the controller because three separate call sites need the
// *identical* semantics: the submissions list, the CSV export, and the
// "import all submissions matching the current filters" batch scope. If the
// import resolved its scope with its own copy of this logic, the batch would
// silently import a different set of rows than the admin sees on screen.

const { SUBMISSION_ATTACHMENTS } = require('../queries/formFiles.queries');
const { isTickList } = require('./forms/answers');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ─── Sorting ──────────────────────────────────────────────────────────
// For radio/select fields (e.g. Grade) we sort by the field's own options
// array so the order is natural, not alphabetical — otherwise "Grade 10"
// sorts before "Grade 2".

// Builds a single ORDER BY fragment for one field.
// Mutates `params` to append any new bind values; returns the SQL fragment.
function buildFieldSortClause(field, dir, params) {
  if (!UUID_REGEX.test(field.field_id)) {
    throw new Error('Invalid field_id format'); // should never happen — defensive
  }
  const direction = dir === 'desc' ? 'DESC' : 'ASC';

  if ((field.field_type === 'radio' || field.field_type === 'select') && Array.isArray(field.options) && field.options.length > 0) {
    // Natural sort using the form's option order
    params.push(field.options);
    return `array_position($${params.length}::text[], answers->>'${field.field_id}') ${direction} NULLS LAST`;
  }

  // Plain text comparison (works for text/email/phone/textarea/date)
  return `LOWER(answers->>'${field.field_id}') ${direction} NULLS LAST`;
}

// Heuristic: identify the "Grade" and "Name" fields for default CSV sort
function findGradeField(fields) {
  return fields.find(f =>
    (f.field_type === 'radio' || f.field_type === 'select') &&
    /grade|kindergarten/i.test(f.label || '')
  ) || null;
}

function findStudentNameField(fields) {
  return fields.find(f => /name of student/i.test(f.label || '')) || null;
}

// Builds the ORDER BY clause for submissions queries from an ordered list of
// sort specs (priority order). Each spec is { fieldId, dir } where fieldId is a
// field UUID or the special string 'submittedAt'.
// - useExportDefault: if true and no sorts given, sort by Grade ASC, Name ASC
// Returns { clause: string, params: array }
function buildSubmissionsSort(fields, sorts, useExportDefault) {
  const params = [];
  const list = Array.isArray(sorts) ? sorts : [];
  const fragments = [];
  let hasSubmittedAt = false;

  for (const s of list) {
    if (s.fieldId === 'submittedAt') {
      fragments.push(`submitted_at ${s.dir === 'asc' ? 'ASC' : 'DESC'}`);
      hasSubmittedAt = true;
      continue;
    }
    const field = fields.find(f => f.field_id === s.fieldId);
    if (field) {
      fragments.push(buildFieldSortClause(field, s.dir, params));
    }
  }

  if (fragments.length > 0) {
    // Append a stable secondary sort unless the user already sorts by date.
    const clause = hasSubmittedAt ? fragments.join(', ') : `${fragments.join(', ')}, submitted_at DESC`;
    return { clause, params };
  }

  if (useExportDefault) {
    const defFragments = [];
    const grade = findGradeField(fields);
    const name = findStudentNameField(fields);
    if (grade) defFragments.push(buildFieldSortClause(grade, 'asc', params));
    if (name) defFragments.push(buildFieldSortClause(name, 'asc', params));
    if (defFragments.length > 0) {
      return { clause: `${defFragments.join(', ')}, submitted_at DESC`, params };
    }
  }

  return { clause: 'submitted_at DESC', params };
}

// ─── Filtering ────────────────────────────────────────────────────────
// Submissions are filtered by status, submission date range, import state, and
// arbitrary per-field answer values. Field-value filters match against the
// JSONB answers keyed by field UUID. Choice fields match exactly (any of the
// selected values); text-ish fields match by case-insensitive "contains".

// Parse the multi-sort `sort` query param ("fieldId:dir,fieldId:dir"), falling
// back to the legacy single `sortFieldId`/`sortDir` params.
function parseSorts(query) {
  if (query.sort) {
    return String(query.sort)
      .split(',')
      .map(pair => {
        const [fieldId, dir] = pair.split(':');
        return { fieldId: (fieldId || '').trim(), dir: dir === 'desc' ? 'desc' : 'asc' };
      })
      .filter(s => s.fieldId);
  }
  if (query.sortFieldId) {
    return [{ fieldId: query.sortFieldId, dir: query.sortDir === 'desc' ? 'desc' : 'asc' }];
  }
  return [];
}

// Parse the `fieldFilters` query param (URL-encoded JSON array of
// { fieldId, values }). Returns [] on any malformed input.
function parseFieldFilters(query) {
  if (!query.fieldFilters) return [];
  try {
    const parsed = JSON.parse(query.fieldFilters);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(f => f && typeof f.fieldId === 'string' && Array.isArray(f.values))
      .map(f => ({ fieldId: f.fieldId, values: f.values.map(v => String(v)) }));
  } catch {
    return [];
  }
}

// Normalizes the `importState` query param. Anything unrecognized (including
// the explicit 'all') means "don't filter on import state".
function parseImportState(query) {
  const raw = query.importState;
  return raw === 'imported' || raw === 'not_imported' ? raw : null;
}

// Where a response's payment stands, as the list filters by it. A fixed enum,
// so the statuses can be inlined; 'settled' is how staff without `finance`
// see paid and waived together.
const PAYMENT_STATES = {
  open: ['unpaid', 'partially_paid'],
  paid: ['paid', 'partially_refunded'],
  refunded: ['refunded'],
  waived: ['waived'],
  settled: ['paid', 'partially_refunded', 'waived'],
};

function parsePaymentState(query) {
  const raw = query.payment;
  return raw === 'none' || Object.prototype.hasOwnProperty.call(PAYMENT_STATES, raw) ? raw : null;
}

// Filter values for a file or signature question.
const GIVEN = '__given__';
const MISSING = '__missing__';

// Builds the WHERE body (excluding the leading "WHERE") for submissions queries.
// form_id is always bound to $1 by the caller; this returns the remaining bind
// values in order ($2, $3, ...). Used by the list, count, export, and import-scope
// queries so they stay consistent. Invalid/unknown field filters are silently skipped.
function buildSubmissionsWhere(fields, { status, dateFrom, dateTo, fieldFilters, importState, paymentState }) {
  const params = [];
  const conds = ['form_id = $1'];
  let idx = 1; // $1 = form_id (supplied by caller)

  idx++; params.push(status || null);
  conds.push(`($${idx}::varchar IS NULL OR status = $${idx})`);

  idx++; params.push(dateFrom || null);
  conds.push(`($${idx}::timestamptz IS NULL OR submitted_at >= $${idx})`);

  idx++; params.push(dateTo || null);
  conds.push(`($${idx}::timestamptz IS NULL OR submitted_at <= $${idx})`);

  // Import state is a fixed enum resolved above, so it's safe to inline —
  // no user-supplied text reaches the SQL here.
  if (importState === 'imported') {
    conds.push('imported_student_id IS NOT NULL');
  } else if (importState === 'not_imported') {
    conds.push('imported_student_id IS NULL');
  }

  if (paymentState === 'none') {
    conds.push('NOT EXISTS (SELECT 1 FROM charges c WHERE c.submission_id = registration_form_submissions.submission_id)');
  } else if (PAYMENT_STATES[paymentState]) {
    const list = PAYMENT_STATES[paymentState].map((s) => `'${s}'`).join(',');
    conds.push(`EXISTS (SELECT 1 FROM charges c WHERE c.submission_id = registration_form_submissions.submission_id AND c.status IN (${list}))`);
  }

  const fieldMap = new Map(fields.map(f => [f.field_id, f]));
  for (const ff of (fieldFilters || [])) {
    const field = fieldMap.get(ff.fieldId);
    if (!field || !UUID_REGEX.test(ff.fieldId)) continue; // skip unknown/malformed
    const values = (Array.isArray(ff.values) ? ff.values : [])
      .map(v => String(v))
      .filter(v => v !== '');
    if (values.length === 0) continue;

    if (isTickList(field)) {
      // Any of the chosen options is ticked.
      idx++; params.push(values);
      conds.push(`answers->'${field.field_id}' ?| $${idx}::text[]`);
    } else if (field.field_type === 'checkbox') {
      // "No" is also a box nobody answered (a response from before the question was added).
      const wants = [];
      if (values.includes('Yes')) wants.push(`answers->>'${field.field_id}' = 'Yes'`);
      if (values.includes('No')) wants.push(`COALESCE(answers->>'${field.field_id}', '') <> 'Yes'`);
      if (wants.length > 0) conds.push(`(${wants.join(' OR ')})`);
    } else if (field.field_type === 'file' || field.field_type === 'signature') {
      // 'given' or 'missing'; anything else is text to look for in the file names or the signer's name.
      const ors = values.map((v) => {
        if (v === GIVEN) return `COALESCE(answers->>'${field.field_id}', '') <> ''`;
        if (v === MISSING) return `COALESCE(answers->>'${field.field_id}', '') = ''`;
        idx++; params.push(`%${v}%`);
        return `answers->>'${field.field_id}' ILIKE $${idx}`;
      });
      conds.push(`(${ors.join(' OR ')})`);
    } else if (field.field_type === 'select' || field.field_type === 'radio') {
      idx++; params.push(values);
      conds.push(`answers->>'${field.field_id}' = ANY($${idx}::text[])`);
    } else {
      const ors = values.map(v => {
        idx++; params.push(`%${v}%`);
        return `answers->>'${field.field_id}' ILIKE $${idx}`;
      });
      conds.push(`(${ors.join(' OR ')})`);
    }
  }

  return { clause: conds.join('\n        AND '), params };
}

// The SELECT list shared by the list, export and import-scope queries, so all
// three see the same submission shape. The imported student's name comes from a
// scalar subquery rather than a JOIN, which keeps every column reference in the
// WHERE/ORDER BY clauses below unqualified and therefore unambiguous.
const SUBMISSION_SELECT = `*,
      (SELECT name FROM students
        WHERE student_id = registration_form_submissions.imported_student_id) AS imported_student_name,
      (SELECT jsonb_build_object('name', st.name, 'grade', st.grade::text) FROM students_all st
        WHERE st.student_id = registration_form_submissions.student_id) AS linked_student,
      (SELECT COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), u.username, u.email) FROM users u
        WHERE u.user_id = registration_form_submissions.entered_by) AS entered_by_name,
      (SELECT jsonb_build_object(
          'chargeId', c.charge_id, 'status', c.status, 'amountCents', c.amount_cents,
          'amountPaidCents', c.amount_paid_cents, 'amountRefundedCents', c.amount_refunded_cents,
          'chosenMethod', c.chosen_method, 'disputeStatus', c.dispute_status, 'livemode', c.livemode,
          'lastPayment', (SELECT jsonb_build_object('kind', p.kind, 'cardBrand', p.card_brand, 'cardLast4', p.card_last4, 'wallet', p.wallet)
                            FROM charge_payments p
                           WHERE p.charge_id = c.charge_id AND p.kind IN ('card','cash','cheque','other') AND p.status = 'succeeded'
                           ORDER BY p.created_at DESC LIMIT 1))
         FROM charges c WHERE c.submission_id = registration_form_submissions.submission_id) AS payment,
      (SELECT COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), u.username, u.email) FROM users u
        WHERE u.user_id = registration_form_submissions.answers_edited_by) AS answers_edited_by_name,${SUBMISSION_ATTACHMENTS('registration_form_submissions.submission_id')}`;

/**
 * Composes a complete submissions query's WHERE and ORDER BY with one correctly
 * ordered param list.
 *
 * buildSubmissionsSort numbers its own binds from $1, so they have to be shifted
 * past form_id ($1) and the WHERE params before the two clauses can share a
 * param array. That arithmetic is easy to get subtly wrong and every call site
 * needs it identically, so it lives here rather than being repeated.
 *
 * Returns { whereClause, orderClause, params, nextParamIndex } where
 * `nextParamIndex` is the $n a caller should use for its first extra bind
 * (LIMIT, OFFSET, ...).
 */
function buildSubmissionsQuery(formId, fields, filters, sorts, useExportDefault = false) {
  const { clause: whereClause, params: whereParams } = buildSubmissionsWhere(fields, filters);
  const { clause: rawOrderClause, params: orderParams } = buildSubmissionsSort(fields, sorts, useExportDefault);

  const shift = 1 + whereParams.length;
  const orderClause = rawOrderClause.replace(/\$(\d+)/g, (_, n) => `$${parseInt(n, 10) + shift}`);

  const params = [formId, ...whereParams, ...orderParams];
  return {
    whereClause,
    orderClause,
    params,
    // Params for the WHERE alone, for a matching COUNT(*) query.
    countParams: [formId, ...whereParams],
    nextParamIndex: params.length + 1,
  };
}

module.exports = {
  UUID_REGEX,
  SUBMISSION_SELECT,
  buildSubmissionsQuery,
  buildFieldSortClause,
  findGradeField,
  findStudentNameField,
  buildSubmissionsSort,
  parseSorts,
  parseFieldFilters,
  parseImportState,
  parsePaymentState,
  PAYMENT_STATES,
  buildSubmissionsWhere,
};
