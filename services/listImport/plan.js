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
const { plain, readGrade, readRole, readPersonName } = require('./values');
const { ELEMENTARY_GRADES, isSecondary } = require('../../utils/gradeRank');
const { dateReader } = require('./dates');
const { MAX_PLACES } = require('./rules');
const { MAX_NAME, isEmail, readRows, unreadRows, said, emailOf, gradeOf, addressesIn } = require('./cells');
const { planParents } = require('./planParents');
const { staffDirectory, splitHonorific, readStaffName, isSamePerson } = require('./people');
const { writtenOen, looksLikeOen, childOf, listsBy, matchStudents, contestedOens, repeatsIn, alikeAmong } = require('./sameChild');

const KINDS = ['students', 'staff', 'parents', 'classes'];

const gradeName = (grade) => (/^\d/.test(grade) ? `Grade ${grade}` : grade);
const inAnotherGrade = (grades) => `A student with this name is already here in ${grades.map(gradeName).join(' and ') || 'another grade'}. If this is the same child, change their grade there instead.`;
const ENCODING_UNSURE = 'Some names may not have been read correctly. Save the file as .xlsx or UTF-8 and bring it in again.';
const quoted = (value) => (value ? `“${value}”` : '');
const NOBODY = (v) => `We couldn't find ${quoted(v) || 'this teacher'} among your staff. Use a full name, an email, or a title and last name (Ms. Khan).`;
/** What each code says. The web has its own sentences for these; this one is for any other reader. */
const SENTENCES = Object.freeze({
  MISSING_NAME: () => 'There is no full name in this row.',
  MISSING_GRADE: () => 'There is no grade in this row.',
  GRADE_NOT_READ: (_f, v) => `We couldn't read ${quoted(v) || 'what is there'} as a grade.`,
  GRADE_OUTSIDE_RANGE: (_f, v) => `${v ? `${quoted(v)}: ` : ''}SchoolMule starts at JK.`,
  GRADE_NOT_OFFERED: (_f, v) => `${v ? `${quoted(v)}: ` : ''}your school doesn't have this grade on SchoolMule. Turn on high school, or raise your highest grade, in School Settings.`,
  MISSING_EMAIL: () => 'There is no email in this row. Staff sign in with theirs.',
  BAD_EMAIL: (_f, v) => `${quoted(v) || 'This'} isn't a whole email address.`,
  POSSIBLE_DUPLICATE_STAFF: (_f, v) => `${quoted(v) || 'Someone of this name'} has a staff account at your school with another email. This row makes a second one. If it is the same person, use the email of that account in your list.`,
  EMAIL_HELD_BY_OTHER: (_f, v) => `${quoted(v) || 'This email'} is on the account of someone with another name. Everyone needs their own email.`,
  EMAIL_OTHER_SCHOOL: (_f, v) => `${quoted(v) || 'This email'} belongs to another school.`,
  ALREADY_AS_OTHER_ROLE: (_f, v) => `${quoted(v) || 'This email'} is at your school already as a parent, or as an account that is waiting or archived. Change it on the Users page.`,
  EMAIL_NOT_ALLOWED: (_f, v) => `${quoted(v) || 'This email'} can't be used for a staff account.`,
  BAD_PHONE: (_f, v) => `${quoted(v) || 'This'} isn't a phone number.`,
  BAD_DATE: (_f, v) => `We couldn't read ${quoted(v) || 'this'} as a birth date.`,
  GENDER_NOT_READ: (_f, v) => `We couldn't read ${quoted(v) || 'this'} as a gender, so it is left blank.`,
  POSSIBLE_DUPLICATE: (_f, v) => `Your school has ${quoted(v) || 'a student with this name'} in this grade with another OEN or birth date. This one comes in as a new student.`,
  SAME_NAME_OTHER_GRADE: () => inAnotherGrade([]),
  ALREADY_HERE_UNSURE: () => 'A student with a similar name is already here, so this row was not brought in. If this is a different child, add them by hand.',
  OEN_OF_ANOTHER: () => 'This OEN is already on another student, so it was left off this one. Check both.',
  ROWS_WITHOUT_MAPPED_DATA: (_f, v) => `${v} ${v === '1' ? 'row has' : 'rows have'} nothing in the columns you chose, so ${v === '1' ? 'it was' : 'they were'} not brought in.`,
  OEN_SHARED: () => 'Two students in your lists have this OEN, so neither was given it. Check whose it is.',
  OEN_UNUSUAL: () => "This doesn't look like an OEN. It was kept as written.",
  STUDENT_EMAIL_NOT_ALLOWED: () => "This address can't be used for the student, so it is left out.",
  SECTION_CONFLICT: () => "The grade and the section column don't say the same section. The section column was used.",
  SECTION_NOT_READ: (_f, v) => `We couldn't read ${quoted(v) || 'this'} as a section, so this student joins only classes without one.`,
  HOMEROOM_NOT_FOUND: (_f, v) => NOBODY(v),
  ROLE_NOT_READ: (f, v) => `We couldn't tell if ${quoted(v) || 'this person'} is a teacher or an administrator.${f === 'role' ? '' : ' Choose Role for this column to say which.'}`,
  MISSING_PARENT_EMAIL: () => 'There is no email for this parent. Parents sign in with theirs.',
  CHILD_MISSING: () => 'There is no child in this row.',
  CHILD_NOT_FOUND: (_f, v) => `We couldn't find ${quoted(v) || 'this child'} among your students. Write the name as it is on the Students page.`,
  CHILD_SEVERAL: (_f, v) => `Your school has more than one student called ${quoted(v)}. Put their grade in the list, or link this parent by hand.`,
  CHILD_OTHER_GRADE: (_f, v) => `${quoted(v) || 'This child'} is at your school in another grade than your list says. Check which one is right.`,
  EMAIL_IS_STUDENTS: (_f, v) => `${quoted(v) || 'This address'} is a student's own. A parent needs theirs.`,
  PARENT_ACCOUNT_CLOSED: (_f, v) => `${quoted(v) || 'This address'} has an account at your school that can't be linked to a child right now.`,
  ONE_EMAIL_TWO_PARENTS: (_f, v) => `${quoted(v) || 'This address'} is beside two parents in your lists. They share one account, in the first one's name.`,
  PARENT_TAKEN_OFF: (_f, v) => `Your school took ${quoted(v) || 'this parent'} off this child, so the list doesn't put them back. If they belong there again, add them in Parent Relations.`,
  MISSING_SUBJECT: () => 'There is no subject in this row.',
  MISSING_TEACHER: () => 'There is no teacher in this row. Every class needs one.',
  TEACHER_NOT_FOUND: (_f, v) => NOBODY(v),
  TEACHER_DOES_NOT_TEACH: (_f, v) => `${quoted(v) || 'This person'} is at your school, but their account isn't marked as teaching. Turn on Also teaches on the Users page first.`,
  CLASS_EXISTS_OTHER_TEACHER: () => 'Your school has this class in the current term already, with another teacher. It was left as it is.',
  DUPLICATE_IN_FILE: () => 'This is in your lists more than once. It comes in once.',
  NO_MAPPING_FOR_REQUIRED: (f) => `No column is chosen for ${f ? `the ${f}` : 'something every row needs'}.`,
  STAFF_LIMIT: (_f, v) => `Your school can add ${v || 'no'} more staff today, and these lists have more. Bring in fewer now, and the others tomorrow.`,
  TOO_MANY_PLACES: (_f, v) => `These lists would put students into classes ${Number(v).toLocaleString('en-CA')} times. Bring them in as smaller lists, or give classes their sections.`,
  ENCODING_UNSURE: () => ENCODING_UNSURE,
  NO_ACTIVE_TERM: () => "Your school has no current term, so classes can't be made yet. Set one in School Settings.",
});

// What else those can mean. Why a name on a list is nobody's (people.js find):
const WHY_NOBODY = Object.freeze({
  SEVERAL: (v) => `${quoted(v)} could be more than one person at your school or in your lists. Write their email or full name.`,
  LEFT_OUT: (v) => `${quoted(v)} is in your staff list, but that row was not brought in. Put it right, or add them by hand.`,
  ARCHIVED: (v) => `${quoted(v)} has an account that is archived.`,
  WAITING: (v) => `${quoted(v)} has an account that is waiting for approval.`,
});
const nearlyNamed = (name) => `Your school has a staff account for ${quoted(name)}, nearly the same name, with another email. This row makes a second one. If it is the same person, use the email of that account in your list.`;
const staffLimit = (room, wanted) => (room
  ? `Your school can add ${room} more staff today, and these lists have ${wanted} new ones. Bring in ${room} now, and the others tomorrow.`
  : `Your school can't add more staff today. Leave the staff list out for now, and bring it in tomorrow.`);
// Who a new student may be the same as (sameChild.js).
const ALIKE = Object.freeze({
  school: {
    name: undefined, // the code's own sentence
    order: 'Your school has a student in this grade with the same words in another order. This one comes in as a new student.',
    link: 'Your school has a student with a similar name and the same birth date or OEN. This one comes in as a new student.',
  },
  archived: 'Your school has an archived student who may be the same child. This one comes in as a new student.',
  lists: {
    name: 'Your lists have this name more than once in this grade, with another OEN or birth date. Each comes in as a student.',
    order: 'Your lists have the same words in another order, in the same grade. Both come in as students.',
    link: 'Your lists have a similar name with the same birth date or OEN. Both come in as students.',
  },
});
const OEN_WRONG = 'This OEN is on another student at your school, so your list has it wrong here. Nothing was changed.';
const OEN_KEPT = 'This student already has this OEN and keeps it. The other row in your lists with it came in without it.';
const OEN_ARCHIVED = 'This OEN is already on an archived student, so it was left off this one. Check both.';
const OEN_SHARED_HERE = 'This OEN is already on more than one student, so it was left off this one. Check them all.';
const EMAIL_TWICE = 'This email is on someone else in your lists. Everyone needs their own email.';
const PARENTS_ADDRESS = "This is a parent's address. A student needs their own.";
const ADDRESS_TWICE = 'This address is in your lists for another student too, so neither was given it.';
const STUDENTS_ADDRESS = 'Another student at your school has this address.';

const NO_SECTION = /^(?:n\/?a|none|nil|null|[-.?]+|tb[ad]|unknown)$/i;
/** What a student's own section column says: { section }, or null for one we can't read. "A", "Sec. A", "(a)", "4A" beside Grade 4. */
function sectionFrom(raw, grade) {
  const typed = flat(raw);
  if (!typed || NO_SECTION.test(typed)) return { section: null };
  const code = typed.replace(/^(?:class )?(?:section|sec|division|stream|groupe?)\b/i, '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  const inside = readGrade(code);
  if (inside.section && (inside.grade || inside.outside)) return inside.grade === grade ? { section: inside.section } : null;
  return /^(?:[\p{L}\p{N}]{1,4}|girls)$/iu.test(code) ? { section: code } : null;
}

/** A staff row's name: { first, last, honorific }. Two columns are taken as they are; one is split. */
const staffName = (get, order) => {
  if (get('fullName')) return readStaffName(get('fullName'), order);
  const { rest, honorific } = splitHonorific(get('firstName'));
  return { first: rest, last: flat(get('lastName')), honorific };
};

/** Every address on the staff lists, and on the lists of parents. */
const staffEmails = (sheets) => addressesIn(sheets, 'staff', ['email']);
const parentEmails = (sheets) => addressesIn(sheets, 'parents', ['parentEmail', 'secondEmail']);

// ── Students ───

/**
 * One row of a student list -> { values, wrong, reasons, section, room, child }.
 * `reasons`: why no student can be made of it. `wrong`: what of it is left out of a new student.
 */
function studentFrom(get, sheet, birthDate, grades) {
  const written = flat(get('name') || `${get('firstName')} ${get('lastName')}`);
  const name = clip(get('name') ? readPersonName(written, sheet.nameOrder).name : written, MAX_NAME);
  const read = gradeOf(get('grade'), sheet, grades);
  const reasons = [];
  if (!name) reasons.push(['name', 'MISSING_NAME']);
  if (read.code) reasons.push(['grade', read.code, get('grade')]);

  const values = { name, grade: read.grade };
  const wrong = [];
  const take = (field, value) => { if (value) values[field] = value; };
  const gender = said(flat(get('gender')));
  take('gender', gender && valueOf('gender', gender, sheet.valueMaps));
  if (gender && !values.gender) wrong.push(['gender', 'GENDER_NOT_READ', gender]);
  take('oen', writtenOen(get('oen')));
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
    if (isEmail(email)) take(field, email);
    else if (email) wrong.push([field, 'BAD_EMAIL', get(field)]);
  }
  // The section beside the grade behaves as one inside it ("4" and "A" are "4A"), and wins over that one.
  const beside = sectionFrom(get('section'), read.grade);
  if (!beside) wrong.push(['section', 'SECTION_NOT_READ', get('section'), read.section ? `We couldn't read ${quoted(clip(flat(get('section')), MAX_NAME))} as a section, so the one in the grade was used.` : null]);
  else if (beside.section && read.section && plain(beside.section) !== plain(read.section)) wrong.push(['section', 'SECTION_CONFLICT', `${get('grade')}, ${get('section')}`]);
  return {
    values, wrong, reasons, section: beside?.section ?? read.section ?? null, room: said(flat(get('homeroomTeacher'))),
    child: childOf({ name, written, grade: read.grade, oen: values.oen, born: values.dateOfBirth, unread: Boolean(born) && !values.dateOfBirth }),
  };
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
  for (let at = name.indexOf(' '); at >= 0; at = name.indexOf(' ', at + 1)) if (known.has(name.slice(at + 1))) return name.slice(at + 1);
  return null;
}

/**
 * Which class this is: the words of its name in any order, without its grade,
 * which stands beside it. "4A Math" and "Math A" of Grade 4 are one class.
 */
function classIs(name, grade) {
  const own = plain(grade);
  const words = plain(name).split(/[^\p{L}\p{N}]+/u).filter((w) => w && w !== own && !/^(?:grade|gr|section|sec)$/.test(w))
    .map((w) => (w.startsWith(own) && /^[a-z]$/.test(w.slice(own.length)) ? w.slice(own.length) : w));
  return `${words.sort().join(' ') || plain(name)}|${grade}`;
}

/**
 * Who joins which class of the current term. A new student joins the classes of
 * their grade that have no section, and those of their own section. Without a
 * section they join none that has one: nobody can say which is theirs. A class
 * made in the same drop takes the students who are here by the same rule.
 * @returns {{ existing: Array<{ classId, newStudents }>, joins: number[], places: number, unplaced: { fresh: number, here: number } }}
 *   `places`: how many places in classes that fills, all told
 *   `unplaced`: who has no section where their grade has classes with one
 */
function planEnrolment({ created, already, students, existing, made }) {
  const own = ({ grade, section }) => ({ grade, section: section ? plain(section) : null });
  const theNew = created.map(({ values, section }) => own({ grade: values.grade, section }));
  const listed = new Map(already.filter((r) => r.studentId).map((r) => [r.studentId, own(r).section]));
  const theOld = students.map((s) => ({ id: s.student_id, grade: s.grade, section: listed.get(s.student_id) ?? null }));

  const sections = new Map(); // grade -> the sections the lists speak of
  for (const { grade, section } of [...theNew, ...already.map(own), ...made.map(own)]) if (section) sections.set(grade, (sections.get(grade) || new Set()).add(section));
  const sectionOf = (c) => sectionIn(c.subject, c.grade, sections.get(c.grade) || new Set());
  const all = [
    ...existing.map((c) => ({ id: c.class_id, grade: c.grade, section: sectionOf(c) })),
    ...made.map((c) => ({ made: c, grade: c.grade, section: own(c).section ?? sectionOf(c) })),
  ];
  // In high school a student takes their own courses, so the grade alone puts nobody in a class.
  const fits = (cls, s) => cls.grade === s.grade && (cls.section ? cls.section === s.section : !isSecondary(cls.grade));
  const joins = created.map(() => 0);
  const joined = [];
  let places = 0;
  for (const cls of all) {
    const newStudents = theNew.flatMap((s, i) => (fits(cls, s) ? [i] : []));
    for (const i of newStudents) joins[i] += 1;
    const studentIds = cls.made ? theOld.filter((s) => fits(cls, s)).map((s) => s.id) : [];
    places += newStudents.length + studentIds.length;
    if (cls.made) Object.assign(cls.made, { newStudents, studentIds });
    else if (newStudents.length) joined.push({ classId: cls.id, newStudents });
  }
  const without = (people, classes) => { const grades = new Set(classes.filter((c) => c.section).map((c) => c.grade)); return people.filter((s) => !s.section && grades.has(s.grade)).length; };
  return { existing: joined, joins, places, unplaced: { fresh: without(theNew, all), here: without(theOld, all.filter((c) => c.made)) } };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
/**
 * What an admin reads about it: how many classes the new students join, who
 * has no section to go by, and which new classes take students who are here
 * already. null when there is nothing to say.
 */
function summaryOf({ joins, unplaced }, made, term, highSchoolTerm) {
  const lines = [];
  if (joins.length) {
    const most = Math.max(...joins);
    const none = joins.filter((n) => n === 0).length;
    lines.push(most
      ? `New students join ${joins.every((n) => n === most) ? '' : 'up to '}${plural(most, 'class', 'classes')} each in ${highSchoolTerm ? 'the terms that are on now' : term.name}${none ? `; ${none} of ${joins.length} ${none === 1 ? 'has' : 'have'} none to join yet` : ''}.`
      : 'There are no classes for the new students to join yet.');
  }
  if (unplaced.fresh) lines.push(`${plural(unplaced.fresh, 'student has', 'students have')} no section in your list, so they were not put in sectioned classes.`);
  if (unplaced.here) lines.push(`${plural(unplaced.here, 'student who is here already has', 'students who are here already have')} no section in your lists, so they were not put in the new sectioned classes.`);
  const empty = made.filter((c) => isSecondary(c.grade) && !c.newStudents?.length && !c.studentIds?.length).length;
  if (empty) lines.push(`${plural(empty, 'high school class starts', 'high school classes start')} empty: add each student to the courses they take.`);
  const taking = made.filter((c) => c.studentIds?.length);
  if (taking.length > 3) lines.push(`${taking.length} of the new classes will also take students who are here already, ${plural(new Set(taking.flatMap((c) => c.studentIds)).size, 'student', 'students')} in all.`);
  else for (const c of taking) lines.push(`The new class ${quoted(c.subject)} will also take ${plural(c.studentIds.length, `${gradeName(c.grade)} student who is`, `${gradeName(c.grade)} students who are`)} here already.`);
  return lines.join(' ') || null;
}

const MAKE_SURE = new Set(['ENCODING_UNSURE', 'POSSIBLE_DUPLICATE', 'POSSIBLE_DUPLICATE_STAFF', 'SAME_NAME_OTHER_GRADE', 'OEN_OF_ANOTHER', 'OEN_SHARED', 'CHILD_NOT_FOUND', 'CHILD_SEVERAL', 'CHILD_OTHER_GRADE', 'ONE_EMAIL_TWO_PARENTS', 'PARENT_TAKEN_OFF', 'EMAIL_HELD_BY_OTHER']);
/** Problems of rows that come in, as what to do about them: a person or a list to look at, not a value that was left blank. */
const LOOK_AT = new Set([...MAKE_SURE, 'SECTION_CONFLICT', 'SECTION_NOT_READ', 'OEN_UNUSUAL']);
/** The order to show them in: what blocks, rows left out, who may be who, values left out, and what only looks odd. */
const placeOf = ({ tier, code }) => (tier < 2 ? tier : MAKE_SURE.has(code) ? 2 : code === 'OEN_UNUSUAL' ? 4 : 3);

/**
 * @param {object} p
 * @param {Array} p.sheets    batches.loadBatch's sheets
 * @param {Array} p.students  the year's students, archived ones too: { student_id, name, grade, oen, date_of_birth: 'YYYY-MM-DD'|null,
 *                            student_email, mother_name, mother_email, father_name, father_email, archived }
 * @param {Array} p.people    every staff account of the school: { id, first, last, email, teaches, archived, waiting }
 * @param {Array} p.classes   the current term's classes: { class_id, subject, grade, teacher_id }
 * @param {Map}   p.holders   who holds each of staffEmails(): { owner: true } the platform owner's, { userId } a staff
 *                            account of this school, { otherRole: true } another account of it (a parent, one waiting for
 *                            approval, an archived one), {} another school's. Not in it: free.
 * @param {Map}   [p.parentHolders]  who holds each of parentEmails(), as planParents.js reads it
 * @param {Set}   [p.removed]  `${studentId}|${email}` of every parent the office took off a child
 * @param {Set}   [p.links]   `${studentId}|${userId}` of the parents who are linked already
 * @param {object|null} p.term  the year's current term
 * @param {object|null} p.highSchoolTerm  the high school's own, where it has one
 * @param {string[]} [p.offered]  the grades this school has (JK to 8, more with high school on)
 * @param {number|null} [p.staffRoom]  how many staff accounts a school on trial may still make today; null: no limit
 * @returns {{ counts, problems, problemCounts, leftOut, ready, newStudents, newStaff, newParents, admins, classPlan, enrolSummary, staff: { create }, students: { create, already }, parents: { people }, classes: { create }, enrol: { existing } }}
 *   `problems` is all of them, in the order to show; `admins` who would get an administrator account; new students are
 *   named by their place in students.create; `already` has a studentId only where the match is certain
 */
function planImport({ sheets, students, people, classes, holders, parentHolders = new Map(), links = new Set(), removed = new Set(), term, highSchoolTerm = null, offered = ELEMENTARY_GRADES, staffRoom = null, now = new Date() }) {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, { create: 0, ...(kind === 'parents' ? { linked: 0 } : {}), already: 0, problems: 0 }]));
  const problems = [];
  const order = new Map(sheets.map((s, i) => [s.sheetId, i]));
  const names = new Map(); // whom or what a row is about, for whoever reads its problems
  const isAbout = (sheet, row, name) => { if (name) names.set(`${sheet.sheetId}|${row}`, clip(flat(name), MAX_NAME)); };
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
  for (const sheet of usable.filter((s) => s.textUnsure)) report(sheet, null, null, 'ENCODING_UNSURE', '', 2);
  for (const sheet of usable) { const unread = unreadRows(sheet); if (unread) report(sheet, null, null, 'ROWS_WITHOUT_MAPPED_DATA', String(unread), 1); }

  // Staff first: a class or a homeroom may name someone from the same drop.
  const staff = { create: [] };
  const directory = staffDirectory(people);
  for (const sheet of of('staff')) {
    for (const { row, get } of readRows(sheet)) {
      const email = emailOf(get('email'));
      const { first, last, honorific } = staffName(get, sheet.nameOrder);
      const name = { first, last, email };
      isAbout(sheet, row, `${first} ${last}`);
      const holder = holders.get(email);
      const reasons = [];
      if (holder?.userId && (first || last)) {
        if (isSamePerson(directory.byAccount(holder.userId), name)) {
          counts.staff.already += 1;
          directory.add(name, { account: holder.userId });
          continue;
        }
        reasons.push(['email', 'EMAIL_HELD_BY_OTHER', email]);
      }
      const twin = directory.planned(email);
      if (!email) reasons.push(['email', 'MISSING_EMAIL']);
      else if (!isEmail(email)) reasons.push(['email', 'BAD_EMAIL', get('email')]);
      else if (holder?.otherRole) reasons.push(['email', 'ALREADY_AS_OTHER_ROLE', email]);
      else if (holder && !holder.userId) reasons.push(['email', holder.owner ? 'EMAIL_NOT_ALLOWED' : 'EMAIL_OTHER_SCHOOL', email]);
      else if (twin) reasons.push(isSamePerson(twin, name) ? ['email', 'DUPLICATE_IN_FILE', email] : ['email', 'EMAIL_HELD_BY_OTHER', email, EMAIL_TWICE]);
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
        directory.add(name);
        continue;
      }

      const person = { row, sheetId: sheet.sheetId, first: clip(first, MAX_NAME), last: clip(last, MAX_NAME), email, role, title, honorific, teaches: false };
      const like = directory.like(name);
      if (like) report(sheet, row, get('fullName') ? 'fullName' : 'firstName', 'POSSIBLE_DUPLICATE_STAFF', `${first} ${last}`, 2, like.exactly ? undefined : nearlyNamed(like.name));
      staff.create.push(person);
      directory.add(name, { planned: person });
    }
  }
  counts.staff.create = staff.create.length;
  if (staffRoom !== null && staff.create.length > staffRoom) report(sheets.find((s) => s.sheetId === staff.create[0].sheetId), null, null, 'STAFF_LIMIT', String(staffRoom), 0, staffLimit(staffRoom, staff.create.length));
  const answers = new Map(); // a whole grade names one homeroom teacher
  /** Whom a list means: { teacher } or { problem: [code, message] }. */
  const teacherOf = (raw, missing) => {
    if (!answers.has(raw)) answers.set(raw, directory.find(raw));
    const { person, why } = answers.get(raw);
    if (person) return { teacher: person };
    return { problem: why === 'NOT_TEACHING' ? ['TEACHER_DOES_NOT_TEACH'] : [missing, WHY_NOBODY[why]?.(clip(flat(raw), 120))] };
  };

  /** An administrator the lists give a class or a homeroom to teaches. */
  const givenTo = (teacher) => { if (teacher?.planned) teacher.planned.teaches = true; return teacher; };

  // Students: every row first, then who is here already, then who is new.
  const studentRows = [];
  for (const sheet of of('students')) {
    const rows = readRows(sheet);
    const birthDate = dateReader(rows.map((r) => r.get('dateOfBirth')), now);
    for (const { row, get } of rows) {
      const read = studentFrom(get, sheet, birthDate, offered);
      isAbout(sheet, row, read.values.name);
      if (read.reasons.length) leaveOut(sheet, row, read.reasons);
      else studentRows.push({ sheet, row, ...read });
    }
  }
  const here = students.map((s) => ({ ...childOf({ name: s.name, grade: s.grade, oen: s.oen, born: s.date_of_birth }), id: s.student_id, archived: Boolean(s.archived) }));
  matchStudents(studentRows, here);

  const contested = contestedOens(studentRows.filter((r) => !r.heldBy));

  const studentPlan = { create: [], already: [] };
  const fresh = []; // new students
  const inLists = repeatsIn();
  for (const r of studentRows) {
    const { sheet, row, values } = r;
    if (r.repeats) { leaveOut(sheet, row, [['name', 'DUPLICATE_IN_FILE', values.name]]); continue; }
    if (r.here) {
      const { studentId } = r.here;
      if (!studentId) report(sheet, row, 'name', 'ALREADY_HERE_UNSURE', values.name, 1);
      else if (r.child.oen && !contested.has(r.child.oen)) inLists.isHere(r.child);
      studentPlan.already.push({ sheetId: sheet.sheetId, row, grade: values.grade, section: r.section, studentId });
      continue;
    }

    const { again, given, known } = inLists.look(r, contested);
    if (again) leaveOut(sheet, row, [['name', 'DUPLICATE_IN_FILE', values.name]]);
    else fresh.push({ ...r, given, known });
  }

  // What is odd about each, now that we know who is new.
  const carried = new Set(fresh.map((r) => r.child.oen));
  for (const { sheet, row, values, child, heldBy, here: found } of studentRows.filter((r) => r.here?.studentId && !r.repeats)) {
    if (heldBy) report(sheet, row, 'oen', 'OEN_OF_ANOTHER', values.oen, 2, OEN_WRONG);
    else if (found.holdsOen ? carried.has(child.oen) : contested.has(child.oen)) report(sheet, row, 'oen', 'OEN_SHARED', values.oen, 2, found.holdsOen ? OEN_KEPT : undefined);
  }
  const itself = fresh.map((r) => ({ ...r.known, row: r.row })); // with what its repeats know of it
  const alike = alikeAmong([...here, ...studentRows.filter((r) => r.here && !r.repeats).map((r) => ({ ...r.child, row: r.row })), ...itself]);
  const grades = listsBy(here.filter((s) => !s.archived), (s) => s.name);
  for (const [i, { sheet, row, values, child, heldBy, given }] of fresh.entries()) {
    const like = alike(itself[i]);
    if (like) report(sheet, row, 'name', 'POSSIBLE_DUPLICATE', values.name, 2, like.where === 'archived' ? ALIKE.archived : ALIKE[like.where][like.link]);
    // Next year's list of children who are here in last year's grade.
    const others = like?.where === 'school' ? [] : [...new Set((grades.get(child.name) || []).map((s) => s.grade))].filter((grade) => grade !== child.grade);
    if (others.length) report(sheet, row, 'name', 'SAME_NAME_OTHER_GRADE', values.name, 2, inAnotherGrade(others));
    if (heldBy) {
      const [first, second] = heldBy;
      if (second) report(sheet, row, 'oen', 'OEN_SHARED', values.oen, 2, OEN_SHARED_HERE);
      else report(sheet, row, 'oen', 'OEN_OF_ANOTHER', values.oen, 2, first.archived ? OEN_ARCHIVED : undefined);
    } else if (contested.has(child.oen)) report(sheet, row, 'oen', 'OEN_SHARED', values.oen, 2);
    else if (values.oen && !looksLikeOen(values.oen)) report(sheet, row, 'oen', 'OEN_UNUSUAL', values.oen, 2);
    if (!given) delete values.oen;
  }

  const present = students.filter((s) => !s.archived); // an archived student's OEN is taken, and nothing else of them counts
  const refusalOf = addressRule(studentRows, fresh, present);
  for (const { sheet, row, values, wrong, section, room } of fresh) {
    const refusal = values.studentEmail && refusalOf(values.studentEmail);
    if (refusal) { wrong.push(['studentEmail', 'STUDENT_EMAIL_NOT_ALLOWED', values.studentEmail, refusal]); }
    const { teacher: homeroom = null, problem } = room ? teacherOf(room, 'HOMEROOM_NOT_FOUND') : {};
    if (problem) wrong.push(['homeroomTeacher', problem[0], room, problem[1]]);
    for (const [field, code, value, message] of wrong) report(sheet, row, field, code, value, 2, message);
    const { studentEmail, ...others } = values;
    studentPlan.create.push({ sheetId: sheet.sheetId, row, values: refusal ? others : values, section, homeroom: givenTo(homeroom) });
  }
  counts.students.create = studentPlan.create.length;
  counts.students.already = studentPlan.already.length;

  // Parents: of the students who are here, and of the new ones.
  const files = [...present.map((s) => [[s.mother_email, s.mother_name], [s.father_email, s.father_name]]), ...studentPlan.create.map(({ values: v }) => [[v.motherEmail, v.motherName], [v.fatherEmail, v.fatherName]])].flat();
  const parents = planParents({
    sheets: of('parents'),
    children: [...present.map((s) => ({ name: s.name, grade: s.grade, studentId: s.student_id })), ...studentPlan.create.map(({ values: v }, made) => ({ name: v.name, grade: v.grade, made }))],
    holders: parentHolders, links, removed,
    onFile: new Map(files.filter(([email, name]) => email && name).map(([email, name]) => [emailOf(email), name])),
    staffEmails: new Set(staff.create.map((p) => p.email)),
    studentEmails: new Set([...present.map((s) => s.student_email), ...studentPlan.create.map((s) => s.values.studentEmail)].filter(Boolean).map(emailOf)),
    tell: { isAbout, report, leaveOut },
  });
  counts.parents.create = parents.people.filter((p) => !p.userId).length;
  counts.parents.linked = parents.people.length - counts.parents.create;
  counts.parents.already = parents.already;

  // Classes.
  const classPlan = { create: [] };
  const idOf = (teacher) => teacher.id ?? teacher.planned.email;
  const inTerm = new Map(); // a class -> who teaches it
  for (const c of classes) { const key = classIs(c.subject, c.grade); inTerm.set(key, [...(inTerm.get(key) || []), c.teacher_id]); }
  const seenClasses = new Set();
  for (const sheet of of('classes')) {
    for (const { row, get } of readRows(sheet)) {
      const read = gradeOf(get('grade'), sheet, offered);
      const [subject, taughtBy] = [clip(flat(get('subject')), MAX_NAME), flat(get('teacher'))];
      isAbout(sheet, row, subject);
      const reasons = [];
      if (!subject) reasons.push(['subject', 'MISSING_SUBJECT']);
      if (read.code) reasons.push(['grade', read.code, get('grade')]);
      if (!taughtBy) reasons.push(['teacher', 'MISSING_TEACHER']);
      const { teacher, problem } = reasons.length ? {} : teacherOf(taughtBy, 'TEACHER_NOT_FOUND');
      if (problem) reasons.push(['teacher', problem[0], taughtBy, problem[1]]);
      if (reasons.length) { leaveOut(sheet, row, reasons); continue; }

      const section = flat(get('section')) || read.section || null;
      const named = section && !plain(subject).split(/[^\p{L}\p{N}]+/u).includes(plain(section)) ? `${subject} ${section}` : subject;
      const which = classIs(named, read.grade);
      if (inTerm.has(which)) {
        if (inTerm.get(which).includes(idOf(teacher))) counts.classes.already += 1;
        else leaveOut(sheet, row, [['teacher', 'CLASS_EXISTS_OTHER_TEACHER', taughtBy]]);
        continue;
      }
      const key = `${which}|${idOf(teacher)}`;
      if (seenClasses.has(key)) { leaveOut(sheet, row, [['subject', 'DUPLICATE_IN_FILE', named]]); continue; }
      seenClasses.add(key);
      classPlan.create.push({ sheetId: sheet.sheetId, row, subject: named, grade: read.grade, section, teacher: givenTo(teacher) });
    }
  }
  counts.classes.create = classPlan.create.length;
  // Without a current term no class is made, so there is none to join either.
  const enrol = planEnrolment({ created: studentPlan.create, already: studentPlan.already, students: present, existing: term ? classes : [], made: term ? classPlan.create : [] });
  if (enrol.places > MAX_PLACES) {
    const { sheetId } = classPlan.create[0] ?? studentPlan.create[0];
    report(sheets.find((s) => s.sheetId === sheetId), null, null, 'TOO_MANY_PLACES', String(enrol.places), 0);
  }

  problems.sort((a, b) => placeOf(a) - placeOf(b) || order.get(a.sheetId) - order.get(b.sheetId) || (a.row ?? 0) - (b.row ?? 0));
  return {
    counts,
    ready: !problems.some((p) => p.tier === 0),
    problems: problems.map(({ tier, ...problem }) => { const name = names.get(`${problem.sheetId}|${problem.row}`); return name ? { ...problem, name } : problem; }),
    problemCounts: problems.reduce((tally, { code }) => ({ ...tally, [code]: (tally[code] || 0) + 1 }), {}),
    leftOut: KINDS.reduce((sum, kind) => sum + counts[kind].problems, 0),
    newStudents: studentPlan.create.map(({ sheetId, row, values }) => ({ sheetId, row, name: values.name, grade: values.grade })),
    newStaff: staff.create.map((p) => ({ sheetId: p.sheetId, row: p.row, name: `${p.first} ${p.last}`, email: p.email })),
    newParents: parents.people.map((p) => ({ sheetId: p.sheetId, row: p.row, name: p.accountName || `${p.first} ${p.last}`.trim(), email: p.email, hasAccount: p.userId !== null, children: p.children.map((c) => c.name) })),
    admins: staff.create.filter((p) => p.role === 'ADMIN').map((p) => ({ sheetId: p.sheetId, row: p.row, name: `${p.first} ${p.last}`, email: p.email })),
    classPlan: classPlan.create.map(({ sheetId, row, subject, grade, section, teacher }) => {
      const { first, last, email } = teacher.planned ?? teacher;
      return { sheetId, row, name: subject, grade, section, teacher: { name: `${first ?? ''} ${last ?? ''}`.trim(), email } };
    }),
    enrolSummary: summaryOf(enrol, term ? classPlan.create : [], term, highSchoolTerm),
    staff, students: studentPlan, parents, classes: classPlan, enrol: { existing: enrol.existing },
  };
}

module.exports = { KINDS, SENTENCES, LOOK_AT, ENCODING_UNSURE, planImport, staffEmails, parentEmails };
