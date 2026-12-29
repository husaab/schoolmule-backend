// services/listImport/plan.js
//
// What bringing in a batch would do, row by row. Pure: check.js reads what the
// school already has and shows this to the admin, apply.js writes exactly this.
//
// A problem either leaves its row out (rowComesIn: false: no name, no grade, an
// email that can't be used) or only the one value (true: a phone, a birth date
// or a homeroom teacher we can't read, on a student who still comes in).

const { diffFillable } = require('../import/studentImportTarget');
const { FIELDS, missingFields, fieldOf } = require('./fields');
const { flat } = require('./profile');
const { valueOf } = require('./mapper');
const { plain, nameKey, readGrade, readRole, readPersonName } = require('./values');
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
  ALREADY_AS_OTHER_ROLE: (_f, v) => `${quoted(v) || 'This email'} is at your school already as a parent, or as an account that is waiting or archived. Change it on the Users page.`,
  EMAIL_NOT_ALLOWED: (_f, v) => `${quoted(v) || 'This email'} can't be used for a staff account.`,
  BAD_PHONE: (_f, v) => `${quoted(v) || 'This'} isn't a phone number.`,
  BAD_DATE: (_f, v) => `We couldn't read ${quoted(v) || 'this'} as a birth date.`,
  GENDER_NOT_READ: (_f, v) => `We couldn't read ${quoted(v) || 'this'} as a gender, so it is left blank.`,
  POSSIBLE_DUPLICATE: (_f, v) => `Your school has ${quoted(v) || 'a student with this name'} in this grade with another OEN or birth date. This one comes in as a new student.`,
  OEN_OF_ANOTHER: () => 'A student at your school has this OEN with another name or birth date, so this row was taken as them and nothing was filled in.',
  STUDENT_EMAIL_NOT_ALLOWED: () => "This address can't be used for the student, so it is left out.",
  HOMEROOM_NOT_FOUND: (_f, v) => `${quoted(v) || 'The homeroom teacher'} isn't in your staff list or at your school yet.`,
  ROLE_NOT_READ: (f, v) => `We couldn't tell if ${quoted(v) || 'this person'} is a teacher or an administrator.${f === 'role' ? '' : ' Choose Role for this column to say which.'}`,
  MISSING_SUBJECT: () => 'There is no subject in this row.',
  MISSING_TEACHER: () => 'There is no teacher in this row. Every class needs one.',
  TEACHER_NOT_FOUND: (_f, v) => `${quoted(v) || 'This teacher'} isn't in your staff list or at your school yet.`,
  DUPLICATE_IN_FILE: () => 'This is in your lists more than once. It comes in once.',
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

// ── Students ───

const FILL_ORDER = FIELDS.students.map((f) => f.field);

/** An OEN as nine digits, however it is spaced; null for anything else. */
const oenOf = (text) => { const digits = String(text ?? '').replace(/\D/g, ''); return digits.length === 9 && Number(digits) > 0 ? digits : null; };
const childOf = (student) => ({ oen: oenOf(student.oen), born: student.date_of_birth || null });
/** Could these two, who share a name and a grade, be one child? An OEN settles it, then a birth date; with neither on both, yes. */
const sameChild = (a, b) => {
  if (a.oen && b.oen) return a.oen === b.oen;
  return a.born && b.born ? a.born === b.born : true;
};
/**
 * Children in groups that may share a name: the same words, in any order.
 * sameName then says whether two of them do. The words of a list written last
 * name first ("Haddad Sara") may stand in any order; everywhere else "Omar Ali"
 * and "Ali Omar" are two people.
 */
const nameGroup = (name, grade) => `${nameKey(name).split(' ').sort().join(' ')}|${grade}`;
const sameName = (a, b) => Boolean(a.lastFirst || b.lastFirst) || nameKey(a.name) === nameKey(b.name);
const agrees = (a, b) => (a.oen && a.oen === b.oen) || (a.born && a.born === b.born && sameChild(a, b));
/**
 * An OEN they share makes them one child. But a sibling's, pasted on the next
 * line, does too: is there anything else to say it is them? The birth date, or
 * a name with the same words in it.
 */
const looksLikeThem = (student, { values, child }) => {
  const { born } = childOf(student);
  if (born && child.born) return born === child.born;
  const [a, b] = [nameKey(student.name).split(' '), nameKey(values.name).split(' ')].sort((x, y) => x.length - y.length);
  return a.every((word) => b.includes(word));
};

/** One row of a student list -> { values, wrong, reasons, section, room, child }; `reasons` when no student can be made of it. */
function studentFrom(get, sheet, birthDate) {
  const name = flat(get('name') ? readPersonName(get('name')).name : `${get('firstName')} ${get('lastName')}`).slice(0, MAX_NAME);
  const read = gradeOf(get('grade'), sheet);
  const reasons = [];
  if (!name) reasons.push(['name', 'MISSING_NAME']);
  if (read.code) reasons.push(['grade', read.code, get('grade')]);

  const values = { name, grade: read.grade };
  const wrong = [];
  const take = (field, value) => { if (value) values[field] = value; };
  const gender = said(flat(get('gender')));
  take('gender', gender && valueOf('gender', gender, sheet.valueMaps));
  if (gender && !values.gender) wrong.push(['gender', 'GENDER_NOT_READ', gender]);
  take('oen', said(flat(get('oen'))));
  take('healthCardNumber', said(flat(get('healthCardNumber'))));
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
  return { values, wrong, reasons, section: read.section ?? null, room: said(flat(get('homeroomTeacher'))), child: { name, lastFirst: sheet.nameOrder === 'last_first', oen: oenOf(values.oen), born: values.dateOfBirth || null } };
}

/**
 * Says of each row whether its child is at the school already. Sets
 *   here      { student, sure }: this one. `sure` is false, and nothing is filled in, when it could be another child as well
 *   wrong     a problem more, when only the OEN says it is them
 *   namesake  true: the school has a child of this name and grade, and the OEN or birth date says it isn't this one
 *   repeats   true: another row is the same child, and stands closer to the student who is here
 */
function matchStudents(rows, students) {
  const group = (keyOf) => { const map = new Map(); for (const s of students) { const key = keyOf(s); if (key) map.set(key, [...(map.get(key) || []), s]); } return map; };
  const byOen = group((s) => oenOf(s.oen));
  const byName = group((s) => nameGroup(s.name, s.grade));

  const claims = new Map(); // student_id -> the rows that are that student
  for (const r of rows) {
    const same = byOen.get(r.child.oen);
    const named = (byName.get(nameGroup(r.values.name, r.values.grade)) || []).filter((s) => sameName(s, r.child));
    const possible = same || named.filter((s) => sameChild(childOf(s), r.child));
    if (!possible.length) { r.namesake = named.length > 0; continue; }
    const close = same || possible.filter((s) => agrees(childOf(s), r.child));
    const [student] = close.length === 1 ? close : possible.length === 1 ? possible : [];
    r.here = { student: student ?? null, sure: Boolean(student) && looksLikeThem(student, r) };
    if (same && student && !r.here.sure) r.wrong.push(['oen', 'OEN_OF_ANOTHER', r.values.oen]);
    if (student) claims.set(student.student_id, [...(claims.get(student.student_id) || []), r]);
  }
  for (const claimed of claims.values()) {
    if (claimed.length < 2) continue;
    const theirs = claimed.find((r) => agrees(childOf(r.here.student), r.child));
    const first = theirs || claimed[0];
    for (const r of claimed) {
      if (r === first) continue;
      if (sameChild(first.child, r.child)) r.repeats = true;
      else { r.namesake = true; delete r.here; if (!theirs) first.here.sure = false; } // which of the two is ours, nobody can tell
    }
  }
}

// ── Classes to join ───

/**
 * The section in a class's name: "Math 4A", "4A Math", "Math B", "Quran Girls",
 * and "Math Blue" where the lists have a section Blue. null when it says none.
 * @param {Set<string>} known  the sections of its grade in the lists, plain
 */
function sectionIn(subject, grade, known) {
  const name = plain(subject);
  const last = /(?:^|[\s-])\(?(?:\d{1,2} ?-?)?([a-z]|boys|girls)\)?$/.exec(name) || new RegExp(`(?<![a-z0-9])${grade} ?-?([a-z])(?![a-z])`).exec(name);
  return last?.[1] ?? [...known].find((section) => name.endsWith(` ${section}`)) ?? null;
}

/**
 * Who joins which class of the current term. A new student joins the classes of
 * their grade; where we know their section and the grade's classes have
 * sections, only those of theirs and those with none. A class made in the same
 * drop also takes the students who are here, as a class made by hand does; but
 * where the lists say who is in its section, of them it takes only those.
 */
function planEnrolment({ created, already, students, existing, made }) {
  const own = ({ values, section }) => ({ grade: values.grade, section: section ? plain(section) : null });
  const theNew = created.map(own);
  const listed = new Map(already.filter((r) => r.studentId).map((r) => [r.studentId, own(r).section]));
  const theOld = students.map((s) => ({ id: s.student_id, grade: s.grade, section: listed.get(s.student_id) ?? null }));

  const sections = new Map(); // grade -> the sections the lists speak of
  for (const { grade, section } of [...theNew, ...already.map(own), ...made.map((c) => ({ grade: c.grade, section: c.section ? plain(c.section) : null }))]) {
    if (section) sections.set(grade, (sections.get(grade) || new Set()).add(section));
  }
  const sectionOf = (c) => sectionIn(c.subject, c.grade, sections.get(c.grade) || new Set());
  const all = [
    ...existing.map((c) => ({ id: c.class_id, grade: c.grade, section: sectionOf(c) })),
    ...made.map((c) => ({ made: c, grade: c.grade, section: c.section ? plain(c.section) : sectionOf(c) })),
  ];
  const fits = (cls, s) => cls.grade === s.grade && (!s.section || !cls.section || cls.section === s.section);
  const joins = created.map(() => 0);
  const joined = [];
  for (const cls of all) {
    const newStudents = theNew.flatMap((s, i) => (fits(cls, s) ? [i] : []));
    for (const i of newStudents) joins[i] += 1;
    if (!cls.made) { if (newStudents.length) joined.push({ classId: cls.id, newStudents }); continue; }
    const placed = cls.section && [...theNew, ...theOld].some((s) => s.grade === cls.grade && s.section === cls.section);
    cls.made.newStudents = newStudents;
    cls.made.studentIds = theOld.filter((s) => fits(cls, s) && (!placed || s.section)).map((s) => s.id);
  }
  return { existing: joined, joins };
}

/** The line an admin reads about it, or null when nobody is new. */
function summaryOf(joins, term) {
  if (!joins.length) return null;
  const most = Math.max(...joins);
  if (!most) return 'There are no classes for the new students to join yet.';
  const none = joins.filter((n) => n === 0).length;
  const same = joins.every((n) => n === most);
  return `New students join ${same ? '' : 'up to '}${most} ${most === 1 ? 'class' : 'classes'} each in ${term.name}${none ? `; ${none} of ${joins.length} ${none === 1 ? 'has' : 'have'} none to join yet` : ''}.`;
}

/**
 * @param {object} p
 * @param {Array} p.sheets    batches.loadBatch's sheets
 * @param {Array} p.students  the year's students, whole rows, date_of_birth as 'YYYY-MM-DD'
 * @param {Array} p.people    the school's teaching staff: { id, first, last, email }
 * @param {Array} p.classes   the current term's classes: { class_id, subject, grade, teacher_id }
 * @param {Map}   p.holders   who holds each of staffEmails(): { owner: true } the platform owner's, { userId } a staff
 *                            account of this school, { otherRole: true } another account of it (a parent, one waiting for
 *                            approval, an archived one), {} another school's. Not in it: free.
 * @param {Map}   p.blockedEmails  studentId -> why the address this drop has for them can't be filled in
 * @param {object|null} p.term  the year's current term
 * @returns {{ counts, problems, leftOut, ready, admins, fills, enrolSummary, staff: { create }, students: { create, already }, classes: { create }, enrol: { existing } }}
 *   `problems` is all of them, in the order to show; `admins` who would get an administrator account; `fills` which blanks
 *   of students who are here already the file can fill; new students are named by their place in students.create
 */
function planImport({ sheets, students, people, classes, holders, blockedEmails, term, now = new Date() }) {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, { create: 0, already: 0, problems: 0 }]));
  const problems = [];
  const order = new Map(sheets.map((s, i) => [s.sheetId, i]));
  // 0: nothing can come in; 1: this row can't; 2: this value can't, the row does.
  const report = (sheet, row, field, code, value, tier, message) => {
    const label = field ? (fieldOf(sheet.kind, field)?.label || field).toLowerCase() : '';
    const shown = flat(value).slice(0, 120);
    problems.push({ tier, sheetId: sheet.sheetId, row, field, code, message: message || SENTENCES[code](label, shown), ...(shown ? { value: shown } : {}), rowComesIn: tier === 2 });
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
      else if (holder?.otherRole) reasons.push(['email', 'ALREADY_AS_OTHER_ROLE', email]);
      else if (holder) reasons.push(['email', holder.owner ? 'EMAIL_NOT_ALLOWED' : 'EMAIL_OTHER_SCHOOL', email]);
      else if (seenEmails.has(email)) reasons.push(['email', 'DUPLICATE_IN_FILE', email]);
      if (!first || !last) {
        const inHalves = !get('fullName') && Object.values(sheet.mapping).includes('lastName');
        reasons.push([inHalves ? (first ? 'lastName' : 'firstName') : 'fullName', 'MISSING_NAME']);
      }
      // With no role in the row, the job title says it; only a row with neither is a teacher without a word.
      const [saidIn, role] = get('role') ? ['role', valueOf('role', get('role'), sheet.valueMaps)] : ['title', get('title') ? readRole(get('title')) : 'TEACHER'];
      if (!role) reasons.push([saidIn, 'ROLE_NOT_READ', get(saidIn)]);
      const title = flat(get('title')) || (role === 'ADMIN' && !/^admin/i.test(flat(get('role'))) ? flat(get('role')) : '') || null;
      if (reasons.length) { leaveOut(sheet, row, reasons); continue; }

      seenEmails.add(email);
      staff.create.push({
        row, sheetId: sheet.sheetId, first: first.slice(0, MAX_NAME), last: last.slice(0, MAX_NAME), email, role,
        title, honorific: whole.honorific, teaches: false,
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

  // Students: every row first, then who is here already, then who is new.
  const studentRows = [];
  for (const sheet of of('students')) {
    const rows = readRows(sheet);
    const birthDate = dateReader(rows.map((r) => r.get('dateOfBirth')), now);
    for (const { row, get } of rows) {
      const read = studentFrom(get, sheet, birthDate);
      if (read.reasons.length) leaveOut(sheet, row, read.reasons);
      else studentRows.push({ sheet, row, ...read });
    }
  }
  matchStudents(studentRows, students);

  const studentPlan = { create: [], already: [] };
  const fills = [];
  const newByName = new Map();
  const newOens = new Set();
  const addressesFilled = new Set();
  for (const r of studentRows) {
    const { sheet, row, values, wrong, child } = r;
    const name = values.name;
    if (r.repeats) { leaveOut(sheet, row, [['name', 'DUPLICATE_IN_FILE', name]]); continue; }
    if (r.here) {
      // The values it doesn't have to agree on: only blanks are ever filled.
      const { student, sure } = r.here;
      const fill = {};
      for (const { targetField } of sure ? diffFillable(student, values) : []) fill[targetField] = values[targetField];
      if (fill.studentEmail) {
        const parents = [values.motherEmail, values.fatherEmail, student.mother_email, student.father_email].map((e) => String(e || '').trim().toLowerCase());
        const refused = blockedEmails.get(student.student_id)
          || (parents.includes(fill.studentEmail) ? "This is a parent's address. A student needs their own." : null)
          || (addressesFilled.has(fill.studentEmail) ? 'This address is in your lists for another student too.' : null);
        if (refused) { wrong.push(['studentEmail', 'STUDENT_EMAIL_NOT_ALLOWED', fill.studentEmail, refused]); delete fill.studentEmail; } else addressesFilled.add(fill.studentEmail);
      }
      const fields = FILL_ORDER.filter((field) => field in fill);
      if (fields.length) fills.push({ sheetId: sheet.sheetId, row, name: student.name, fields });
      for (const [field, code, value, message] of wrong) report(sheet, row, field, code, value, 2, message);
      studentPlan.already.push({ sheetId: sheet.sheetId, row, values, section: r.section, studentId: student?.student_id ?? null, fill });
      continue;
    }
    const key = nameGroup(name, values.grade);
    if ((child.oen && newOens.has(child.oen)) || (newByName.get(key) || []).some((other) => sameName(other, child) && sameChild(other, child))) { leaveOut(sheet, row, [['name', 'DUPLICATE_IN_FILE', name]]); continue; }
    newByName.set(key, [...(newByName.get(key) || []), child]);
    if (child.oen) newOens.add(child.oen);

    if (r.namesake) report(sheet, row, 'name', 'POSSIBLE_DUPLICATE', name, 2);
    const homeroom = teacherOf(r.room);
    if (r.room && !homeroom) wrong.push(['homeroomTeacher', 'HOMEROOM_NOT_FOUND', r.room]);
    for (const [field, code, value] of wrong) report(sheet, row, field, code, value, 2);
    studentPlan.create.push({ sheetId: sheet.sheetId, row, values, section: r.section, homeroom });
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
  const enrol = planEnrolment({ created: studentPlan.create, already: studentPlan.already, students, existing: term ? classes : [], made: classPlan.create });

  problems.sort((a, b) => a.tier - b.tier || order.get(a.sheetId) - order.get(b.sheetId) || (a.row ?? 0) - (b.row ?? 0));
  return {
    counts,
    ready: !problems.some((p) => p.tier === 0),
    problems: problems.map(({ tier, ...problem }) => problem),
    leftOut: KINDS.reduce((sum, kind) => sum + counts[kind].problems, 0),
    admins: staff.create.filter((p) => p.role === 'ADMIN').map((p) => ({ sheetId: p.sheetId, row: p.row, name: `${p.first} ${p.last}`, email: p.email })),
    fills,
    enrolSummary: summaryOf(enrol.joins, term),
    staff, students: studentPlan, classes: classPlan, enrol: { existing: enrol.existing },
  };
}

module.exports = { KINDS, SENTENCES, planImport, staffEmails };
