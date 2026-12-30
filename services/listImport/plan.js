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
const { SEVERAL_NAMES, plain, nameKey, readGrade, readRole, readPersonName } = require('./values');
const { dateReader } = require('./dates');
const { staffDirectory, splitHonorific, readStaffName, isSamePerson } = require('./people');

const KINDS = ['students', 'staff', 'classes'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/; // as the invite and student forms check it
const MAX_NAME = 200;
const NOTHING_SAID = /^(?:n\/?a|none|nil|null|-+|\.+|x|tbd|tba|unknown|no|no (?:email|phone|number))$/i;

const quoted = (value) => (value ? `“${value}”` : '');
const NOBODY = (v) => `We couldn't find ${quoted(v) || 'this teacher'} among your staff. Use a full name, an email, or a title and last name (Ms. Khan).`;
/** What each code says. The web has its own sentences for these; this one is for any other reader. */
const SENTENCES = Object.freeze({
  MISSING_NAME: () => 'There is no full name in this row.',
  MISSING_GRADE: () => 'There is no grade in this row.',
  GRADE_NOT_READ: (_f, v) => `We couldn't read ${quoted(v) || 'what is there'} as a grade.`,
  GRADE_OUTSIDE_RANGE: (_f, v) => `${v ? `${quoted(v)}: ` : ''}SchoolMule covers JK to Grade 8 today.`,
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
  MISSING_SUBJECT: () => 'There is no subject in this row.',
  MISSING_TEACHER: () => 'There is no teacher in this row. Every class needs one.',
  TEACHER_NOT_FOUND: (_f, v) => NOBODY(v),
  TEACHER_DOES_NOT_TEACH: (_f, v) => `${quoted(v) || 'This person'} is at your school, but their account isn't marked as teaching. Turn on Also teaches on the Users page first.`,
  CLASS_EXISTS_OTHER_TEACHER: () => 'Your school has this class in the current term already, with another teacher. It was left as it is.',
  DUPLICATE_IN_FILE: () => 'This is in your lists more than once. It comes in once.',
  NO_MAPPING_FOR_REQUIRED: (f) => `No column is chosen for ${f ? `the ${f}` : 'something every row needs'}.`,
  NO_ACTIVE_TERM: () => "Your school has no current term, so classes can't be made yet. Set one in School Settings.",
});

// What else those can mean. Why a name on a list is nobody's (people.js find):
const WHY_NOBODY = Object.freeze({
  SEVERAL: (v) => `${quoted(v)} could be more than one person at your school or in your lists. Write their email or full name.`,
  LEFT_OUT: (v) => `${quoted(v)} is in your staff list, but that row was not brought in. Put it right, or add them by hand.`,
  ARCHIVED: (v) => `${quoted(v)} has an account that is archived.`,
  WAITING: (v) => `${quoted(v)} has an account that is waiting for approval.`,
});
// Who a new student may be the same as (alikeAs).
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

/** A sheet's rows as { row, get(field) }: `row` as the spreadsheet numbers it. Rows with nothing in a mapped column aren't there (unreadRows counts them). */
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

const unreadRows = (sheet) => sheet.rows.slice(sheet.headerRow).filter((cells) => cells.some(Boolean)).length - readRows(sheet).length;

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

/** Every address on the staff lists that could be one, for check.js to ask who holds it. */
const staffEmails = (sheets) => [...new Set(sheets.filter((s) => s.kind === 'staff')
  .flatMap((s) => readRows(s).map((r) => emailOf(r.get('email')))).filter((email) => EMAIL_RE.test(email)))];

// ── Students ───

const digits = (text) => String(text ?? '').normalize('NFKC').replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => d.charCodeAt(0) & 0xf); // Arabic and Persian ones
/** An OEN as it was written, or '' for a blank: "N/A", "TBD", "?", "000 000 000". A ".0" is a spreadsheet's, not the school's. */
const writtenOen = (text) => {
  const value = flat(text).replace(/^([\p{Nd}\s-]+)\.0+$/u, '$1');
  return /^(?:na|none|nil|null|no|new|notyet|notavailable|pending|applied(?:for)?|unknown|tb[acd]|x+|0*)$/i.test(digits(value).replace(/[^\p{L}\p{N}]+/gu, '')) ? '' : value;
};
/** The OEN as it is compared, whatever a school writes in that column: "S-1001" and "s 1001" are one, "0012" is "12". null for a blank. */
const oenKey = (text) => plain(digits(writtenOen(text))).replace(/[^\p{L}\p{N}]+/gu, '').replace(/^0+(?=.)/, '') || null;
const looksLikeOen = (text) => /^\d{9}$/.test(digits(text).replace(/[\s.-]/g, ''));
/**
 * Whose name this is: the words in the order they are written, a "Last, First"
 * turned round first. A name kept at the school is read the same way, or
 * "Ali, Omar" would be Ali Omar. One with more commas is only ever itself.
 */
const whose = (raw) => { const { name } = readPersonName(raw); return name.includes(',') ? plain(name) : nameKey(name) || plain(name); };
const inOrder = (name) => name.split(' ').sort().join(' ');
const sameWords = (child) => `${child.words}|${child.grade}`;
/** Does an OEN or a birth date say these are two children? A missing one says nothing. */
const contradicts = (a, b) => Boolean((a.oen && b.oen && a.oen !== b.oen) || (a.born && b.born && a.born !== b.born));
/** Does one of them say it is the same child? */
const agrees = (a, b) => !contradicts(a, b) && Boolean((a.oen && b.oen) || (a.born && b.born));
/** What two rows about one child know together. */
const together = (a, b) => ({ ...a, oen: a.oen || b.oen, born: a.born || b.born });

/**
 * What tells one child from another. `words`: those of the name, in any order;
 * `odd`: the cell may be about two; `unread`: there is a birth date, and we can't read it.
 */
const childOf = ({ name, grade, oen, born, written = name, unread = false }) => {
  const own = whose(name);
  return { name: own, words: inOrder(own), grade, oen: oenKey(oen), born: born || null, odd: SEVERAL_NAMES.test(flat(written)), unread };
};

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
    if (EMAIL_RE.test(email)) take(field, email);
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

/** Is this certainly the student? The name agrees in the order written, and nothing says otherwise or can't be read. */
const isCertain = (student, child) => student.name === child.name && !contradicts(student, child) && !student.odd && !child.odd && !(child.unread && student.born);

/**
 * Says of each row whether its child is at the school already:
 *   here      { studentId, holdsOen }: certainly this student, or studentId null for "somebody like them": not brought in, and said
 *   repeats   true: another row stands for that student, and this is the same child again
 *   heldBy    the students whose OEN it carries, when it is none of theirs
 */
function matchStudents(rows, here) {
  const byOen = listsBy(here, (s) => s.oen);
  const byWords = listsBy(here.filter((s) => !s.archived), sameWords);

  const claims = new Map(); // a student who is here -> the rows that are certainly them
  for (const r of rows) {
    const holders = byOen.get(r.child.oen) || [];
    let possible = holders.filter((s) => !s.archived && s.words === r.child.words); // their OEN, their words
    if (!possible.length) {
      if (holders.length) r.heldBy = holders;
      const words = byWords.get(sameWords(r.child)) || [];
      const named = words.filter((s) => s.name === r.child.name);
      // An OEN that is somebody else's is a mistake on the row, and doesn't say this is another child.
      const child = r.heldBy ? { ...r.child, oen: null } : r.child;
      possible = named.filter((s) => !contradicts(s, child));
      if (!possible.length) continue;
    }
    const certain = possible.filter((s) => isCertain(s, r.child));
    const told = certain.filter((s) => agrees(s, r.child));
    const found = certain.length === 1 ? certain[0] : told.length === 1 ? told[0] : null;
    r.here = { studentId: found?.id ?? null, holdsOen: Boolean(found?.oen) && found.oen === r.child.oen };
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
        if (!agrees(student, first.child)) first.here.studentId = null;
      } else {
        r.repeats = true;
        known = together(known, r.child);
      }
    }
  }
}

/** The OENs that two different children of the lists carry: by the name in the order written, the birth date or the grade, or a cell about two of them. */
function contestedOens(rows) {
  const out = new Set();
  for (const [oen, carriers] of listsBy(rows, (r) => r.child.oen)) {
    const different = (of) => new Set(carriers.map((r) => r.child[of]).filter(Boolean)).size > 1;
    const forTwo = carriers.length > 1 && carriers.some((r) => r.child.odd);
    if (forTwo || different('name') || different('born') || different('grade')) out.add(oen);
  }
  return out;
}

/**
 * Why a new student may be one we know, or null. Names that are alike and share
 * the grade, or the birth date or OEN in any grade. Not said: a middle initial
 * or the same name in another grade, with nothing else in common.
 * @param {Array} others  children: students here ({ id }, some archived) and rows of the lists ({ row })
 * @returns {(child, itself) => { message: string|undefined }|null}  `itself`: the child's own place among the others
 */
function alikeAs(others) {
  const wordsOf = ({ words }) => [...new Set(words.split(' '))];
  /** One key for every two words of a name beside a birth date or an OEN: a whole list may share one of those, and few share both. */
  const pairsOf = (child) => {
    const words = wordsOf(child).slice(0, 8);
    const marks = [child.born, child.oen && `oen ${child.oen}`].filter(Boolean);
    return marks.flatMap((mark) => words.flatMap((one, i) => words.slice(i + 1).map((two) => `${mark}|${one} ${two}`)));
  };
  const byWords = listsBy(others, (o) => o.words);
  const byPair = new Map();
  for (const other of others) for (const pair of pairsOf(other)) { if (byPair.has(pair)) byPair.get(pair).push(other); else byPair.set(pair, [other]); }

  /** "Omar A. Test" and "Omar Test": one name is all in the other. */
  const isPartOf = (a, b) => { const [few, many] = [wordsOf(a), wordsOf(b)].sort((x, y) => x.length - y.length); return few.every((word) => many.includes(word)); };
  return (child, itself) => {
    const shares = (other) => (child.born && child.born === other.born) || (child.oen && child.oen === other.oen);
    const linkOf = (other) => {
      const words = other.words === child.words;
      if (words && child.grade === other.grade) return child.name === other.name ? 'name' : 'order';
      return shares(other) && (words || isPartOf(child, other)) ? 'link' : null;
    };
    const links = new Set();
    for (const other of new Set([...(byWords.get(child.words) || []), ...pairsOf(child).flatMap((pair) => byPair.get(pair) || [])])) {
      const link = other === itself ? null : linkOf(other);
      if (link) links.add(`${other.row ? 'lists' : other.archived ? 'archived' : 'school'} ${link}`);
    }
    for (const where of ['school', 'archived', 'lists']) for (const link of ['name', 'order', 'link']) {
      if (links.has(`${where} ${link}`)) return { message: where === 'archived' ? ALIKE.archived : ALIKE[where][link] };
    }
    return null;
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
  return [...known].find((section) => name.endsWith(` ${section}`)) ?? null;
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
 * @returns {{ existing: Array<{ classId, newStudents }>, joins: number[], unplaced: { fresh: number, here: number } }}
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
  const fits = (cls, s) => cls.grade === s.grade && (!cls.section || cls.section === s.section);
  const joins = created.map(() => 0);
  const joined = [];
  for (const cls of all) {
    const newStudents = theNew.flatMap((s, i) => (fits(cls, s) ? [i] : []));
    for (const i of newStudents) joins[i] += 1;
    if (cls.made) Object.assign(cls.made, { newStudents, studentIds: theOld.filter((s) => fits(cls, s)).map((s) => s.id) });
    else if (newStudents.length) joined.push({ classId: cls.id, newStudents });
  }
  const without = (people, classes) => { const grades = new Set(classes.filter((c) => c.section).map((c) => c.grade)); return people.filter((s) => !s.section && grades.has(s.grade)).length; };
  return { existing: joined, joins, unplaced: { fresh: without(theNew, all), here: without(theOld, all.filter((c) => c.made)) } };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const gradeName = (grade) => (/^\d/.test(grade) ? `Grade ${grade}` : grade);
/**
 * What an admin reads about it: how many classes the new students join, who
 * has no section to go by, and which new classes take students who are here
 * already. null when there is nothing to say.
 */
function summaryOf({ joins, unplaced }, made, term) {
  const lines = [];
  if (joins.length) {
    const most = Math.max(...joins);
    const none = joins.filter((n) => n === 0).length;
    lines.push(most
      ? `New students join ${joins.every((n) => n === most) ? '' : 'up to '}${plural(most, 'class', 'classes')} each in ${term.name}${none ? `; ${none} of ${joins.length} ${none === 1 ? 'has' : 'have'} none to join yet` : ''}.`
      : 'There are no classes for the new students to join yet.');
  }
  if (unplaced.fresh) lines.push(`${plural(unplaced.fresh, 'student has', 'students have')} no section in your list, so they were not put in sectioned classes.`);
  if (unplaced.here) lines.push(`${plural(unplaced.here, 'student who is here already has', 'students who are here already have')} no section in your lists, so they were not put in the new sectioned classes.`);
  const taking = made.filter((c) => c.studentIds?.length);
  if (taking.length > 3) lines.push(`${taking.length} of the new classes will also take students who are here already, ${plural(new Set(taking.flatMap((c) => c.studentIds)).size, 'student', 'students')} in all.`);
  else for (const c of taking) lines.push(`The new class ${quoted(c.subject)} will also take ${plural(c.studentIds.length, `${gradeName(c.grade)} student who is`, `${gradeName(c.grade)} students who are`)} here already.`);
  return lines.join(' ') || null;
}

const MAKE_SURE = new Set(['POSSIBLE_DUPLICATE', 'POSSIBLE_DUPLICATE_STAFF', 'OEN_OF_ANOTHER', 'OEN_SHARED']);
/** The order to show them in: what blocks, rows left out, who may be who, values left out, and what only looks odd. */
const placeOf = ({ tier, code }) => (tier < 2 ? tier : MAKE_SURE.has(code) ? 2 : code === 'OEN_UNUSUAL' ? 4 : 3);

/**
 * @param {object} p
 * @param {Array} p.sheets    batches.loadBatch's sheets
 * @param {Array} p.students  the year's students, archived ones too: { student_id, name, grade, oen, date_of_birth: 'YYYY-MM-DD'|null,
 *                            student_email, mother_email, father_email, archived }
 * @param {Array} p.people    every staff account of the school: { id, first, last, email, teaches, archived, waiting }
 * @param {Array} p.classes   the current term's classes: { class_id, subject, grade, teacher_id }
 * @param {Map}   p.holders   who holds each of staffEmails(): { owner: true } the platform owner's, { userId } a staff
 *                            account of this school, { otherRole: true } another account of it (a parent, one waiting for
 *                            approval, an archived one), {} another school's. Not in it: free.
 * @param {object|null} p.term  the year's current term
 * @returns {{ counts, problems, problemCounts, leftOut, ready, admins, classPlan, enrolSummary, staff: { create }, students: { create, already }, classes: { create }, enrol: { existing } }}
 *   `problems` is all of them, in the order to show; `admins` who would get an administrator account; new students are
 *   named by their place in students.create; `already` has a studentId only where the match is certain
 */
function planImport({ sheets, students, people, classes, holders, term, now = new Date() }) {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, { create: 0, already: 0, problems: 0 }]));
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
      else if (!EMAIL_RE.test(email)) reasons.push(['email', 'BAD_EMAIL', get('email')]);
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
      if (directory.isNamed(name)) report(sheet, row, get('fullName') ? 'fullName' : 'firstName', 'POSSIBLE_DUPLICATE_STAFF', `${first} ${last}`, 2);
      staff.create.push(person);
      directory.add(name, { planned: person });
    }
  }
  counts.staff.create = staff.create.length;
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
      const read = studentFrom(get, sheet, birthDate);
      isAbout(sheet, row, read.values.name);
      if (read.reasons.length) leaveOut(sheet, row, read.reasons);
      else studentRows.push({ sheet, row, ...read });
    }
  }
  const here = students.map((s) => ({ ...childOf({ name: s.name, grade: s.grade, oen: s.oen, born: s.date_of_birth }), id: s.student_id, archived: Boolean(s.archived) }));
  matchStudents(studentRows, here);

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
      else if (r.child.oen && !contested.has(r.child.oen)) owners.set(r.child.oen, r.child);
      studentPlan.already.push({ sheetId: sheet.sheetId, row, grade: values.grade, section: r.section, studentId });
      continue;
    }

    // Somebody else's OEN, or one that two children carry, is not given. It still tells this row from another.
    const given = r.heldBy || contested.has(r.child.oen) ? null : r.child.oen;
    const child = { ...r.child };
    const words = sameWords(child);
    // Nobody of another name or birth date carries an OEN that is given: whoever has it is this child.
    const known = owners.get(given) ?? [...((given && byOen.get(given)) || []), ...(byWords.get(words) || [])]
      .find((other) => other.name === child.name && !other.odd && !child.odd && !contradicts(other, child));
    if (known) {
      leaveOut(sheet, row, [['name', 'DUPLICATE_IN_FILE', values.name]]);
      Object.assign(known, together(known, child));
      remember(byOen, known.oen, known);
      continue;
    }
    if (given) owners.set(given, child);
    remember(byWords, words, child);
    fresh.push({ ...r, given, known: child });
  }

  // What is odd about each, now that we know who is new.
  const carried = new Set(fresh.map((r) => r.child.oen));
  for (const { sheet, row, values, child, heldBy, here: found } of studentRows.filter((r) => r.here?.studentId && !r.repeats)) {
    if (heldBy) report(sheet, row, 'oen', 'OEN_OF_ANOTHER', values.oen, 2, OEN_WRONG);
    else if (found.holdsOen ? carried.has(child.oen) : contested.has(child.oen)) report(sheet, row, 'oen', 'OEN_SHARED', values.oen, 2, found.holdsOen ? OEN_KEPT : undefined);
  }
  const itself = new Map(fresh.map((r) => [r.row + r.sheet.sheetId, { ...r.known, row: r.row }])); // with what its repeats know of it
  const alike = alikeAs([...here, ...studentRows.filter((r) => r.here && !r.repeats).map((r) => ({ ...r.child, row: r.row })), ...itself.values()]);
  for (const { sheet, row, values, child, heldBy, given } of fresh) {
    const own = itself.get(row + sheet.sheetId);
    const like = alike(own, own);
    if (like) report(sheet, row, 'name', 'POSSIBLE_DUPLICATE', values.name, 2, like.message);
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

  // Classes.
  const classPlan = { create: [] };
  const idOf = (teacher) => teacher.id ?? teacher.planned.email;
  const inTerm = new Map(); // a class -> who teaches it
  for (const c of classes) { const key = classIs(c.subject, c.grade); inTerm.set(key, [...(inTerm.get(key) || []), c.teacher_id]); }
  const seenClasses = new Set();
  for (const sheet of of('classes')) {
    for (const { row, get } of readRows(sheet)) {
      const read = gradeOf(get('grade'), sheet);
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

  problems.sort((a, b) => placeOf(a) - placeOf(b) || order.get(a.sheetId) - order.get(b.sheetId) || (a.row ?? 0) - (b.row ?? 0));
  return {
    counts,
    ready: !problems.some((p) => p.tier === 0),
    problems: problems.map(({ tier, ...problem }) => { const name = names.get(`${problem.sheetId}|${problem.row}`); return name ? { ...problem, name } : problem; }),
    problemCounts: problems.reduce((tally, { code }) => ({ ...tally, [code]: (tally[code] || 0) + 1 }), {}),
    leftOut: KINDS.reduce((sum, kind) => sum + counts[kind].problems, 0),
    admins: staff.create.filter((p) => p.role === 'ADMIN').map((p) => ({ sheetId: p.sheetId, row: p.row, name: `${p.first} ${p.last}`, email: p.email })),
    classPlan: classPlan.create.map(({ sheetId, row, subject, grade, section, teacher }) => {
      const { first, last, email } = teacher.planned ?? teacher;
      return { sheetId, row, name: subject, grade, section, teacher: { name: `${first ?? ''} ${last ?? ''}`.trim(), email } };
    }),
    enrolSummary: summaryOf(enrol, term ? classPlan.create : [], term),
    staff, students: studentPlan, classes: classPlan, enrol: { existing: enrol.existing },
  };
}

module.exports = { KINDS, SENTENCES, planImport, staffEmails };
