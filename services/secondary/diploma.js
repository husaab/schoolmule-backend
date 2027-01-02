// services/secondary/diploma.js
//
// How far a student is toward the Ontario Secondary School Diploma. Pure: no
// database. The rules depend on the year the student started Grade 9, so they
// are data: a new year's rules are a new entry in RULES.
//
// Source, read 2027-01-02: Ontario Schools, "Diploma and certificate
// requirements, and related procedures", sections 6.1 to 6.3 (ontario.ca).
//
// A course fills one requirement. Which one is worked out so that as many
// requirements as possible are met (a matching over half credits), unless the
// office has said what it counts as. The principal decides what is granted:
// this only shows where the student stands.

const { describe } = require('./ministry');

const CREDITS = 30;
const PASS = 50;
const senior = (c) => c.grade === '11' || c.grade === '12';
const is = (...areas) => (c) => areas.includes(c.subjectArea);
const starts = (...codes) => (c) => codes.some((k) => (c.code ?? '').startsWith(k));
const ESL = is('esl');
const COOP = is('cooperative');
const FRENCH = is('french');

const english = ['9', '10', '11', '12'].map((g) => ({
  id: `english_${g}`, group: 'english', label: `English, Grade ${g}`, units: 2,
  takes: (c) => ESL(c) || (c.subjectArea === 'english' && (c.grade === g || (starts('OLC')(c) && (g === '11' || g === '12')))) || (g === '11' && starts('NBE3')(c)),
}));
const shared = [
  { id: 'science', label: 'Science', units: 4, takes: is('science') },
  { id: 'arts', label: 'Arts', units: 2, takes: (c) => c.subjectArea === 'arts' || c.code === 'NAC1O' },
  { id: 'geography', label: 'Canadian geography, Grade 9', units: 2, takes: starts('CGC1') },
  { id: 'history', label: 'Canadian history, Grade 10', units: 2, takes: starts('CHC2') },
  { id: 'french', label: 'French as a second language', units: 2, takes: is('french', 'native_languages') },
  { id: 'health_pe', label: 'Health and physical education', units: 2, takes: is('health_pe') },
  { id: 'careers', label: 'Career studies', units: 1, takes: starts('GLC2') },
  { id: 'civics', label: 'Civics and citizenship', units: 1, takes: starts('CHV2') },
];

/** Newest first; a student has the first one whose `from` isn't after the year they started Grade 9. */
const RULES = [
  {
    from: 2024, label: 'Started Grade 9 in September 2024 or later', compulsory: 17,
    slots: [
      ...english,
      { id: 'math_9', label: 'Mathematics, Grade 9', units: 2, takes: (c) => c.subjectArea === 'math' && c.grade === '9' },
      { id: 'math_10', label: 'Mathematics, Grade 10', units: 2, takes: (c) => c.subjectArea === 'math' && c.grade === '10' },
      { id: 'math_senior', label: 'Mathematics, Grade 11 or 12', units: 2, takes: (c) => c.subjectArea === 'math' && senior(c) },
      ...shared,
      { id: 'tech', label: 'Technological education, Grade 9 or 10', units: 2, takes: (c) => c.subjectArea === 'tech' && !senior(c) },
      { id: 'stem', label: 'One more STEM credit (business, computer studies, co-op, mathematics, science or technology)', units: 2, group: 'extra', takes: is('business', 'computer_studies', 'cooperative', 'math', 'science', 'tech') },
    ],
  },
  {
    from: 1999, label: 'Started Grade 9 before September 2024', compulsory: 18,
    slots: [
      ...english,
      { id: 'math_senior', label: 'Mathematics, Grade 11 or 12', units: 2, takes: (c) => c.subjectArea === 'math' && senior(c) },
      { id: 'math', label: 'Mathematics', units: 4, takes: is('math') },
      ...shared,
      { id: 'group_1', label: 'Group 1 (languages, social sciences, Canadian and world studies, guidance or co-op)', units: 2, group: 'extra', takes: is('english', 'french', 'native_languages', 'fnmi', 'languages', 'social_sciences', 'world_studies', 'guidance', 'cooperative', 'asl') },
      { id: 'group_2', label: 'Group 2 (health and physical education, arts, business, French or co-op)', units: 2, group: 'extra', takes: is('health_pe', 'arts', 'business', 'french', 'cooperative', 'asl') },
      { id: 'group_3', label: 'Group 3 (senior science, technology, French, computer studies or co-op)', units: 2, group: 'extra', takes: (c) => (c.subjectArea === 'science' && senior(c)) || is('tech', 'french', 'computer_studies', 'cooperative', 'asl')(c) },
    ],
  },
];
const CERTIFICATE = [
  { id: 'english', label: 'English', units: 4, takes: is('english', 'esl') },
  { id: 'math', label: 'Mathematics', units: 2, takes: is('math') },
  { id: 'science', label: 'Science', units: 2, takes: is('science') },
  { id: 'history_geography', label: 'Canadian history or geography', units: 2, takes: starts('CGC', 'CHC') },
  { id: 'health_pe', label: 'Health and physical education', units: 2, takes: is('health_pe') },
  { id: 'arts_tech', label: 'Arts, computer studies or technology', units: 2, takes: is('arts', 'computer_studies', 'tech') },
];
const MAX_SUBSTITUTIONS = 3;
/** The most credits of a kind that may fill compulsory requirements, and where the limit applies. */
const LIMITS = [
  { test: ESL, units: 6, slot: () => true }, // three ESL or ELD credits count as English
  { test: COOP, units: 4, slot: (s) => s.group === 'extra' },
  { test: FRENCH, units: 4, slot: (s) => s.group === 'extra' },
];

const rulesFor = (grade9Year) => RULES.find((r) => grade9Year >= r.from) ?? null;

/** Why the office can't substitute this course for another requirement; null when it may. */
function substitutionProblem(course) {
  if (ESL(course)) return 'ESL and ELD courses count only as English credits. They can’t be substituted for anything else.';
  if (COOP(course)) return 'Co-operative education can’t be substituted for a compulsory credit.';
  if (course.courseType === 'L') return 'A locally developed course can only meet the requirement it was made for.';
  if (course.courseType === 'T') return 'A dual credit course can’t be substituted for a compulsory credit.';
  return null;
}

/**
 * Credits that count, as they were earned. A course gives its credit once: the
 * best of its tries, from the day of the first. One taken in two halves, under
 * the same code, adds up to its credit and no further.
 */
function counting(attempts) {
  const tries = new Map();
  for (const a of attempts) {
    if (!(a.creditEarned > 0) || a.source === 'equivalent') continue;
    const key = a.code || a;
    tries.set(key, [...(tries.get(key) ?? []), { course: a, since: a.completedOn ?? '' }]);
  }
  const kept = [...tries.values()].flatMap((all) => {
    const best = [...all].sort((x, y) => (y.course.mark ?? 0) - (x.course.mark ?? 0));
    const worth = describe(all[0].course.code)?.creditValue ?? 0;
    const whole = best.find((t) => t.course.creditEarned >= worth);
    if (whole) return [{ course: whole.course, since: all.reduce((first, t) => (t.since < first ? t.since : first), whole.since) }];
    let left = worth;
    return best.filter((t) => { if (t.course.creditEarned > left) return false; left -= t.course.creditEarned; return true; });
  });
  return kept.sort((x, y) => (x.since < y.since ? -1 : Number(x.since > y.since))).map((c) => c.course);
}

/**
 * Fills the slots with half credits, as many as can be, in the order of `courses`.
 * A later course may move an earlier one to another slot but never empties a
 * seat, so a requirement that was met stays met from one report card to the next.
 */
function fill(slots, courses) {
  const seats = slots.flatMap((slot) => Array.from({ length: slot.units }, () => ({ slot, unit: null })));
  // What the office asked for, where these requirements have it (the certificate's are others).
  const asked = (course) => slots.find((s) => s.id === course.countsAs)?.id ?? null;
  const substituted = (course) => Boolean(course.substitution && asked(course));
  // A half credit past a limit is kept out of the requirements the limit is about, whatever moves later.
  const used = new Map();
  const units = courses.flatMap((course) => Array.from({ length: Math.round(course.creditEarned * 2) }, () => {
    const limit = substituted(course) ? null : LIMITS.find((l) => l.test(course));
    used.set(limit, (used.get(limit) ?? 0) + 1);
    return { course, barred: limit && used.get(limit) > limit.units ? limit.slot : () => false };
  }));
  // Only a substitution puts a course where it doesn't belong by itself.
  const fits = ({ course, barred }, { slot }) => (!asked(course) || asked(course) === slot.id) && (substituted(course) || (slot.takes(course) && !barred(slot)));
  const place = (unit, tried) => {
    const free = seats.find((s) => !s.unit && fits(unit, s));
    if (free) { free.unit = unit; return true; }
    for (const seat of seats) {
      if (tried.has(seat) || !fits(unit, seat)) continue;
      tried.add(seat);
      if (place(seat.unit, tried)) { seat.unit = unit; return true; }
    }
    return false;
  };
  for (const unit of units) place(unit, new Set());
  return slots.map((slot) => {
    const inIt = seats.filter((s) => s.slot === slot && s.unit);
    return { id: slot.id, label: slot.label, needed: slot.units / 2, earned: inIt.length / 2, courses: [...new Set(inIt.map((s) => s.unit.course))], halves: inIt.map((s) => s.unit.course.attemptId) };
  });
}

const sum = (list, of) => list.reduce((n, x) => n + of(x), 0);
const METHODS = {
  literacy: { test: 'Passed the literacy test', course: 'Passed the literacy course', adjudication: 'Met by adjudication', exempt: 'Exempt' },
  financial_literacy: { modules: 'Passed the modules', equivalency: 'Granted as equivalent', adjudication: 'Met by adjudication', not_required: 'Not required' },
  online: { opted_out: 'Opted out', equivalency: 'Granted as equivalent' },
};

/**
 * @param {object} p
 * @param {number|null} p.grade9Year
 * @param {Array} p.attempts  { attemptId, code, title, grade, courseType, subjectArea, source, status, mark, creditEarned, online, completedOn, compulsoryCredits, countsAs, substitution }
 * @param {number} p.hours  community involvement done
 * @param {number} [p.hoursNeeded]
 * @param {object} p.requirements  { literacy?, financial_literacy?, online? }, each { how, metOn, mark }
 */
function progress({ grade9Year, attempts, hours, hoursNeeded = 40, requirements = {} }) {
  const rules = grade9Year ? rulesFor(grade9Year) : null;
  const courses = counting(attempts);
  const granted = attempts.filter((a) => a.source === 'equivalent');
  const earned = sum(courses, (c) => c.creditEarned) + sum(granted, (c) => c.creditEarned);
  const grantedCompulsory = sum(granted, (c) => c.compulsoryCredits ?? 0);

  const slots = rules ? fill(rules.slots, courses) : [];
  // How much of each course's credit meets a requirement, by attempt.
  const used = {};
  for (const id of slots.flatMap((s) => s.halves)) used[id] = (used[id] ?? 0) + 0.5;
  const open = sum(slots, (s) => s.needed - s.earned);
  const compulsoryLeft = Math.max(0, open - grantedCompulsory);

  const online = sum(courses.filter((c) => c.online), (c) => c.creditEarned);
  const other = [
    { id: 'hours', label: 'Community involvement hours', needed: hoursNeeded, done: hours, met: hours >= hoursNeeded, how: null },
    { id: 'literacy', label: 'Literacy', met: Boolean(requirements.literacy) || courses.some((c) => starts('OLC')(c) && c.mark >= PASS) },
    ...(grade9Year >= 2020 ? [{ id: 'online', label: 'Online learning credits', needed: 2, done: online, met: online >= 2 || Boolean(requirements.online) }] : []),
    ...(grade9Year >= 2025 ? [{ id: 'financial_literacy', label: 'Financial literacy', met: Boolean(requirements.financial_literacy) }] : []),
  ].map((r) => ({ ...r, how: METHODS[r.id]?.[requirements[r.id]?.how] ?? null, metOn: requirements[r.id]?.metOn ?? null }));

  const certificate = fill(CERTIFICATE, courses);
  const certificateLeft = Math.max(0, sum(certificate, (s) => s.needed - s.earned) - grantedCompulsory);
  const marks = courses.filter((c) => c.grade === '12' && ['U', 'M', 'C', 'E', 'O'].includes(c.courseType) && c.mark !== null)
    .flatMap((c) => Array.from({ length: Math.round(c.creditEarned * 2) }, () => c.mark)).sort((x, y) => y - x).slice(0, 12);

  return {
    rules: rules ? { from: rules.from, label: rules.label, compulsory: rules.compulsory } : null,
    credits: { needed: CREDITS, earned, left: Math.max(0, CREDITS - earned) },
    compulsory: { needed: rules?.compulsory ?? null, left: rules ? compulsoryLeft : null, granted: grantedCompulsory, credits: used, slots: slots.map(({ halves, ...s }) => ({ ...s, courses: s.courses.map((c) => c.attemptId) })) },
    other,
    substitutions: { used: courses.filter((c) => c.substitution).length, allowed: MAX_SUBSTITUTIONS },
    repeated: attempts.filter((a) => a.creditEarned > 0 && a.source !== 'equivalent' && !courses.includes(a)).map((a) => a.attemptId),
    ready: Boolean(rules) && earned >= CREDITS && compulsoryLeft === 0 && other.every((r) => r.met),
    certificateReady: earned >= 14 && certificateLeft === 0,
    // Six credits' marks, out of 600: 480 makes an Ontario Scholar.
    scholarTotal: marks.length === 12 ? Math.round(sum(marks, (m) => m) / 2) : null,
  };
}

const EXCUSED = { literacy: 'exempt', online: 'opted_out', financial_literacy: 'not_required' };
/** What a report card and a transcript tick beside the credits: `met`, or `na` when it doesn't apply to this student. */
function boxesOf({ other }, requirements = {}) {
  const box = (id) => {
    const r = other.find((o) => o.id === id);
    const na = !r || (id === 'hours' ? r.needed === 0 : requirements[id]?.how === EXCUSED[id]);
    return { met: Boolean(r?.met) && !na, na };
  };
  return { hours: box('hours'), literacy: box('literacy'), online: box('online'), financial_literacy: box('financial_literacy') };
}

/** The requirements a course can meet without a substitution. */
const slotsTaking = (grade9Year, course) => (rulesFor(grade9Year)?.slots ?? []).filter((s) => s.takes(course)).map((s) => s.id);

const slotsFor = (grade9Year) => (rulesFor(grade9Year)?.slots ?? []).map(({ id, label }) => ({ id, label }));

module.exports = { CREDITS, MAX_SUBSTITUTIONS, METHODS, progress, boxesOf, rulesFor, slotsFor, slotsTaking, substitutionProblem };
