// services/listImport/plan.js
//
// What bringing in a batch would do, row by row. Pure: check.js reads what the
// school already has and shows this to the admin, apply.js writes exactly this.
//
// A problem either leaves its row out (rowComesIn: false: no name, no grade, an
// email that can't be used) or only the one value (true: a phone, a birth date
// or a homeroom teacher we can't read, on a student who still comes in).
//
// A student who is here is never written on. A row is passed over without a word
// only when it is certainly them (matchStudents); whatever else isn't brought in
// is said, and no OEN is given to two children.

const { missingFields, fieldOf } = require('./fields');
const { flat, clip } = require('./profile');
const { valueOf } = require('./mapper');
const { plain, nameKey, readGrade, readRole, readPersonName } = require('./values');
const { dateReader } = require('./dates');
const { staffIndex, splitHonorific, couldBeOnePerson } = require('./people');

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
  EMAIL_HELD_BY_OTHER: (_f, v) => `${quoted(v) || 'This email'} is on the account of someone with another name. Everyone needs their own email.`,
  EMAIL_OTHER_SCHOOL: (_f, v) => `${quoted(v) || 'This email'} belongs to another school.`,
  ALREADY_AS_OTHER_ROLE: (_f, v) => `${quoted(v) || 'This email'} is at your school already as a parent, or as an account that is waiting or archived. Change it on the Users page.`,
  EMAIL_NOT_ALLOWED: (_f, v) => `${quoted(v) || 'This email'} can't be used for a staff account.`,
  BAD_PHONE: (_f, v) => `${quoted(v) || 'This'} isn't a phone number.`,
  BAD_DATE: (_f, v) => `We couldn't read ${quoted(v) || 'this'} as a birth date.`,
  GENDER_NOT_READ: (_f, v) => `We couldn't read ${quoted(v) || 'this'} as a gender, so it is left blank.`,
  POSSIBLE_DUPLICATE: (_f, v) => `Your school has ${quoted(v) || 'a student with this name'} in this grade with another OEN or birth date. This one comes in as a new student.`,
  ALREADY_HERE_UNSURE: () => 'A student with a similar name is already here, so this row was not brought in. If this is a different child, add them by hand.',
  OEN_OF_ANOTHER: () => 'This OEN is already on another student, so it was left off this one. Check both.',
  OEN_SHARED: () => 'Two students in your lists have this OEN, so neither was given it. Check whose it is.',
  OEN_UNUSUAL: () => "This doesn't look like an OEN. It was kept as written.",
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
const OEN_ARCHIVED = 'This OEN is already on an archived student, so it was left off this one. Check both.';
const OEN_SHARED_HERE = 'This OEN is already on more than one student, so it was left off this one. Check them all.';
const EMAIL_TWICE = 'This email is on someone else in your lists. Everyone needs their own email.';
const PARENTS_ADDRESS = "This is a parent's address. A student needs their own.";
const ADDRESS_TWICE = 'This address is in your lists for another student too, so neither was given it.';
const STUDENTS_ADDRESS = 'Another student at your school has this address.';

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

/** An OEN as it is compared, whatever a school writes in that column: "S-1001" and "s 1001" are one, "0012" is "12". null for a blank. */
const oenKey = (text) => plain(String(text ?? '').normalize('NFKC')).replace(/[^\p{L}\p{N}]+/gu, '').replace(/^0+(?=.)/, '') || plain(text) || null;
const looksLikeOen = (text) => /^(?!0+$)\d{9}$/.test(String(text).replace(/[\s.-]/g, ''));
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

const TWO_NAMES = /[;/]/; // "Omar / Ali": a cell that may be about two children
/** What tells one child from another. `unread`: there is a birth date, and we can't read it. */
const childOf = ({ name, grade, oen, born, written = name, unread = false }) => ({ name: whose(name), grade, oen: oenKey(oen), born: born || null, odd: TWO_NAMES.test(flat(written)), unread });

const listsBy = (items, keyOf) => { const map = new Map(); for (const item of items) { const key = keyOf(item); if (key) { if (map.has(key)) map.get(key).push(item); else map.set(key, [item]); } } return map; };

/**
 * One row of a student list -> { values, wrong, reasons, section, room, child }.
 * `reasons`: why no student can be made of it. `wrong`: what of it is left out of a new student.
 */
function studentFrom(get, sheet, birthDate) {
  const written = flat(get('name') || `${get('firstName')} ${get('lastName')}`);
  const name = clip(get('name') ? readPersonName(written, sheet.nameOrder).name : written, MAX_NAME);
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
    values, wrong, reasons, section: read.section ?? null, room: said(flat(get('homeroomTeacher'))),
    child: childOf({ name, written, grade: read.grade, oen: values.oen, born: values.dateOfBirth, unread: Boolean(born) && !values.dateOfBirth }),
  };
}

/** Is this certainly the student? The name agrees in the order written, and nothing says otherwise or can't be read. */
const isCertain = (student, child) => student.name === child.name && !contradicts(student, child) && !student.odd && !child.odd && !(child.unread && student.born);

/**
 * Says of each row whether its child is at the school already:
 *   here      { studentId }: certainly this student, or null for "somebody like them": not brought in, and said
 *   repeats   true: another row stands for that student, and this is the same child again
 *   alike     why it may be one we know (POSSIBLE_DUPLICATE), of a row that is a new student
 *   heldBy    the students whose OEN it carries, when it is none of theirs
 */
function matchStudents(rows, students) {
  const here = students.map((s) => ({ ...childOf({ name: s.name, grade: s.grade, oen: s.oen, born: s.date_of_birth }), id: s.student_id, archived: Boolean(s.archived) }));
  const byOen = listsBy(here, (s) => s.oen);
  const byWords = listsBy(here.filter((s) => !s.archived), (s) => sameWords(s.name, s.grade));

  const claims = new Map(); // a student who is here -> the rows that are certainly them
  for (const r of rows) {
    r.alike = [];
    const holders = byOen.get(r.child.oen) || [];
    let possible = holders.filter((s) => !s.archived && inOrder(s.name) === inOrder(r.child.name)); // their OEN, their words
    if (!possible.length) {
      if (holders.length) r.heldBy = holders;
      const words = byWords.get(sameWords(r.child.name, r.child.grade)) || [];
      const named = words.filter((s) => s.name === r.child.name);
      // An OEN that is somebody else's is a mistake on the row, and doesn't say this is another child.
      const child = r.heldBy ? { ...r.child, oen: null } : r.child;
      possible = named.filter((s) => !contradicts(s, child));
      if (!possible.length) {
        if (words.length) r.alike.push(named.length ? undefined : OTHER_ORDER);
        continue;
      }
    }
    const certain = possible.filter((s) => isCertain(s, r.child));
    const told = certain.filter((s) => agrees(s, r.child));
    const found = certain.length === 1 ? certain[0] : told.length === 1 ? told[0] : null;
    r.here = { studentId: found?.id ?? null };
    if (found) claims.set(found, [...(claims.get(found) || []), r]);
  }

  // One row stands for a student: the one whose OEN or birth date says so, wherever it is in the file.
  for (const [student, claimed] of claims) {
    const first = claimed.find((r) => agrees(student, r.child)) || claimed[0];
    let known = together(first.child, student);
    for (const r of claimed) {
      if (r === first) continue;
      const theirs = r.child.oen && r.child.oen === student.oen;
      if (!theirs && contradicts(known, r.child)) {
        // Two children of one name. When nothing says which of them is here, nobody can tell.
        r.here = null;
        r.alike.push(undefined);
        if (!agrees(student, first.child)) first.here.studentId = null;
      } else {
        r.repeats = true;
        known = together(known, r.child);
      }
    }
  }
}

/** The OENs that two different children of the lists carry: by the name in the order written, or the birth date. */
function contestedOens(rows) {
  const out = new Set();
  for (const [oen, carriers] of listsBy(rows, (r) => r.child.oen)) {
    const different = (of) => new Set(carriers.map((r) => r.child[of]).filter(Boolean)).size > 1;
    if (different('name') || different('born')) out.add(oen);
  }
  return out;
}

/** Why a new student can't have this address as their own, or null. `fresh`: the new students' rows. */
function addressRule(rows, fresh, students) {
  const address = (text) => String(text ?? '').trim().toLowerCase();
  const parents = new Set([...rows.flatMap((r) => [r.values.motherEmail, r.values.fatherEmail]), ...students.flatMap((s) => [address(s.mother_email), address(s.father_email)])].filter(Boolean));
  const theirs = new Set(students.map((s) => address(s.student_email)).filter(Boolean));
  const carriers = listsBy(fresh, (r) => r.values.studentEmail);
  return (email) => (parents.has(email) ? PARENTS_ADDRESS : theirs.has(email) ? STUDENTS_ADDRESS : carriers.get(email)?.length > 1 ? ADDRESS_TWICE : null);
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
  const own = ({ grade, section }) => ({ grade, section: section ? plain(section) : null });
  const theNew = created.map(({ values, section }) => own({ grade: values.grade, section }));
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
 * @param {Array} p.students  the year's students, archived ones too: { student_id, name, grade, oen, date_of_birth: 'YYYY-MM-DD'|null,
 *                            student_email, mother_email, father_email, archived }
 * @param {Array} p.people    the school's teaching staff: { id, first, last, email }
 * @param {Array} p.classes   the current term's classes: { class_id, subject, grade, teacher_id }
 * @param {Map}   p.holders   who holds each of staffEmails(): { owner: true } the platform owner's, { userId, name } a staff
 *                            account of this school, { otherRole: true } another account of it (a parent, one waiting for
 *                            approval, an archived one), {} another school's. Not in it: free.
 * @param {object|null} p.term  the year's current term
 * @returns {{ counts, problems, leftOut, ready, admins, enrolSummary, staff: { create }, students: { create, already }, classes: { create }, enrol: { existing } }}
 *   `problems` is all of them, in the order to show; `admins` who would get an administrator account; new students are
 *   named by their place in students.create; `already` has a studentId only where the match is certain
 */
function planImport({ sheets, students, people, classes, holders, term, now = new Date() }) {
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
    for (const [field, code, value, message] of reasons) report(sheet, row, field, code, value, 1, message);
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
  const nobody = []; // the names of people we have no account for: no class or homeroom of theirs may go to somebody else
  const seenEmails = new Map(); // -> the name it came with
  for (const sheet of of('staff')) {
    for (const { row, get } of readRows(sheet)) {
      const email = emailOf(get('email'));
      const whole = splitHonorific(get('fullName') || get('firstName'));
      const split = readPersonName(whole.rest, sheet.nameOrder);
      const [first, last] = get('fullName') ? [split.firstName, split.lastName] : [whole.rest, flat(get('lastName'))];
      const name = `${first} ${last}`.trim();
      const holder = holders.get(email);
      const reasons = [];
      if (holder?.userId) {
        if (!name || couldBeOnePerson(name, holder.name)) {
          counts.staff.already += 1;
          if (name) aliases.push([name, holder.userId]);
          continue;
        }
        reasons.push(['email', 'EMAIL_HELD_BY_OTHER', email]);
      }
      if (!email) reasons.push(['email', 'MISSING_EMAIL']);
      else if (!EMAIL_RE.test(email)) reasons.push(['email', 'BAD_EMAIL', get('email')]);
      else if (holder?.otherRole) reasons.push(['email', 'ALREADY_AS_OTHER_ROLE', email]);
      else if (holder && !holder.userId) reasons.push(['email', holder.owner ? 'EMAIL_NOT_ALLOWED' : 'EMAIL_OTHER_SCHOOL', email]);
      else if (seenEmails.has(email)) reasons.push(couldBeOnePerson(name, seenEmails.get(email)) ? ['email', 'DUPLICATE_IN_FILE', email] : ['email', 'EMAIL_HELD_BY_OTHER', email, EMAIL_TWICE]);
      if (!first || !last) {
        const inHalves = !get('fullName') && Object.values(sheet.mapping).includes('lastName');
        reasons.push([inHalves ? (first ? 'lastName' : 'firstName') : 'fullName', 'MISSING_NAME']);
      }
      // With no role in the row, the job title says it; only a row with neither is a teacher without a word.
      const [saidIn, role] = get('role') ? ['role', valueOf('role', get('role'), sheet.valueMaps)] : ['title', get('title') ? readRole(get('title')) : 'TEACHER'];
      if (!role) reasons.push([saidIn, 'ROLE_NOT_READ', get(saidIn)]);
      const title = flat(get('title')) || (role === 'ADMIN' && !/^admin/i.test(flat(get('role'))) ? flat(get('role')) : '') || null;
      if (reasons.length) {
        leaveOut(sheet, row, reasons);
        if (name) nobody.push(name);
        continue;
      }

      seenEmails.set(email, name);
      staff.create.push({
        row, sheetId: sheet.sheetId, first: clip(first, MAX_NAME), last: clip(last, MAX_NAME), email, role,
        title, honorific: whole.honorific, teaches: false,
      });
    }
  }
  counts.staff.create = staff.create.length;
  const teachers = staffIndex([...people, ...staff.create.map((person) => ({ planned: person, first: person.first, last: person.last, email: person.email }))]);
  for (const [name, userId] of aliases) { const here = people.find((p) => p.id === userId); if (here) teachers.alias(name, here); }
  for (const name of nobody) teachers.without(name);
  /** Someone who can lead a class or a homeroom, or null. An administrator the lists give one to teaches. */
  const teacherOf = (raw) => {
    const found = raw ? teachers.find(raw) : null; // null as well for somebody we have no account for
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

  const contested = contestedOens(studentRows.filter((r) => !r.heldBy));

  const studentPlan = { create: [], already: [] };
  const [fresh, byOen, byWords] = [[], new Map(), new Map()]; // new students, and the children of the lists so far
  const owners = new Map(); // an OEN -> the child of the lists who has it: no two get one
  const remember = (map, key, child) => { if (key && !map.get(key)?.includes(child)) map.set(key, [...(map.get(key) || []), child]); };
  for (const r of studentRows) {
    const { sheet, row, values } = r;
    if (r.repeats) { leaveOut(sheet, row, [['name', 'DUPLICATE_IN_FILE', values.name]]); continue; }
    if (r.here) {
      const { studentId } = r.here;
      if (!studentId) report(sheet, row, 'name', 'ALREADY_HERE_UNSURE', values.name, 1);
      else if (contested.has(r.child.oen)) report(sheet, row, 'oen', 'OEN_SHARED', values.oen, 2);
      else if (r.child.oen) owners.set(r.child.oen, r.child);
      studentPlan.already.push({ sheetId: sheet.sheetId, row, grade: values.grade, section: r.section, studentId });
      continue;
    }

    const shared = contested.has(r.child.oen);
    const child = r.heldBy || shared ? { ...r.child, oen: null } : r.child;
    const words = sameWords(child.name, child.grade);
    const alike = byWords.get(words) || [];
    // Nobody of another name or birth date carries this OEN, or it would be contested: whoever has it is this child.
    const known = owners.get(child.oen) ?? [...(byOen.get(child.oen) || []), ...alike].find((other) => other.name === child.name && !contradicts(other, child));
    if (known) {
      leaveOut(sheet, row, [['name', 'DUPLICATE_IN_FILE', values.name]]);
      Object.assign(known, together(known, child));
      remember(byOen, known.oen, known);
      continue;
    }
    if (alike.some((other) => other.name !== child.name)) r.alike.push(OTHER_ORDER_IN_LISTS);
    if (child.oen) owners.set(child.oen, child);
    remember(byWords, words, child);
    fresh.push(r);

    for (const message of r.alike) report(sheet, row, 'name', 'POSSIBLE_DUPLICATE', values.name, 2, message);
    if (r.heldBy) {
      const [first, second] = r.heldBy;
      if (second) report(sheet, row, 'oen', 'OEN_SHARED', values.oen, 2, OEN_SHARED_HERE);
      else report(sheet, row, 'oen', 'OEN_OF_ANOTHER', values.oen, 2, first.archived ? OEN_ARCHIVED : undefined);
    } else if (shared) report(sheet, row, 'oen', 'OEN_SHARED', values.oen, 2);
    else if (values.oen && !looksLikeOen(values.oen)) report(sheet, row, 'oen', 'OEN_UNUSUAL', values.oen, 2);
    if (!child.oen) delete values.oen;
  }

  const refusalOf = addressRule(studentRows, fresh, students);
  for (const { sheet, row, values, wrong, section, room } of fresh) {
    const refusal = values.studentEmail && refusalOf(values.studentEmail);
    if (refusal) { wrong.push(['studentEmail', 'STUDENT_EMAIL_NOT_ALLOWED', values.studentEmail, refusal]); }
    const homeroom = teacherOf(room);
    if (room && !homeroom) wrong.push(['homeroomTeacher', 'HOMEROOM_NOT_FOUND', room]);
    for (const [field, code, value, message] of wrong) report(sheet, row, field, code, value, 2, message);
    const { studentEmail, ...others } = values;
    studentPlan.create.push({ sheetId: sheet.sheetId, row, values: refusal ? others : values, section, homeroom });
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
    enrolSummary: summaryOf(enrol.joins, term),
    staff, students: studentPlan, classes: classPlan, enrol: { existing: enrol.existing },
  };
}

module.exports = { KINDS, SENTENCES, planImport, staffEmails };
