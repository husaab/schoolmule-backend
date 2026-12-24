// services/forms/answers.js
//
// How the tick box, file and signature questions are read, kept and shown.
//
//   checkbox, one box      'Yes' or 'No'
//   checkbox, a list       a JSON array of the options ticked, in the form's order
//   file                   the file names as text (written by the server)
//   signature              'Signed by …' (written by the server)
//
// Everything a person reads goes through answerText, so lists, exports, the
// Google Sheet and app versions that only know text all show the same words.

const SERVER_WRITTEN = new Set(['payment', 'file', 'signature']);
/** Types whose stored answer is not free text: a question can't turn into or out of one. */
const FIXED_TYPES = new Set(['file', 'signature', 'checkbox']);

const isTickList = (field) => field.field_type === 'checkbox' && Array.isArray(field.options) && field.options.length > 0;

/** An answer as words. */
const answerText = (value) => {
  if (Array.isArray(value)) return value.join(', ');
  return value === null || value === undefined ? '' : String(value);
};

/**
 * A tick box answer as it is kept, or { error }. `current` is what is on file:
 * an app from before tick lists sends the list back as the text it was shown.
 */
function readTicks(field, raw, current) {
  const invalid = { error: `Invalid value for "${field.label}"` };
  if (!isTickList(field)) {
    if (raw === undefined || raw === null || raw === '') return { value: '' };
    if (raw === true || raw === 'Yes') return { value: 'Yes' };
    if (raw === false || raw === 'No') return { value: 'No' };
    return invalid;
  }
  if (raw === undefined || raw === null || raw === '') return { value: [] };
  // Options since taken off the form may stay ticked, but not be added.
  const known = [...field.options, ...(Array.isArray(current) ? current.filter((v) => !field.options.includes(v)) : [])];
  if (typeof raw === 'string') {
    if (Array.isArray(current) && raw === answerText(current)) return { value: current };
    return known.includes(raw) ? { value: [raw] } : invalid;
  }
  if (!Array.isArray(raw) || raw.some((v) => !known.includes(v))) return invalid;
  return { value: known.filter((v) => raw.includes(v)) };
}

/** Whether a required tick box question is answered. */
const ticksGiven = (field, value) => (isTickList(field) ? Array.isArray(value) && value.length > 0 : value === 'Yes');

/** The answers as every client reads them: text, with the lists beside them. */
function answersForClient(answers) {
  const text = {};
  const choices = {};
  for (const [id, value] of Object.entries(answers || {})) {
    text[id] = answerText(value);
    if (Array.isArray(value)) choices[id] = value;
  }
  return { answers: text, choices };
}

/** The answers a signature covers, with their questions: everything the family wrote themselves, and their file names. */
const signedAnswers = (fields, answers) => fields
  .filter((f) => f.field_type !== 'payment' && f.field_type !== 'signature')
  .map((f) => ({ fieldId: f.field_id, label: f.label, value: answerText(answers[f.field_id]) }));

/** What staff changed since the family signed: [{ fieldId, label, before, after }]. */
function changedSinceSigning(signed, answers) {
  return (Array.isArray(signed) ? signed : [])
    .map((a) => ({ fieldId: a.fieldId, label: a.label, before: a.value, after: answerText((answers || {})[a.fieldId]) }))
    .filter((a) => a.before !== a.after);
}

const appUrl = () => process.env.FRONTEND_URL || '';
/** The response inside SchoolMule: sign-in and form access decide who can open it. */
const submissionLink = (formId, submissionId) => `${appUrl()}/admin-panel/forms/submissions/${formId}?submission=${submissionId}`;

/**
 * One answer in a spreadsheet. Files and signatures carry a link to the
 * response, never to the file. A sheet's cell holds 50,000 characters.
 */
function answerCell(field, submission) {
  const text = answerText((submission.answers || {})[field.field_id]);
  if (!text || (field.field_type !== 'file' && field.field_type !== 'signature')) return text;
  const short = text.length > 40000 ? `${text.slice(0, 40000)}…` : text;
  return `${short} · ${submissionLink(field.form_id || submission.form_id, submission.submission_id)}`;
}

/** Text a family chose (a file's name) must not run as a formula when a spreadsheet opens the CSV. */
const csvSafe = (text) => (/^[=+\-@\t\r]/.test(text) ? `'${text}` : text);

module.exports = {
  SERVER_WRITTEN, FIXED_TYPES, isTickList, answerText, readTicks, ticksGiven, answersForClient, signedAnswers, changedSinceSigning,
  submissionLink, answerCell, csvSafe,
};
