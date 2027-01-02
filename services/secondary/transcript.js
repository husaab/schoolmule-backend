// services/secondary/transcript.js
//
// What an Ontario Student Transcript says about one student. Pure: no
// database. It is the Ministry's form and its rules, the same for every school.
//
// Sources, read 2027-01-02:
//   The Ontario Student Transcript (OST): Manual, 2013, pages 7 to 15
//   the June 2026 form: no gender, and boxes for online learning and financial
//   literacy beside community involvement and literacy
//
// Grades 9 and 10 show only what was passed, and only the best try. Grades 11
// and 12 show every try: passed, failed (0), repeated (R) and withdrawn (W).

const crypto = require('crypto');
const { progress, boxesOf } = require('./diploma');

/** The layout `contents` was made for; an issued transcript keeps its own. */
const VERSION = 1;
/** What the office may add in the Note column; the rest follows from the course. */
const NOTES = {
  S: 'Extraordinary circumstances affected this course',
  F: 'Taught in French in a Core, Extended or Immersion program',
  P: 'Earned at an inspected private school by a student of a publicly funded school',
};
const fixed = (n) => n.toFixed(2);
const levelLetter = (a) => (/^[A-Z]{3}[A-E]/.test(a.code ?? '') ? 'ABCDE'.indexOf(a.code[3]) + 1 : null);

/** The "Course Grade/Level" column. Classical and international languages start at B since 2016. */
function levelOf(a) {
  const letter = levelLetter(a);
  if (!letter) return a.grade ?? '';
  return String(a.subjectArea === 'languages' ? Math.max(1, letter - 1) : letter);
}

/** Does every try at this course show, as in Grades 11 and 12? */
function showsEveryTry(a) {
  const letter = levelLetter(a);
  if (a.subjectArea === 'esl') return false;
  if (letter && a.subjectArea === 'languages') return letter >= 3;
  if (letter && a.subjectArea === 'native_languages') return letter >= 4;
  return a.grade === '11' || a.grade === '12';
}

/** Of one course's credits, how many met a compulsory requirement: X for a whole one, else the number. */
function compulsoryWords(credits, earned) {
  if (!credits) return '';
  if (credits === 1 && earned === 1) return 'X';
  return Number.isInteger(credits) ? String(credits) : fixed(credits);
}

/**
 * Each course's compulsory credits. With some granted as equivalent, a student
 * can fill more requirements than the diploma has: the newest ones past it are optional.
 */
function compulsoryOf(attempts, { rules, compulsory: { credits, granted } }) {
  let room = (rules?.compulsory ?? 0) - granted;
  return new Map(attempts.filter((a) => credits[a.attemptId]).sort((x, y) => (x.completedOn ?? '').localeCompare(y.completedOn ?? '')).map((a) => {
    const counted = Math.max(0, Math.min(credits[a.attemptId], room));
    room -= counted;
    return [a.attemptId, counted];
  }));
}

function titleOf(a) {
  if (a.courseType === 'T') return /dual credit/i.test(a.title) ? a.title : `${a.title} (Dual Credit)`;
  return a.subjectArea === 'cooperative' && !/co-?op/i.test(a.title) ? `${a.title} (Co-op)` : a.title;
}
function notesOf(a) {
  const own = [
    a.subjectArea === 'cooperative' && 'C', a.subjectArea === 'interdisciplinary' && 'I', a.courseType === 'T' && 'T', a.substitution && 'X',
  ].filter(Boolean);
  return [...own, ...(a.transcriptNotes ?? [])].join(' ');
}

/** The rows, oldest first. `compulsory` is what compulsoryOf answers. */
function rowsOf(attempts, p, compulsory) {
  const passedOn = new Map();
  for (const a of attempts) {
    if (!(a.creditEarned > 0) || !a.code) continue;
    const before = passedOn.get(a.code);
    if (!before || a.completedOn < before) passedOn.set(a.code, a.completedOn);
  }
  const rows = attempts.flatMap((a) => {
    const day = a.status === 'withdrawn' ? a.endedOn : a.completedOn;
    const row = (more) => ({ year: day?.slice(0, 4) ?? '', month: day?.slice(5, 7) ?? '', level: '', title: a.title, code: a.code ?? '', mark: '', credit: '', compulsory: '', note: '', ...more, day: day ?? '' });
    if (a.source === 'equivalent') {
      return [row({ title: 'Equivalent Credits', code: 'PLE', mark: 'EQV', credit: fixed(a.creditEarned), compulsory: a.compulsoryCredits > 0 ? fixed(a.compulsoryCredits) : '' })];
    }
    if (!a.isMinistry || !['completed', 'failed', 'withdrawn'].includes(a.status)) return [];
    const repeated = p.repeated.includes(a.attemptId);
    const passed = a.creditEarned > 0;
    if (!showsEveryTry(a) && (!passed || repeated)) return [];

    const knew = passedOn.get(a.code); // failed after it was already passed: the lower mark of a repeated course
    const credit = a.status === 'withdrawn' ? 'W' : repeated || (!passed && knew && knew <= day) ? 'R' : passed ? fixed(a.creditEarned) : '0';
    return [row({ level: levelOf(a), title: titleOf(a), mark: a.mark === null ? '' : String(a.mark), credit, compulsory: compulsoryWords(compulsory.get(a.attemptId) ?? 0, a.creditEarned), note: notesOf(a) })];
  });
  return rows.sort((x, y) => x.day.localeCompare(y.day) || Number(x.level) - Number(y.level) || x.code.localeCompare(y.code)).map(({ day, ...r }) => r);
}

/**
 * The whole transcript. `issuedOn` is left out: it is the day it is printed or issued.
 * @param {object} record   services/secondary/record.js readRecord
 * @param {object} student  { oen, birthDate }
 * @param {object} school   { name, number, boardName, boardNumber, principal }
 */
function contentsOf({ record, student, school }) {
  const r = record.record;
  const p = progress({ grade9Year: r.grade9Year, attempts: record.attempts, hours: record.hours.reduce((n, h) => n + h.hours, 0), hoursNeeded: r.hoursRequired, requirements: record.requirements });
  const compulsory = compulsoryOf(record.attempts, p);
  const granted = r.diplomaOn ? ['Ontario Secondary School Diploma', r.diplomaOn] : r.certificateOn ? ['Ontario Secondary School Certificate', r.certificateOn] : null;
  return {
    version: VERSION,
    student: { lastName: r.legalLastName ?? '', givenNames: r.legalFirstNames ?? '', oen: student.oen, birthDate: student.birthDate, enteredOn: r.enteredOn },
    school,
    rows: rowsOf(record.attempts, p, compulsory),
    totals: { credits: fixed(p.credits.earned), compulsory: fixed([...compulsory.values()].reduce((n, c) => n + c, p.compulsory.granted)) },
    boxes: boxesOf(p, record.requirements),
    diploma: granted && { name: granted[0], on: granted[1] },
  };
}

const ordered = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordered(v[k])])) : Array.isArray(v) ? v.map(ordered) : v);
/** Two transcripts that say the same have the same stamp, whatever day they were made. */
function stampOf({ issuedOn, ...contents }) {
  return crypto.createHash('sha256').update(JSON.stringify(ordered(contents))).digest('hex').slice(0, 24);
}

/**
 * Why this can't be issued yet, each with what to do. The screen turns a `code`
 * into a button; the words stand on their own.
 */
function problemsOf({ contents, record, others }) {
  const { student, school } = contents;
  const left = record.attempts.filter((a) => a.status === 'left' && a.isMinistry && showsEveryTry(a)).map((a) => a.code);
  const problem = (code, message, more) => ({ code, message, ...more });
  return [
    others.length > 0 && problem('SECOND_RECORD', 'There may be a second high school record for this student. Courses on it would be missing here.', { others }),
    !(student.lastName && student.givenNames) && problem('NO_LEGAL_NAME', 'Enter the student’s legal surname and given names, as on their birth certificate.'),
    !/^\d{9}$/.test(student.oen) && problem('NO_OEN', student.oen ? 'The Ontario Education Number must have 9 digits.' : 'Enter the student’s Ontario Education Number.'),
    !student.birthDate && problem('NO_BIRTH_DATE', 'Enter the student’s date of birth.'),
    !student.enteredOn && problem('NO_ENTRY_DATE', 'Enter the day the student started at your school.'),
    !record.record.grade9Year && problem('NO_GRADE9_YEAR', 'Enter the year the student started Grade 9. It decides which credits are compulsory.'),
    left.length > 0 && problem('LEFT_UNDECIDED', `Say whether leaving ${left.join(', ')} was a withdrawal.`),
    !school.number && problem('NO_SCHOOL_NUMBER', 'Enter your school’s Ministry number (BSID) in School Settings.'),
    !school.principal && problem('NO_PRINCIPAL', 'Enter your principal’s name in School Settings. It is printed beside the signature.'),
    contents.rows.length === 0 && problem('NOTHING_YET', 'There are no courses to put on a transcript yet.'),
  ].filter(Boolean);
}

module.exports = { VERSION, NOTES, contentsOf, levelOf, showsEveryTry, stampOf, problemsOf };
