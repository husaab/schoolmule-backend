// services/finance/statements/message.js
//
// The words of a tuition statement email: the default subject and body, the
// five placeholders a school may use in its own, the balance sentence, and
// the email itself in the shared letterhead layout. Money is CAD with cents,
// as a statement prints it; dates are written in the school's timezone.

const { renderEmail, schoolBrand, paragraph, multiline, schoolContact } = require('../../../templates/emailLayout');

const DEFAULT_SUBJECT = 'Tuition statement: {period} – {school}';
const DEFAULT_BODY = [
  'Dear {parent},',
  'Attached is your tuition statement for {period}.',
  '{balance sentence}',
  'If you have any questions about this statement, please contact us at {contact email}.',
  'Thank you,\n{school}',
].join('\n\n');

const PLACEHOLDERS = ['{parent}', '{period}', '{balance sentence}', '{contact email}', '{school}'];
const SUBJECT_MAX = 200;
const BODY_MAX = 5000;
const NOTE_MAX = 500;
const DEFAULT_TIMEZONE = 'America/Toronto';

const MONEY = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** $1,150.00; a negative amount gets a real minus sign: −$250.00. */
function formatMoney(value) {
  const n = Math.round((Number(value) || 0) * 100) / 100;
  if (n < 0) return `−${MONEY.format(-n)}`;
  return MONEY.format(n === 0 ? 0 : n);
}

/** 'YYYY-MM-DD' → "December 30, 2026". */
function formatDay(isoDate) {
  if (!isoDate) return '';
  const d = new Date(`${String(isoDate).slice(0, 10)}T12:00:00Z`);
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

/** An instant → "December 29, 2026" in the school's timezone. */
function formatInstantDay(iso, timeZone = DEFAULT_TIMEZONE) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone });
}

/** The day the balances are as of: the last sync, else the statement's own date. */
function asOfText(snapshot, timeZone) {
  return snapshot.asOf ? formatInstantDay(snapshot.asOf, timeZone) : formatDay(snapshot.statementDate);
}

/**
 * "As of December 29, 2026, your balance is $1,150.00." (or paid in full, with
 * any credit). When the statement leaves out unpaid earlier months it speaks
 * of the period only: "your balance for November 2026 is …", "nothing is
 * owing for November 2026".
 */
function balanceSentence(snapshot, timeZone) {
  const when = asOfText(snapshot, timeZone);
  if (snapshot.earlierUnpaid) {
    const label = snapshot.period?.label || 'this period';
    if (snapshot.status === 'owing') return `As of ${when}, your balance for ${label} is ${formatMoney(snapshot.totals.owing)}.`;
    const credit = snapshot.status === 'credit' ? `, and there is a credit of ${formatMoney(snapshot.credit)} on your account` : '';
    return `As of ${when}, nothing is owing for ${label}${credit}.`;
  }
  if (snapshot.status === 'owing') return `As of ${when}, your balance is ${formatMoney(snapshot.totals.owing)}.`;
  if (snapshot.status === 'credit') {
    return `As of ${when}, your account is paid in full, with a credit of ${formatMoney(snapshot.credit)} that will go toward upcoming months.`;
  }
  return `As of ${when}, your account is paid in full. Thank you!`;
}

/** Placeholders in a template that aren't one of the five. */
function unknownPlaceholders(template) {
  const found = String(template || '').match(/\{[^{}]*\}/g) || [];
  return [...new Set(found.filter((p) => !PLACEHOLDERS.includes(p.toLowerCase())))];
}

/**
 * Checks a subject, body or note the admin wrote. @returns {string|null} what is wrong
 */
function templateProblem({ subject, body, footerNote } = {}) {
  if (subject !== undefined && subject !== null) {
    if (!String(subject).trim()) return 'The subject is empty';
    if (String(subject).length > SUBJECT_MAX) return `Keep the subject under ${SUBJECT_MAX} characters`;
    if (/[\r\n]/.test(subject)) return 'The subject must be one line';
  }
  if (body !== undefined && body !== null) {
    if (!String(body).trim()) return 'The message is empty';
    if (String(body).length > BODY_MAX) return `Keep the message under ${BODY_MAX} characters`;
  }
  if (footerNote !== undefined && footerNote !== null && String(footerNote).length > NOTE_MAX) {
    return `Keep the note under ${NOTE_MAX} characters`;
  }
  for (const [name, text] of [['subject', subject], ['message', body]]) {
    const unknown = unknownPlaceholders(text);
    if (unknown.length) return `The ${name} has ${unknown.join(', ')}, which isn't filled in. Use ${PLACEHOLDERS.join(', ')}.`;
  }
  return null;
}

/** Fills the five placeholders (any case). */
function fill(template, values) {
  return String(template || '').replace(/\{(parent|period|balance sentence|contact email|school)\}/gi, (_, key) => values[key.toLowerCase()] ?? '');
}

/**
 * The email one address gets.
 * @param {object} p
 * @param {object} p.snapshot     buildSnapshot()
 * @param {{ email: string, name: string|null }} [p.recipient]  whose greeting (else the first on file)
 * @param {string} p.subject      template
 * @param {string} p.body         template
 * @param {string|null} p.contactEmail
 * @param {object|null} p.schoolInfo   the schools row
 * @param {string} p.schoolName
 * @param {string} [p.timeZone]
 * @returns {{ subject: string, text: string, html: string }}
 */
function statementEmail({ snapshot, recipient, subject, body, contactEmail, schoolInfo, schoolName, timeZone }) {
  const who = recipient || snapshot.recipients[0] || null;
  const values = {
    parent: who?.name || snapshot.familyName || 'Parent/Guardian',
    period: snapshot.period.label,
    'balance sentence': balanceSentence(snapshot, timeZone),
    'contact email': contactEmail || schoolInfo?.email || '',
    school: schoolName,
  };
  const filledSubject = fill(subject, values).replace(/\s+/g, ' ').trim();
  const text = fill(body, values).replace(/\r\n/g, '\n').trim();
  const html = renderEmail({
    brand: schoolBrand(schoolInfo, schoolName),
    heading: 'Tuition statement',
    preheader: values['balance sentence'],
    content: text.split(/\n{2,}/).map((block) => paragraph(multiline(block))).join(''),
    footer: schoolContact(schoolInfo, schoolName),
  });
  return { subject: filledSubject, text, html };
}

module.exports = {
  DEFAULT_SUBJECT,
  DEFAULT_BODY,
  PLACEHOLDERS,
  SUBJECT_MAX,
  BODY_MAX,
  NOTE_MAX,
  formatMoney,
  formatDay,
  formatInstantDay,
  asOfText,
  balanceSentence,
  unknownPlaceholders,
  templateProblem,
  fill,
  statementEmail,
};
