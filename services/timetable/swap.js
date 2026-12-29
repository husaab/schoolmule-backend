// Checking a hand swap of two lessons, and the lessons a client may send.
// Pure.
//
//   checkSwap(setup, sessions, aKey, bKey)              the free generator: the
//                                                       setup the timetable was built from
//   checkSwapInput(input, sessions, aKey, bKey, n)      any solver input (the
//                                                       planner's), with naming() `n`
//     -> { tone: 'ok' | 'warn' | 'error', message, sessions }
//
// `sessions` is the week AFTER the swap (the web swaps first and asks after);
// aKey and bKey are the two lessons, `courseId:sessionIndex`. The week before
// is the same swap again. Only what the swap changed counts:
//   - a Must broken that wasn't before: error, named ("Can't move Gym to
//     Wednesday: Mr. Patel doesn't teach on Wednesdays."), with the week
//     before (unchanged);
//   - a Prefer missed more often than before: warn, naming the rule;
//   - otherwise ok, "Swapped. Everything still fits."
// cleanSessions keeps the fields a lesson has and refuses anything else
// (SwapError, 400). fromCourses then takes what a lesson IS from the setup,
// never from the client: its class (and combined classes), name, room,
// length, and its teacher when the course has one. Only where and when it is,
// and which teacher of a pool, are the client's. A lesson of a course the
// setup doesn't have is refused (400). Saving and checking both use it, so a
// lesson that says it needs no room can't hide a clash in the gym.

const { validateCandidate, expectedDuration } = require('../scheduleSolver/validator');
const { evaluatePreferences } = require('../scheduleSolver/rules');
const { compileSetup } = require('./compile');
const { naming } = require('./naming');
const { refusal } = require('./messages');
const { listText } = require('./templates');
const { MAX_SESSIONS_PER_WEEK } = require('../../config/timetableLimits');

const SWAPPED = 'Swapped. Everything still fits.';
const NOT_A_WEEK = "Those lessons can't be read. Reload the page and try again.";
const PICK_TWO = 'Pick two different lessons to swap.';
const MAX_ID = 200;

class SwapError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SwapError';
    this.status = status;
  }
}

const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID;
const isMinute = (v) => Number.isInteger(v) && v >= 0 && v <= 1440;
const sessionKey = (s) => `${s.courseId}:${s.sessionIndex}`;

/** The lessons, each with only a lesson's fields; SwapError when they aren't a week of lessons. */
function cleanSessions(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SESSIONS_PER_WEEK) throw new SwapError(NOT_A_WEEK);
  const seen = new Set();
  return raw.map((s) => {
    const ok =
      s && typeof s === 'object' && !Array.isArray(s) &&
      isId(s.courseId) && Number.isInteger(s.sessionIndex) && s.sessionIndex >= 0 && s.sessionIndex < 1000 &&
      isId(s.classGroupId) && Number.isInteger(s.day) && s.day >= 1 && s.day <= 7 &&
      isMinute(s.startMin) && isMinute(s.endMin) && s.endMin > s.startMin && isId(s.teacherId) &&
      (s.roomId == null || isId(s.roomId)) &&
      (s.courseName == null || (typeof s.courseName === 'string' && s.courseName.length <= MAX_ID)) &&
      (s.classGroupIds == null || (Array.isArray(s.classGroupIds) && s.classGroupIds.length <= 100 && s.classGroupIds.every(isId)));
    if (!ok) throw new SwapError(NOT_A_WEEK);
    const key = sessionKey(s);
    if (seen.has(key)) throw new SwapError(NOT_A_WEEK);
    seen.add(key);
    const out = {
      courseId: s.courseId,
      sessionIndex: s.sessionIndex,
      classGroupId: s.classGroupId,
      day: s.day,
      startMin: s.startMin,
      endMin: s.endMin,
      teacherId: s.teacherId,
      roomId: s.roomId == null ? null : s.roomId,
    };
    if (typeof s.courseName === 'string') out.courseName = s.courseName;
    if (Array.isArray(s.classGroupIds) && s.classGroupIds.length) out.classGroupIds = [...s.classGroupIds];
    if (typeof s.pinned === 'boolean') out.pinned = s.pinned;
    return out;
  });
}

/** The week with each lesson's class, name, room, length and assigned teacher from `input.courses`. */
function fromCourses(input, sessions) {
  const courses = new Map((Array.isArray(input.courses) ? input.courses : []).map((c) => [c.courseId, c]));
  return sessions.map((s) => {
    const c = courses.get(s.courseId);
    if (!c) throw new SwapError(NOT_A_WEEK);
    const out = {
      ...s,
      classGroupId: c.classGroupId,
      courseName: c.name,
      endMin: s.startMin + expectedDuration(input, c),
      roomId: c.roomId == null ? null : c.roomId,
    };
    if (typeof c.teacherId === 'string' && c.teacherId) out.teacherId = c.teacherId;
    delete out.classGroupIds;
    if (Array.isArray(c.classGroupIds) && c.classGroupIds.length > 1) out.classGroupIds = [...c.classGroupIds];
    return out;
  });
}

/** The web's swapSessions (src/lib/timetable/sessions.ts): day and start trade places, each keeps its length. */
function swapSessions(sessions, aKey, bKey) {
  const a = sessions.find((s) => sessionKey(s) === aKey);
  const b = sessions.find((s) => sessionKey(s) === bKey);
  if (!a || !b || a === b) return sessions.slice();
  return sessions.map((s) => {
    if (s === a) return { ...s, day: b.day, startMin: b.startMin, endMin: b.startMin + (a.endMin - a.startMin) };
    if (s === b) return { ...s, day: a.day, startMin: a.startMin, endMin: a.startMin + (b.endMin - b.startMin) };
    return s;
  });
}

// What `after` breaks that `before` didn't: violations counted as a multiset by code and message.
function added(after, before) {
  const left = new Map();
  for (const v of before) left.set(`${v.code}\n${v.message}`, (left.get(`${v.code}\n${v.message}`) || 0) + 1);
  return after.filter((v) => {
    const key = `${v.code}\n${v.message}`;
    const k = left.get(key) || 0;
    if (k > 0) {
      left.set(key, k - 1);
      return false;
    }
    return true;
  });
}

// Prefer rules missed more often after the swap: their words, once each.
function newlyMissed(n, after, before) {
  const was = new Map(before.missed.map((m) => [m.ruleId, m.count]));
  const texts = [];
  for (const m of after.missed) {
    if (m.count <= (was.get(m.ruleId) || 0)) continue;
    const text = n.ruleText(m.ruleId) || 'one of your preferences';
    if (!texts.includes(text)) texts.push(text);
  }
  return texts;
}

function checkSwapInput(input, rawSessions, aKey, bKey, n) {
  const after = fromCourses(input, cleanSessions(rawSessions));
  if (!isId(aKey) || !isId(bKey) || aKey === bKey) throw new SwapError(PICK_TWO);
  const a = after.find((s) => sessionKey(s) === aKey);
  const b = after.find((s) => sessionKey(s) === bKey);
  if (!a || !b) throw new SwapError(PICK_TWO);
  const before = swapSessions(after, aKey, bKey);
  const was = new Map(before.map((s) => [sessionKey(s), s]));

  const broken = added(validateCandidate(input, { sessions: after }), validateCandidate(input, { sessions: before }));
  if (broken.length) {
    const moved = [a, b].map((s) => ({ s, from: was.get(sessionKey(s)) }));
    return { tone: 'error', message: refusal(n, input, after, moved, broken), sessions: before };
  }
  const missed = newlyMissed(n, evaluatePreferences(input, after), evaluatePreferences(input, before));
  if (missed.length) {
    const quoted = missed.map((t) => `"${t}"`);
    const message = missed.length === 1
      ? `Swapped, but ${quoted[0]} isn't kept now.`
      : `Swapped, but these aren't kept now: ${listText(quoted)}.`;
    return { tone: 'warn', message, sessions: after };
  }
  return { tone: 'ok', message: SWAPPED, sessions: after };
}

function checkSwap(setup, sessions, aKey, bKey) {
  const { input, idMap } = compileSetup(setup);
  return checkSwapInput(input, sessions, aKey, bKey, naming({ input, idMap, setup }));
}

module.exports = { checkSwap, checkSwapInput, cleanSessions, fromCourses, swapSessions, SwapError, SWAPPED, sessionKey };
