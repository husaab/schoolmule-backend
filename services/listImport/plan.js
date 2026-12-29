// services/listImport/plan.js
//
// What bringing in a batch would do, row by row. Pure: check.js reads what the
// school already has and shows this to the admin, apply.js writes exactly this.
//
// A problem either leaves its row out (rowComesIn: false: no name, no grade, an
// email that can't be used) or only the one value (true: a phone, a birth date
// or a homeroom teacher we can't read, on a student who still comes in).

const { normalizeName } = require('../import/matching');
const { missingFields, fieldOf } = require('./fields');
const { flat } = require('./profile');
const { valueOf } = require('./mapper');
const { plain, readGrade, readPersonName } = require('./values');
const { dateReader } = require('./dates');
const { staffIndex, splitHonorific } = require('./people');

const KINDS = ['students', 'staff', 'classes'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/; // as the invite and student forms check it
const MAX_NAME = 200;
const NOTHING_SAID = /^(?:n\/?a|none|nil|null|-+|\.+|x|tbd|tba|unknown|no|no (?:email|phone|number))$/i;

const quoted = (value) => (value ? `“${value}”` : '');
/** What each code says. The web has its own sentences for these; this one is for any other reader. */
const SENTENCES = Object.freeze({
  MISSING_NAME: () => 'There is no full name in this row.',
  MISSING_GRADE: () => 'There is no grade in this row.',
  GRADE_NOT_READ: (_f, v) => `We couldn't read ${quoted(v) || 'what is there'} as a grade.`,
  GRADE_OUTSIDE_RANGE: (_f, v) => `${v ? `${quoted(v)}: ` : ''}SchoolMule covers JK to Grade 8 today.`,
  MISSING_EMAIL: () => 'There is no email in this row. Staff sign in with theirs.',
  BAD_EMAIL: (_f, v) => `${quoted(v) || 'This'} isn't a whole email address.`,
  EMAIL_OTHER_SCHOOL: (_f, v) => `${quoted(v) || 'This email'} belongs to another school.`,
  EMAIL_NOT_ALLOWED: (_f, v) => `${quoted(v) || 'This email'} can't be used for a staff account.`,
  BAD_PHONE: (_f, v) => `${quoted(v) || 'This'} isn't a phone number.`,
  BAD_DATE: (_f, v) => `We couldn't read ${quoted(v) || 'this'} as a birth date.`,
  HOMEROOM_NOT_FOUND: (_f, v) => `${quoted(v) || 'The homeroom teacher'} isn't in your staff list or at your school yet.`,
  ROLE_NOT_READ: (_f, v) => `We couldn't tell if ${quoted(v) || 'this person'} is a teacher or an administrator.`,
  MISSING_SUBJECT: () => 'There is no subject in this row.',
  MISSING_TEACHER: () => 'There is no teacher in this row. Every class needs one.',
  TEACHER_NOT_FOUND: (_f, v) => `${quoted(v) || 'This teacher'} isn't in your staff list or at your school yet.`,
  DUPLICATE_IN_FILE: () => 'This is in your lists more than once. Only the first one comes in.',
  NO_MAPPING_FOR_REQUIRED: (f) => `No column is chosen for ${f ? `the ${f}` : 'something every row needs'}.`,
  NO_ACTIVE_TERM: () => "Your school has no current term, so classes can't be made yet. Set one in School Settings.",
});

/** A sheet's rows as { row, get(field) }: `row` as the spreadsheet numbers it. Rows with nothing in a mapped column aren't there. */
function readRows(sheet) {
  const columns = Object.entries(sheet.mapping).map(([index, field]) => [Number(index), field]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (let i = sheet.headerRow; i < sheet.rows.length; i += 1) {
    const cells = {};
    for (const [index, field] of columns) {
      const text = sheet.rows[i][index];
      if (text) cells[field] = cells[field] ? `${cells[field]}, ${text}` : text; // only an address, notes and an emergency contact have several
    }
    if (Object.keys(cells).length) out.push({ row: i + 1, get: (field) => cells[field] || '' });
  }
  return out;
}

const said = (text) => (NOTHING_SAID.test(text) ? '' : text);
const emailOf = (text) => flat(text).replace(/^mailto:/i, '').toLowerCase();
const nameKey = (name) => normalizeName(name) || plain(name); // a name in another script has no a to z to go by

/** { grade, section } or { code }: how a grade cell reads, the admin's own word first. The section is the cell's, whatever grade they chose. */
function gradeOf(raw, sheet) {
  if (!raw) return { code: 'MISSING_GRADE' };
  const { section, outside } = readGrade(raw);
  const grade = valueOf('grade', raw, sheet.valueMaps);
  if (grade) return { grade, section };
  return { code: outside ? 'GRADE_OUTSIDE_RANGE' : 'GRADE_NOT_READ' };
}

/** Every address on the staff lists that could be one, for check.js to ask who holds it. */
const staffEmails = (sheets) => [...new Set(sheets.filter((s) => s.kind === 'staff')
  .flatMap((s) => readRows(s).map((r) => emailOf(r.get('email')))).filter((email) => EMAIL_RE.test(email)))];

/**
 * @param {object} p
 * @param {Array} p.sheets    batches.loadBatch's sheets
 * @param {Array} p.students  the year's students: { student_id, name, grade, oen, date_of_birth: 'YYYY-MM-DD'|null }
 * @param {Array} p.people    the school's teaching staff: { id, first, last, email }
 * @param {Array} p.classes   the current term's classes: { class_id, subject, grade, teacher_id }
 * @param {Map}   p.holders   who holds each of staffEmails(): { owner: true } the platform owner's, { userId } an account
 *                            of this school, {} another school's. Not in it: free.
 * @param {object|null} p.term  the year's current term
 * @returns {{ counts, problems, leftOut, ready, admins, staff: { create }, students: { create, already }, classes: { create } }}
 *   `problems` is all of them, in the order to show; `admins` who would get an administrator account
 */
function planImport({ sheets, students, people, classes, holders, term, now = new Date() }) {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, { create: 0, already: 0, problems: 0 }]));
  const problems = [];
  const order = new Map(sheets.map((s, i) => [s.sheetId, i]));
  // 0: nothing can come in; 1: this row can't; 2: this value can't, the row does.
  const report = (sheet, row, field, code, value, tier) => {
    const label = field ? (fieldOf(sheet.kind, field)?.label || field).toLowerCase() : '';
    const shown = flat(value).slice(0, 120);
    problems.push({ tier, sheetId: sheet.sheetId, row, field, code, message: SENTENCES[code](label, shown), ...(shown ? { value: shown } : {}), rowComesIn: tier === 2 });
  };
  const leaveOut = (sheet, row, reasons) => {
    counts[sheet.kind].problems += 1;
    for (const [field, code, value] of reasons) report(sheet, row, field, code, value, 1);
  };

  // What holds everything up.
  const usable = [];
  for (const sheet of sheets.filter((s) => KINDS.includes(s.kind))) {
    const missing = missingFields(sheet.kind, sheet.mapping);
    for (const field of missing) report(sheet, null, field, 'NO_MAPPING_FOR_REQUIRED', '', 0);
    if (!missing.length) usable.push(sheet);
  }
  const classSheet = sheets.find((s) => s.kind === 'classes');
  if (classSheet && !term) report(classSheet, null, null, 'NO_ACTIVE_TERM', '', 0);
  const of = (kind) => usable.filter((s) => s.kind === kind);

  // Staff first: a class or a homeroom may name someone from the same drop.
  const staff = { create: [] };
  const aliases = [];
  const seenEmails = new Set();
  for (const sheet of of('staff')) {
    for (const { row, get } of readRows(sheet)) {
      const email = emailOf(get('email'));
      const whole = splitHonorific(get('fullName') || get('firstName'));
      const split = readPersonName(whole.rest);
      const [first, last] = get('fullName') ? [split.firstName, split.lastName] : [whole.rest, flat(get('lastName'))];
      const holder = holders.get(email);
      if (holder?.userId) {
        counts.staff.already += 1;
        aliases.push([`${first} ${last}`, holder.userId]);
        continue;
      }
      const reasons = [];
      if (!email) reasons.push(['email', 'MISSING_EMAIL']);
      else if (!EMAIL_RE.test(email)) reasons.push(['email', 'BAD_EMAIL', get('email')]);
      else if (holder) reasons.push(['email', holder.owner ? 'EMAIL_NOT_ALLOWED' : 'EMAIL_OTHER_SCHOOL', email]);
      else if (seenEmails.has(email)) reasons.push(['email', 'DUPLICATE_IN_FILE', email]);
      if (!first || !last) {
        const inHalves = !get('fullName') && Object.values(sheet.mapping).includes('lastName');
        reasons.push([inHalves ? (first ? 'lastName' : 'firstName') : 'fullName', 'MISSING_NAME']);
      }
      const role = get('role') ? valueOf('role', get('role'), sheet.valueMaps) : 'TEACHER';
      if (!role) reasons.push(['role', 'ROLE_NOT_READ', get('role')]);
      if (reasons.length) { leaveOut(sheet, row, reasons); continue; }

      seenEmails.add(email);
      staff.create.push({
        row, sheetId: sheet.sheetId, first: first.slice(0, MAX_NAME), last: last.slice(0, MAX_NAME), email, role,
        title: flat(get('title')) || null, honorific: whole.honorific, teaches: false,
      });
    }
  }
  counts.staff.create = staff.create.length;
  const teachers = staffIndex([...people, ...staff.create.map((person) => ({ planned: person, first: person.first, last: person.last, email: person.email }))]);
  for (const [name, userId] of aliases) { const here = people.find((p) => p.id === userId); if (here) teachers.alias(name, here); }
  /** Someone who can lead a class or a homeroom, or null. An administrator the lists give one to teaches. */
  const teacherOf = (raw) => {
    const found = raw ? teachers.find(raw) : null;
    if (found?.planned) found.planned.teaches = true;
    return found;
  };

  // Students.
  const byName = new Map();
  for (const s of students) { const key = `${nameKey(s.name)}|${s.grade}`; byName.set(key, [...(byName.get(key) || []), s]); }
  const sameChild = (a, b) => {
    if (a.oen && b.oen) return a.oen === b.oen;
    return a.dateOfBirth && b.dateOfBirth ? a.dateOfBirth === b.dateOfBirth : true;
  };
  const studentPlan = { create: [], already: [] };
  const seen = new Map();
  for (const sheet of of('students')) {
    const rows = readRows(sheet);
    const birthDate = dateReader(rows.map((r) => r.get('dateOfBirth')), now);
    for (const { row, get } of rows) {
      const name = flat(get('name') ? readPersonName(get('name')).name : `${get('firstName')} ${get('lastName')}`).slice(0, MAX_NAME);
      const read = gradeOf(get('grade'), sheet);
      const reasons = [];
      if (!name) reasons.push(['name', 'MISSING_NAME']);
      if (read.code) reasons.push(['grade', read.code, get('grade')]);
      if (reasons.length) { leaveOut(sheet, row, reasons); continue; }

      const values = { name, grade: read.grade };
      const wrong = [];
      const take = (field, value) => { if (value) values[field] = value; };
      take('gender', valueOf('gender', get('gender'), sheet.valueMaps));
      take('oen', flat(get('oen')));
      take('healthCardNumber', flat(get('healthCardNumber')));
      take('address', get('address'));
      take('medicalNotes', get('medicalNotes'));
      take('emergencyContact', said(get('emergencyContact')));
      const born = said(get('dateOfBirth'));
      take('dateOfBirth', born && birthDate(born));
      if (born && !values.dateOfBirth) wrong.push(['dateOfBirth', 'BAD_DATE', born]);
      for (const parent of ['mother', 'father']) {
        take(`${parent}Name`, readPersonName(said(get(`${parent}Name`))).name.slice(0, MAX_NAME));
        // Kept as typed, "ext. 12 (work)" and all: the app has no format for phones.
        const phone = flat(said(get(`${parent}Phone`)));
        if (phone.replace(/\D/g, '').length >= 7) take(`${parent}Phone`, phone.slice(0, 100));
        else if (phone) wrong.push([`${parent}Phone`, 'BAD_PHONE', phone]);
      }
      for (const field of ['motherEmail', 'fatherEmail', 'studentEmail']) {
        const email = emailOf(said(get(field)));
        if (EMAIL_RE.test(email)) take(field, email);
        else if (email) wrong.push([field, 'BAD_EMAIL', get(field)]);
      }

      const key = `${nameKey(name)}|${read.grade}`;
      const here = byName.get(key);
      if (here) {
        const exact = here.length === 1 ? here : here.filter((s) => (values.oen && s.oen === values.oen) || (values.dateOfBirth && s.date_of_birth === values.dateOfBirth));
        studentPlan.already.push({ sheetId: sheet.sheetId, row, values, section: read.section, studentId: exact.length === 1 ? exact[0].student_id : null });
        continue;
      }
      if ((seen.get(key) || []).some((other) => sameChild(other, values))) { leaveOut(sheet, row, [['name', 'DUPLICATE_IN_FILE', name]]); continue; }
      seen.set(key, [...(seen.get(key) || []), values]);

      const room = said(flat(get('homeroomTeacher')));
      const homeroom = teacherOf(room);
      if (room && !homeroom) wrong.push(['homeroomTeacher', 'HOMEROOM_NOT_FOUND', room]);
      for (const [field, code, value] of wrong) report(sheet, row, field, code, value, 2);
      studentPlan.create.push({ sheetId: sheet.sheetId, row, values, section: read.section, homeroom });
    }
  }
  counts.students.create = studentPlan.create.length;
  counts.students.already = studentPlan.already.length;

  // Classes.
  const classPlan = { create: [] };
  const idOf = (teacher) => teacher.id ?? teacher.planned.email;
  const classKey = (subject, grade, teacher) => `${plain(subject).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}|${grade}|${teacher}`;
  const inTerm = new Set(classes.map((c) => classKey(c.subject, c.grade, c.teacher_id)));
  const seenClasses = new Set();
  for (const sheet of of('classes')) {
    for (const { row, get } of readRows(sheet)) {
      const read = gradeOf(get('grade'), sheet);
      const [subject, taughtBy] = [flat(get('subject')).slice(0, MAX_NAME), flat(get('teacher'))];
      const reasons = [];
      if (!subject) reasons.push(['subject', 'MISSING_SUBJECT']);
      if (read.code) reasons.push(['grade', read.code, get('grade')]);
      if (!taughtBy) reasons.push(['teacher', 'MISSING_TEACHER']);
      const teacher = reasons.length ? null : teacherOf(taughtBy);
      if (!reasons.length && !teacher) reasons.push(['teacher', 'TEACHER_NOT_FOUND', taughtBy]);
      if (reasons.length) { leaveOut(sheet, row, reasons); continue; }

      const section = flat(get('section')) || read.section || null;
      const named = section && !plain(subject).split(/[^\p{L}\p{N}]+/u).includes(plain(section)) ? `${subject} ${section}` : subject;
      const key = classKey(named, read.grade, idOf(teacher));
      if (inTerm.has(key)) { counts.classes.already += 1; continue; }
      if (seenClasses.has(key)) { leaveOut(sheet, row, [['subject', 'DUPLICATE_IN_FILE', named]]); continue; }
      seenClasses.add(key);
      classPlan.create.push({ sheetId: sheet.sheetId, row, subject: named, grade: read.grade, section, teacher });
    }
  }
  counts.classes.create = classPlan.create.length;

  problems.sort((a, b) => a.tier - b.tier || order.get(a.sheetId) - order.get(b.sheetId) || (a.row ?? 0) - (b.row ?? 0));
  return {
    counts,
    ready: !problems.some((p) => p.tier === 0),
    problems: problems.map(({ tier, ...problem }) => problem),
    leftOut: KINDS.reduce((sum, kind) => sum + counts[kind].problems, 0),
    admins: staff.create.filter((p) => p.role === 'ADMIN').map((p) => ({ sheetId: p.sheetId, row: p.row, name: `${p.first} ${p.last}`, email: p.email })),
    staff, students: studentPlan, classes: classPlan,
  };
}

module.exports = { KINDS, SENTENCES, planImport, staffEmails };
