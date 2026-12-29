// services/listImport/plan.js
//
// What bringing in a batch would do, row by row. Pure: check.js reads what the
// school already has and shows this to the admin, apply.js writes exactly this.
//
// A problem either leaves its row out (rowComesIn: false: no name, no grade, an
// email that can't be used) or only the one value (true: a phone, a birth date
// or a homeroom teacher we can't read, on a student who still comes in).
//
// Nothing of one child may land on another. Blanks are filled in for a student
// who is here only when the match is certain (matchStudents): the name agrees
// in the order written, and neither the OEN nor the birth date says otherwise.

const { diffFillable } = require('../import/studentImportTarget');
const { FIELDS, missingFields, fieldOf } = require('./fields');
const { flat, clip } = require('./profile');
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
  OEN_OF_ANOTHER: () => 'This OEN is already on another student, so it was left off this one. Check both.',
  OEN_SHARED: () => 'More than one student at your school has this OEN, so we went by the name and birth date.',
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

// What else those can mean.
const OTHER_ORDER = 'Your school has a student in this grade with the same words in another order. This one comes in as a new student.';
const OTHER_ORDER_IN_LISTS = 'Your lists have the same words in another order, in the same grade. Both come in as students.';
const OEN_TWICE_IN_LISTS = 'Another student in your lists has this OEN. Both come in, so check whose it is.';
const OEN_OTHER_ORDER = 'This OEN is on a student whose name has the same words in another order. Nothing was changed.';
const OEN_OTHER_BIRTH_DATE = 'This OEN is on a student with another birth date. Nothing was changed.';
const SHARED_LEFT_OFF = 'This OEN is already on more than one student, so it was left off this one. Check them all.';
const PARENTS_ADDRESS = "This is a parent's address. A student needs their own.";
const ADDRESS_TWICE_IN_LISTS = 'This address is in your lists for another student too.';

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
/**
 * Whose name this is: the words in the order they are written, a "Last, First"
 * turned round first. A name kept at the school is read the same way, or
 * "Ali, Omar" would be Ali Omar. One with more commas is only ever itself.
 */
const whose = (raw) => { const { name } = readPersonName(raw); return name.includes(',') ? plain(name) : nameKey(name) || plain(name); };
const inOrder = (name) => name.split(' ').sort().join(' ');
const sameWords = (name, grade) => `${inOrder(name)}|${grade}`;

/** Does an OEN or a birth date say these are two children? A missing one says nothing. */
const contradicts = (a, b) => Boolean((a.oen && b.oen && a.oen !== b.oen) || (a.born && b.born && a.born !== b.born));
/** Does one of them say it is the same child? */
const agrees = (a, b) => !contradicts(a, b) && Boolean((a.oen && b.oen) || (a.born && b.born));
/** What two rows about one child know together. */
const together = (a, b) => ({ ...a, oen: a.oen || b.oen, born: a.born || b.born });

const listsBy = (items, keyOf) => { const map = new Map(); for (const item of items) { const key = keyOf(item); if (key) { if (map.has(key)) map.get(key).push(item); else map.set(key, [item]); } } return map; };

/**
 * One row of a student list -> { values, wrong, alike, reasons, section, room, rowName, child }.
 * `reasons`: why no student can be made of it. `rowName`: the name as it is written. `child`: what tells one from another.
 */
function studentFrom(get, sheet, birthDate) {
  const rowName = flat(get('name') || `${get('firstName')} ${get('lastName')}`);
  const whole = get('name') ? readPersonName(rowName, sheet.nameOrder) : { name: rowName, turned: false };
  const name = clip(whole.name, MAX_NAME);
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
    take(`${parent}Name`, clip(readPersonName(said(get(`${parent}Name`))).name, MAX_NAME));
    // Kept as typed, "ext. 12 (work)" and all: the app has no format for phones.
    const phone = flat(said(get(`${parent}Phone`)));
    if (phone.replace(/\D/g, '').length >= 7) take(`${parent}Phone`, clip(phone, 100));
    else if (phone) wrong.push([`${parent}Phone`, 'BAD_PHONE', phone]);
  }
  for (const field of ['motherEmail', 'fatherEmail', 'studentEmail']) {
    const email = emailOf(said(get(field)));
    if (EMAIL_RE.test(email)) take(field, email);
    else if (email) wrong.push([field, 'BAD_EMAIL', get(field)]);
  }
  return {
    values, wrong, alike: [], reasons, section: read.section ?? null, room: said(flat(get('homeroomTeacher'))), rowName: clip(rowName, MAX_NAME),
    child: { name: whose(name), grade: read.grade, oen: oenOf(values.oen), born: values.dateOfBirth || null, turned: whole.turned },
  };
}

/**
 * Says of each row whether its child is at the school already:
 *   here     { student, certain }. Only a certain one is filled in. `student` is null when it could be more than one
 *   alike    [field, value, message]: a new student who may be one we know (POSSIBLE_DUPLICATE)
 *   repeats  another row is the same child, and stands closer to the student who is here
 *
 * Certain: the name agrees in the order written, and neither the OEN nor the
 * birth date says otherwise. When it was only the order of the list that made
 * the name agree, one of the two has to say it is them.
 *
 * A student's OEN on a row with other words for a name is a mistake, and no
 * reason to lose the child: it is taken off the row, and said.
 */
function matchStudents(rows, students) {
  const here = students.map((student) => ({ student, name: whose(student.name), grade: student.grade, oen: oenOf(student.oen), born: student.date_of_birth || null }));
  const byOen = listsBy(here, (s) => s.oen);
  const byWords = listsBy(here, (s) => sameWords(s.name, s.grade));

  const claims = new Map(); // a student who is here -> the rows of their name
  for (const r of rows) {
    const { oen: written } = r.child;
    const holders = byOen.get(written) || [];
    let holder = holders.length === 1 ? holders[0] : null;
    if (holders.length > 1 || (holder && inOrder(holder.name) !== inOrder(r.child.name))) {
      // Somebody else's, mistyped or pasted, or a placeholder (111 111 111). It is left off, and who this is goes by the rest.
      r.wrong.push(['oen', holder ? 'OEN_OF_ANOTHER' : 'OEN_SHARED', r.values.oen]);
      delete r.values.oen;
      r.child = { ...r.child, oen: null };
      holder = null;
    } else if (holder && (holder.name !== r.child.name || contradicts(holder, r.child))) {
      r.here = { student: null, certain: false };
      r.wrong.push(['oen', 'OEN_OF_ANOTHER', r.values.oen, holder.name === r.child.name ? OEN_OTHER_BIRTH_DATE : OEN_OTHER_ORDER]);
      continue;
    }
    const words = byWords.get(sameWords(r.child.name, r.child.grade)) || [];
    const named = words.filter((s) => s.name === r.child.name);
    const possible = holder ? [holder] : named.filter((s) => !contradicts(s, r.child));
    if (!possible.length) {
      if (words.length) r.alike.push(['name', r.values.name, named.length ? undefined : OTHER_ORDER]);
      continue;
    }
    const close = possible.filter((s) => agrees(s, r.child));
    const found = possible.length === 1 ? possible[0] : close.length === 1 ? close[0] : null;
    // An OEN that was left off still says it isn't the student who has another one of their own.
    const certain = Boolean(found) && !contradicts(found, { ...r.child, oen: written }) && (!r.child.turned || agrees(found, r.child));
    r.here = { student: found?.student ?? null, certain };
    if (found) claims.set(found, [...(claims.get(found) || []), r]);
  }

  for (const [student, claimed] of claims) {
    // A certain row is theirs before any other, and among those the one that says so, wherever it is in the file.
    const rank = (r) => (r.here.certain ? 2 : 0) + (agrees(student, r.child) ? 1 : 0);
    const first = claimed.reduce((best, r) => (rank(r) > rank(best) ? r : best));
    let known = together(first.child, student);
    for (const r of claimed) {
      if (r === first) continue;
      const theirs = r.child.oen && r.child.oen === student.oen; // the same name and OEN: them again, whatever the birth date
      if (!theirs && contradicts(known, r.child)) {
        // Two children of one name. Unless something says which of them is here, nobody can tell.
        r.here = null;
        r.alike.push(['name', r.values.name]);
        if (!agrees(student, first.child)) first.here.certain = false;
      } else {
        r.repeats = true;
        known = together(known, r.child);
      }
    }
  }
}

/** The blanks a row would fill in on a student who is here: { field: value }. */
const fillOf = ({ here, values }) => (here?.certain ? Object.fromEntries(diffFillable(here.student, values).map(({ targetField }) => [targetField, values[targetField]])) : {});

/**
 * The students' own addresses that can't be used, with why: those the student
 * form would refuse for somebody who would be filled in (`blocked`, and a
 * parent's), and those two children have. What is refused for one row is
 * refused for every row that has it.
 */
function refusedEmails(rows, blocked) {
  const refused = new Map(blocked);
  const carriers = listsBy(rows, (r) => r.values.studentEmail);
  for (const r of rows) {
    const email = r.fill?.studentEmail;
    if (!email || refused.has(email)) continue;
    const parents = [r.values.motherEmail, r.values.fatherEmail, r.here.student.mother_email, r.here.student.father_email];
    if (parents.some((address) => String(address || '').trim().toLowerCase() === email)) refused.set(email, PARENTS_ADDRESS);
    else if (carriers.get(email).length > 1) refused.set(email, ADDRESS_TWICE_IN_LISTS);
  }
  return refused;
}

// ── Classes to join ───

/**
 * The section in a class's name: "Math 4A", "JK-A Math", "Math B", "Quran Girls",
 * and "Math Blue" where the lists have a section Blue. null when it says none.
 * @param {Set<string>} known  the sections of its grade in the lists, plain
 */
function sectionIn(subject, grade, known) {
  const name = plain(subject);
  const last = /(?:^|[\s-])\(?(?:(?:\d{1,2}|jk|sk)[ -]{0,3})?([a-z]|boys|girls)\)?$/.exec(name) || new RegExp(`(?<![a-z0-9])${plain(grade)}[ -]{0,3}([a-z])(?![a-z])`).exec(name);
  if (last && !(last[1] === 'k' && /k$/i.test(grade))) return last[1]; // "Arabic K" is kindergarten's, not section K's
  return [...known].find((section) => name.endsWith(` ${section}`)) ?? null;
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
 * @param {Map}   p.blockedEmails  a student's address -> why the student form would refuse it for the one it would be filled in for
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
    const shown = clip(flat(value), 120);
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
      const split = readPersonName(whole.rest, sheet.nameOrder);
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
        row, sheetId: sheet.sheetId, first: clip(first, MAX_NAME), last: clip(last, MAX_NAME), email, role,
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

  for (const r of studentRows) r.fill = fillOf(r);
  const refused = refusedEmails(studentRows.filter((r) => !r.repeats), blockedEmails);
  /** Leaves a refused address out of what is written. */
  const withoutRefused = (written, r) => {
    if (!refused.has(written.studentEmail)) return;
    r.wrong.push(['studentEmail', 'STUDENT_EMAIL_NOT_ALLOWED', written.studentEmail, refused.get(written.studentEmail)]);
    delete written.studentEmail;
  };

  const studentPlan = { create: [], already: [] };
  const fills = [];
  const [newOens, newNames] = [new Map(), new Map()]; // the children of the lists so far
  const remember = (map, key, child) => { if (key && !map.get(key)?.includes(child)) map.set(key, [...(map.get(key) || []), child]); };
  for (const r of studentRows) {
    const { sheet, row, values, wrong, child, rowName } = r;
    if (r.repeats) { leaveOut(sheet, row, [['name', 'DUPLICATE_IN_FILE', values.name]]); continue; }
    if (r.here) {
      const { student, certain } = r.here;
      withoutRefused(r.fill, r);
      const fields = FILL_ORDER.filter((field) => field in r.fill);
      const name = student?.name;
      const shown = { sheetId: sheet.sheetId, row, name, ...(rowName === name ? {} : { rowName }) };
      if (fields.length) fills.push({ ...shown, fields });
      for (const [field, code, value, message] of wrong) report(sheet, row, field, code, value, 2, message);
      if (certain) remember(newOens, child.oen, child);
      studentPlan.already.push({ ...shown, values, section: r.section, studentId: certain ? student.student_id : null, fill: r.fill });
      continue;
    }

    const group = sameWords(child.name, child.grade);
    const [withOen, withWords] = [newOens.get(child.oen) || [], newNames.get(group) || []];
    const known = [...withOen, ...withWords].find((other) => other.name === child.name && !contradicts(other, child));
    if (known) {
      leaveOut(sheet, row, [['name', 'DUPLICATE_IN_FILE', values.name]]);
      Object.assign(known, together(known, child));
      remember(newOens, known.oen, known);
      continue;
    }
    if (withOen.length) r.alike.push(['oen', values.oen, OEN_TWICE_IN_LISTS]);
    if (withWords.some((other) => other.name !== child.name)) r.alike.push(['name', values.name, OTHER_ORDER_IN_LISTS]);
    remember(newOens, child.oen, child);
    remember(newNames, group, child);

    for (const [field, value, message] of r.alike) report(sheet, row, field, 'POSSIBLE_DUPLICATE', value, 2, message);
    withoutRefused(values, r);
    const homeroom = teacherOf(r.room);
    if (r.room && !homeroom) wrong.push(['homeroomTeacher', 'HOMEROOM_NOT_FOUND', r.room]);
    for (const [field, code, value, message] of wrong) report(sheet, row, field, code, value, 2, code === 'OEN_SHARED' ? SHARED_LEFT_OFF : message);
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
      const [subject, taughtBy] = [clip(flat(get('subject')), MAX_NAME), flat(get('teacher'))];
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
  // Without a current term no class is made, so there is none to join either.
  const enrol = planEnrolment({ created: studentPlan.create, already: studentPlan.already, students, existing: term ? classes : [], made: term ? classPlan.create : [] });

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
