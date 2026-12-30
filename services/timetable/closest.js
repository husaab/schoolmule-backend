// The closest timetable when nothing fits: the public solver's answer to
// mode 'closest' (schedule-solver generate._closest), read and checked. Pure.
//
//   readClosest(answer, { input, idMap, n }) ->
//     { ok: true, closest, dropped }
//     { ok: false, outcome, dropped?, codes? }
//
//   closest: { sessions, unplaced: [{ activityId, groupId, count, text }], placedCount, unplacedCount, best }
//
// `input` is the solver input the build sent (pins included), `idMap` its
// compile's, `n` naming(). `sessions` have an option's lesson shape, and
// compileSetup keeps setup ids as solver ids. `text` is "3 French lessons for
// Grade 4" in the template's words. `best` is true only when the solver proved
// no week places more. Why it is left out (`outcome`): the solver's phase
// ('off', 'busy', 'timeout', 'error', 'input', 'search', 'preSolve'...),
// 'malformed', 'unmapped' (left-out items that aren't the setup's were
// dropped, and what is left doesn't add up), 'oracle' (step 3, 4 or 5 below
// refused it; `codes`), or 'empty' (nothing placed, or nothing left out).
//
// The checks, in order:
//   1. Every placed lesson and left-out item can be read; else 'malformed'.
//   2. A left-out item whose activity or class isn't the setup's (or isn't
//      that activity's own class) is dropped and counted in `dropped`.
//   3. Every lesson is accounted for: placed + left out = perWeek, for every
//      activity. Short only where a dropped item was is 'unmapped'; anywhere
//      else it is the solver's mistake, 'oracle'.
//   4. Lesson numbers: an activity's placed lessons are numbered within its
//      week, each number once. A split lesson's partners are lined up the
//      way the solver lines them up (schedule-solver model.py _build_parallel,
//      _line_up): lesson k of every partner is placed with the others' lesson
//      k, at one day and start, or left out with them. So every partner
//      places the same lesson numbers, and each of those lessons runs side by
//      side. Else 'oracle' (PARALLEL_MISMATCH, or SESSION_INDEX).
//   5. The validator checks the placed lessons against the input with each
//      activity's perWeek lowered by what is left out, so exactly that
//      shortfall is allowed and every lesson that is placed must keep every
//      Must, pin and split pairing. Its copy of the lessons is numbered 0,
//      1, 2... in each activity's own order, as it pairs split lessons only
//      when they are numbered in full; the lessons shown keep the solver's
//      numbers (a locked split lesson may leave a gap: the solver doesn't put
//      a bundle with a pin in order). Anything it finds is 'oracle'.

const { validateCandidate } = require('../scheduleSolver/validator');
const { parallelTag } = require('../scheduleSolver/rules');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v !== '';
const isWhole = (v, min) => Number.isInteger(v) && v >= min;
const own = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
const LESSON_NUMBERS = ['sessionIndex', 'day', 'startMin', 'endMin'];

/** A placed lesson with its own fields only, or null when it can't be read. */
function lessonOf(s) {
  if (!isObj(s) || !isStr(s.courseId) || !isStr(s.classGroupId) || !isStr(s.teacherId)) return null;
  if (!LESSON_NUMBERS.every((k) => isWhole(s[k], 0))) return null;
  if (!(s.roomId === undefined || s.roomId === null || isStr(s.roomId))) return null;
  const out = { courseId: s.courseId, sessionIndex: s.sessionIndex };
  if (typeof s.courseName === 'string') out.courseName = s.courseName;
  out.classGroupId = s.classGroupId;
  if (Array.isArray(s.classGroupIds) && s.classGroupIds.length && s.classGroupIds.every(isStr)) out.classGroupIds = [...s.classGroupIds];
  out.teacherId = s.teacherId;
  out.roomId = s.roomId == null ? null : s.roomId;
  out.day = s.day;
  out.startMin = s.startMin;
  out.endMin = s.endMin;
  if (typeof s.pinned === 'boolean') out.pinned = s.pinned;
  return out;
}

const itemOf = (u) => (isObj(u) && isStr(u.courseId) && isStr(u.classGroupId) && isWhole(u.count, 1) ? u : null);

// Step 4 -> the codes it refuses with, or [].
function numberingProblems(courses, sessions) {
  const lessonsOf = new Map(courses.map((c) => [c.courseId, []]));
  for (const s of sessions) if (lessonsOf.has(s.courseId)) lessonsOf.get(s.courseId).push(s);
  const numbers = (c) => lessonsOf.get(c.courseId).map((s) => s.sessionIndex);
  const codes = new Set();
  for (const c of courses) {
    const ks = numbers(c);
    if (new Set(ks).size !== ks.length || ks.some((k) => k >= c.sessionsPerWeek)) codes.add('SESSION_INDEX');
  }
  const bundles = new Map();
  for (const c of courses) {
    const tag = parallelTag(c);
    if (tag !== null) bundles.set(tag, [...(bundles.get(tag) || []), c]);
  }
  for (const members of bundles.values()) {
    if (members.length < 2) continue;
    const [lead, ...rest] = members;
    const at = (c) => new Map(lessonsOf.get(c.courseId).map((s) => [s.sessionIndex, s]));
    const leads = at(lead);
    for (const c of rest) {
      const theirs = at(c);
      const sameLessons = theirs.size === leads.size && [...leads.keys()].every((k) => theirs.has(k));
      const sideBySide = sameLessons && [...leads].every(([k, s]) => theirs.get(k).day === s.day && theirs.get(k).startMin === s.startMin);
      if (!sideBySide) codes.add('PARALLEL_MISMATCH');
    }
  }
  return [...codes].sort();
}

// The validator's copy (step 5): each activity's lessons numbered 0, 1, 2...
// in the order of the solver's numbers, so split partners still pair k with k.
function numberedInOrder(sessions) {
  const byCourse = new Map();
  for (const s of sessions) byCourse.set(s.courseId, [...(byCourse.get(s.courseId) || []), s.sessionIndex]);
  const rank = new Map([...byCourse].map(([id, ks]) => [id, [...ks].sort((a, b) => a - b)]));
  return sessions.map((s) => ({ ...s, sessionIndex: rank.get(s.courseId).indexOf(s.sessionIndex) }));
}

function readClosest(answer, { input, idMap, n }) {
  if (!isObj(answer)) return { ok: false, outcome: 'malformed' };
  if (answer.ok !== true) return { ok: false, outcome: isStr(answer.phase) ? answer.phase : 'malformed' };
  const partial = answer.partial;
  if (answer.mode !== 'closest' || !isObj(partial) || !Array.isArray(partial.placedSessions) || !Array.isArray(partial.unplaced)) {
    return { ok: false, outcome: 'malformed' };
  }
  const sessions = partial.placedSessions.map(lessonOf);
  const items = partial.unplaced.map(itemOf);
  if (sessions.includes(null) || items.includes(null)) return { ok: false, outcome: 'malformed' };

  // Back to the setup.
  const courses = new Map(input.courses.map((c) => [c.courseId, c]));
  const short = new Map(); // courseId -> { course, info, groupId, count }, in the solver's order
  const droppedFor = new Set();
  let dropped = 0;
  for (const u of items) {
    const course = courses.get(u.courseId);
    const mapped = course && own(idMap.courses, u.courseId) && own(idMap.classGroups, u.classGroupId) && course.classGroupId === u.classGroupId;
    if (!mapped) {
      dropped += 1;
      droppedFor.add(u.courseId);
      continue;
    }
    const seen = short.get(u.courseId);
    if (seen) seen.count += u.count;
    else short.set(u.courseId, { course, info: idMap.courses[u.courseId], groupId: idMap.classGroups[u.classGroupId].id, count: u.count });
  }
  const leftOut = (id) => (short.has(id) ? short.get(id).count : 0);

  // Every lesson accounted for.
  const placed = new Map();
  for (const s of sessions) placed.set(s.courseId, (placed.get(s.courseId) || 0) + 1);
  const unaccounted = input.courses.filter((c) => (placed.get(c.courseId) || 0) + leftOut(c.courseId) !== c.sessionsPerWeek);
  if (unaccounted.length) {
    if (dropped && unaccounted.every((c) => droppedFor.has(c.courseId))) return { ok: false, outcome: 'unmapped', dropped };
    return { ok: false, outcome: 'oracle', codes: ['WRONG_SESSION_COUNT'], dropped };
  }

  // Lesson numbers, and split lessons lined up as the solver lines them up.
  const misnumbered = numberingProblems(input.courses, sessions);
  if (misnumbered.length) return { ok: false, outcome: 'oracle', codes: misnumbered, dropped };

  // The oracle, with each week lowered by what is left out.
  const lowered = {
    ...input,
    courses: input.courses.map((c) => (short.has(c.courseId) ? { ...c, sessionsPerWeek: c.sessionsPerWeek - leftOut(c.courseId) } : c)),
  };
  const refused = validateCandidate(lowered, { sessions: numberedInOrder(sessions) });
  if (refused.length) return { ok: false, outcome: 'oracle', codes: [...new Set(refused.map((v) => v.code))].sort(), dropped };

  const unplaced = [...short.values()].map(({ course, info, groupId, count }) => ({
    activityId: info.id,
    groupId,
    count,
    text: n.courseLessons(course.courseId, count),
  }));
  const placedCount = sessions.length;
  const unplacedCount = unplaced.reduce((sum, u) => sum + u.count, 0);
  if (!placedCount || !unplacedCount) return { ok: false, outcome: 'empty', dropped };
  const best = isObj(answer.meta) && answer.meta.optimal === true;
  return { ok: true, dropped, closest: { sessions, unplaced, placedCount, unplacedCount, best } };
}

module.exports = { readClosest };
