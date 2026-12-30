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
// dropped, and what is left doesn't add up), 'oracle' (the validator refused
// it; `codes`), or 'empty' (nothing placed, or nothing left out).
//
// The checks, in order:
//   1. Every placed lesson and left-out item can be read; else 'malformed'.
//   2. A left-out item whose activity or class isn't the setup's (or isn't
//      that activity's own class) is dropped and counted in `dropped`.
//   3. Every lesson is accounted for: placed + left out = perWeek, for every
//      activity. Short only where a dropped item was is 'unmapped'; anywhere
//      else it is the solver's mistake, 'oracle'.
//   4. The validator checks the placed lessons against the input with each
//      activity's perWeek lowered by what is left out, so exactly that
//      shortfall is allowed and every lesson that is placed must keep every
//      Must, pin and split pairing. A split lesson left out may also be one
//      the validator says "can't be paired" (its lessons aren't numbered 0 to
//      n-1 once some are left out). Anything else is 'oracle'.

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

/** "3 French lessons for Grade 4"; a game is its own name: "1 Lions vs Tigers game". */
function leftOutText(info, count, n) {
  const word = count === 1 ? n.words.lesson.one : n.words.lesson.many;
  const who = n.groupsText(info.groupIds);
  return info.pairing || !who ? `${count} ${info.name} ${word}` : `${count} ${info.name} ${word} for ${who}`;
}

// The validator's words for a split lesson it can't pair
// (services/scheduleSolver/validator.js parallelViolations), for `course` as
// lowered. If those words change, a closest week with such a lesson is
// refused (fail closed) and the split-lesson test in build.test.js says so.
const cantPair = (course, tag) =>
  `Split lesson "${course.name}" in "${tag}" can't be paired with its partners: its sessions need sessionIndex 0 to ${course.sessionsPerWeek - 1}, each once.`;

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

  // The oracle, with each week lowered by what is left out.
  const lowered = {
    ...input,
    courses: input.courses.map((c) => (short.has(c.courseId) ? { ...c, sessionsPerWeek: c.sessionsPerWeek - leftOut(c.courseId) } : c)),
  };
  const members = new Map();
  for (const c of lowered.courses) {
    const tag = parallelTag(c);
    if (tag !== null) members.set(tag, [...(members.get(tag) || []), c]);
  }
  const allowed = new Map(); // a "can't be paired" message -> how many times it may come
  for (const c of lowered.courses) {
    const tag = parallelTag(c);
    if (tag === null || !short.has(c.courseId) || members.get(tag).length < 2) continue;
    const message = cantPair(c, tag);
    allowed.set(message, (allowed.get(message) || 0) + 1);
  }
  const refused = validateCandidate(lowered, { sessions }).filter((v) => {
    if (v.code !== 'PARALLEL_MISMATCH' || !allowed.get(v.message)) return true;
    allowed.set(v.message, allowed.get(v.message) - 1);
    return false;
  });
  if (refused.length) return { ok: false, outcome: 'oracle', codes: [...new Set(refused.map((v) => v.code))].sort(), dropped };

  const unplaced = [...short.values()].map(({ info, groupId, count }) => ({
    activityId: info.id,
    groupId,
    count,
    text: leftOutText(info, count, n),
  }));
  const placedCount = sessions.length;
  const unplacedCount = unplaced.reduce((sum, u) => sum + u.count, 0);
  if (!placedCount || !unplacedCount) return { ok: false, outcome: 'empty', dropped };
  const best = isObj(answer.meta) && answer.meta.optimal === true;
  return { ok: true, dropped, closest: { sessions, unplaced, placedCount, unplacedCount, best } };
}

module.exports = { readClosest, leftOutText };
