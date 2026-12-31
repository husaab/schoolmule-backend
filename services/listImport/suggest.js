// services/listImport/suggest.js
//
// A first mapping from the headings alone, with no model: what the tool falls
// back to when the AI is off, over its limit or answers badly, and what a
// sheet is mapped with again after the admin changes its kind. Pure.
//
// Columns are read from left to right, because lists are laid out in blocks:
// after "Parent 1", a bare "Phone" and "Email" are that parent's.

const { FIELDS, fieldOf } = require('./fields');
const { headingWords } = require('./headings');

const SURE = 0.9; // the heading says so
const LIKELY = 0.6; // its place in the list says so

const CANT_BE = Object.freeze({
  email: ['phone', 'date', 'number', 'postal_code'],
  phone: ['email', 'date', 'postal_code'],
  date: ['email', 'phone', 'postal_code'],
  enum: ['email', 'phone', 'date', 'postal_code'],
  text: ['email', 'phone', 'date', 'postal_code'],
  textarea: [],
});
const ID_NUMBERS = new Set(['oen', 'healthCardNumber']); // ten bare digits can look like a phone number
const BY_EMAIL = new Set(['teacher', 'homeroomTeacher']); // a list may say who by their address
const NAMES = new Set(['name', 'firstName', 'lastName', 'fullName', 'motherName', 'fatherName', 'homeroomTeacher', 'subject']);

/** Could this column's content be that field at all? Stops "Grade" over health card numbers. */
function fits(kind, name, column) {
  const field = fieldOf(kind, name);
  if (!field) return false;
  if (!column.filled) return true;
  if (ID_NUMBERS.has(name)) return !['email', 'date', 'postal_code'].includes(column.type);
  if (BY_EMAIL.has(name) && column.type === 'email') return true;
  if (name === 'section' && column.long) return false;
  if (CANT_BE[field.type].includes(column.type)) return false;
  if (NAMES.has(name) && column.type === 'number') return false;
  return field.type !== 'enum' || !column.long;
}

const FIRST = /\b(?:mothers?|moms?|mums?|mere|maman)\b|\b(?:parents?|guardians?|caregivers?|adult|contact) ?(?:1|one)\b|\b(?:1st|first|primary) (?:parent|guardian|caregiver|contact)\b/;
const SECOND = /\b(?:fathers?|dads?|pere|papa)\b|\b(?:parents?|guardians?|caregivers?|adult|contact) ?(?:2|two)\b|\b(?:2nd|second|secondary) (?:parent|guardian|caregiver|contact)\b/;
const PARENT = /\b(?:parents?|guardians?|caregivers?|family)\b/;
const isGrades = (column) => column.holds === 'grade'; // profile.js: most of its rows read as one

/** email | phone | firstName | lastName | name, from what is left of a heading once its person is known. */
function detailOf(text) {
  if (/\b(?:email|courriel|mail)\b/.test(text)) return 'Email';
  if (/\b(?:phones?|telephone|tel|cell|mobile)\b|\bnumber\b/.test(text)) return 'Phone';
  if (/\b(?:relationship|relation|occupation|employer|address|language)\b/.test(text)) return null;
  return 'Name';
}

const SECTION = /^(?:(?:class|homeroom|student|school) )?(?:section|sec)\b/;
const MAYBE_SECTION = /^(?:class|classe|division|stream|groupe)$/; // when it holds "A", "B1" or "Blue": "Division" may be Primary and Junior

function studentFields(columns) {
  const out = [];
  const sections = []; // looked at last: whether "4A" there is a section depends on another column being the grade
  const taken = new Set();
  let parent = null; // whose block we are in: 'mother' (the first parent) or 'father' (the second)
  const give = (column, field, confidence) => {
    if (!fits('students', field, column) || (taken.has(field) && !fieldOf('students', field).joins)) return false;
    taken.add(field);
    out.push({ index: column.index, field, confidence });
    return true;
  };

  for (const column of columns) {
    const text = headingWords(column.heading);
    if (!text) { parent = null; continue; }
    const says = (pattern) => pattern.test(text);
    const own = () => { parent = null; };

    if (says(/\bemergency\b/)) { own(); give(column, 'emergencyContact', SURE); continue; }
    if (says(FIRST) || says(SECOND) || says(PARENT)) {
      const detail = detailOf(text);
      if (says(FIRST)) parent = 'mother';
      else if (says(SECOND)) parent = 'father';
      else if (!parent || (detail && taken.has(`${parent}${detail}`))) parent = parent && !taken.has(`father${detail}`) ? 'father' : 'mother';
      if (detail) give(column, `${parent}${detail}`, says(FIRST) || says(SECOND) ? SURE : LIKELY);
      continue;
    }
    if (parent && says(/^(?:(?:home|work|main|primary|cell|mobile|contact) )?(?:name|full name|email|email address|phones?|telephone|cell|mobile|tel|number|courriel)(?: number| address)?$/)) {
      give(column, `${parent}${detailOf(text)}`, LIKELY);
      continue;
    }

    if (says(SECTION) || (says(MAYBE_SECTION) && column.holds === 'code')) { own(); sections.push(column); }
    else if (says(/\bteacher\b|\bhomeroom\b|\benseignante?\b/)) { own(); if (!isGrades(column)) give(column, 'homeroomTeacher', SURE); else give(column, 'grade', LIKELY); }
    else if (says(/\b(?:oen|ontario education number)\b/)) { own(); give(column, 'oen', SURE); }
    else if (says(/\bhealth ?card\b|\bohip\b/)) { own(); give(column, 'healthCardNumber', SURE); }
    else if (says(/\b(?:dob|birth ?date|birth ?day|birth|born|naissance)\b/)) { own(); give(column, 'dateOfBirth', SURE); }
    else if (says(/\bgender\b|\bsex\b|\bsexe\b/)) { own(); give(column, 'gender', SURE); }
    else if (says(/\bmedical\b|\ballerg|\bhealth\b|\bmed(?:ication)?s?\b|\bepi ?pen/)) { own(); give(column, 'medicalNotes', SURE); }
    else if (says(/^(?:(?:home|street|mailing|residential|student) )?address\b|^adresse\b|^street\b|^city\b|^town\b|^province\b|^postal(?: ?code)?\b|^ville\b/)) { own(); give(column, 'address', SURE); }
    else if (says(/\b(?:student|child|pupil)\b.*\bemail\b/)) { own(); give(column, 'studentEmail', SURE); }
    else if (says(/\b(?:grade|gr|niveau|annee)\b/) || (says(/^(?:class|classe|level|year)$/) && isGrades(column))) { own(); give(column, 'grade', SURE); }
    else if (says(/\b(?:last|surname)\b.*\b(?:first|given)\b|\bfirst\b.*\blast\b/)) { own(); give(column, 'name', SURE); } // "Student (Last, First)"
    else if (says(/\b(?:first|given|preferred) name\b|^(?:first|given)$|^prenoms?$/)) { own(); give(column, 'firstName', SURE); }
    else if (says(/\b(?:last|family) name\b|\bsurname\b|^last$|^nom$/)) { own(); give(column, 'lastName', SURE); }
    else if (says(/^(?:students?|child|pupil|learner|kid)$|\b(?:student|child|pupil|learner|full|legal)\b.*\bname\b|^names?$|\bname of (?:the )?(?:student|child)\b/)) { own(); give(column, 'name', SURE); }
    // An email or phone that belongs to nobody in particular is left for the admin.
  }
  for (const column of sections) {
    if (isGrades(column) && !taken.has('grade')) give(column, 'grade', LIKELY);
    else if (SECTION.test(headingWords(column.heading)) || taken.has('grade')) give(column, 'section', SURE);
  }
  return out;
}

// What a list needs that its cells give away under any heading ("Going into": Gr 1, Gr 2; "What they do": Teacher).
const BY_CONTENT = Object.freeze({ students: ['grade', 'gender'], staff: ['role'], classes: ['subject', 'grade'] });
/** Adds the fields no heading named, where exactly one column left holds such things. */
function withContent(kind, picks, columns) {
  if (!picks.length) return picks; // nothing says what this list is
  const out = [...picks];
  for (const field of BY_CONTENT[kind]) {
    if (out.some((o) => o.field === field)) continue;
    const holding = columns.filter((c) => c.holds === field && c.distinct > 1 && !(field === 'grade' && c.type === 'number') && !out.some((o) => o.index === c.index) && fits(kind, field, c));
    if (holding.length === 1) out.push({ index: holding[0].index, field, confidence: LIKELY });
  }
  return out;
}

const STAFF_RULES = [
  ['firstName', /\b(?:first|given|preferred) name\b|^(?:first|given)$|^prenoms?$/],
  ['lastName', /\b(?:last|family) name\b|\bsurname\b|^last$|^nom$/],
  ['email', /\be?mail\b|\bcourriel\b/],
  ['role', /\brole\b|\bposition\b|\bposte\b/],
  ['title', /\btitle\b/],
  ['fullName', /\bname\b|^(?:staff|teacher|employee)(?: member)?$/],
];
const CLASS_RULES = [
  ['teacher', /\bteacher\b|\binstructor\b|\benseignante?\b|\btaught by\b/],
  ['grade', /\bgrades?\b|\bgr\b/, isGrades], // "Gr/Section" over 4A, 4B is the grade
  ['section', /\bsection\b/],
  ['subject', /\bsubjects?\b|\bcourses?\b|\bmatiere\b|^class name$|^cours$/],
  ['grade', /\bgrades?\b|\bgr\b|\bniveau\b|\blevel\b/],
  ['grade', /^(?:class|classe)$/, isGrades],
  ['subject', /^(?:class|classe)$/],
];

/** The first column each rule finds, one field a column. */
function byRules(kind, rules, columns) {
  const out = [];
  for (const [field, pattern, also] of rules) {
    if (out.some((o) => o.field === field)) continue;
    const column = columns.find((c) => pattern.test(headingWords(c.heading)) && !out.some((o) => o.index === c.index)
      && fits(kind, field, c) && (!also || also(c)) && !(field === 'title' && c.holds === 'salutation'));
    if (column) out.push({ index: column.index, field, confidence: SURE });
  }
  // "Job title" with no role column: that is where the principal is told from the teachers.
  if (kind === 'staff' && !out.some((o) => o.field === 'role')) for (const o of out) if (o.field === 'title') o.field = 'role';
  return out;
}

/** [{ index, field, confidence }] for a sheet of this kind. */
function suggestFields(kind, columns) {
  if (!FIELDS[kind]?.length) return [];
  const headed = columns.filter((c) => c.heading);
  const picks = kind === 'students' ? studentFields(columns) : byRules(kind, kind === 'staff' ? STAFF_RULES : CLASS_RULES, headed);
  return withContent(kind, picks, columns);
}

const STUDENT_ONLY = /^(?:oen|dateOfBirth|healthCardNumber|medicalNotes|emergencyContact|studentEmail|mother|father|homeroomTeacher)/;

/** What the sheet is, from its headings and its name. */
function suggestKind(columns, names = '') {
  const got = Object.fromEntries(['students', 'staff', 'classes'].map((kind) => [kind, new Set(suggestFields(kind, columns).map((o) => o.field))]));
  const heading = columns.map((c) => headingWords(c.heading)).join(' | ');
  const called = headingWords(names);
  const { students, staff, classes } = got;
  const named = students.has('name') || students.has('lastName') || students.has('firstName');
  const aboutStudents = [...students].some((f) => STUDENT_ONLY.test(f)) || /\b(?:student|child|pupil|learner)\b/.test(heading);

  if (classes.has('subject') && (classes.has('teacher') || classes.has('grade')) && !named) return 'classes';
  const calledStaff = /\b(?:staff|teachers?|faculty|employees?|personnel|team)\b/;
  const aboutStaff = staff.has('role') || calledStaff.test(called) || /\b(?:staff|teacher|employee)\b/.test(heading);
  if (named && aboutStudents) return 'students';
  if (staff.has('email') && (staff.has('fullName') || staff.has('lastName')) && aboutStaff) return 'staff';
  if (named && (students.has('grade') || /\b(?:students?|pupils?|roster|enrol\w*|eleves?)\b/.test(called)) && !classes.has('subject')) return 'students';
  return 'unknown';
}

module.exports = { fits, suggestFields, suggestKind };
