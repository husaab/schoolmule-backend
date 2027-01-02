// Plain sentences, with names, for a lesson that can't go where it was moved.
// Pure. The validator (services/scheduleSolver/validator.js) says what is
// wrong in ids ("mr-patel teaches on day 3"); this works the same facts out
// again for the moved lesson and says them the way the person would:
//
//   "Can't move Gym to Wednesday: Mr. Patel doesn't teach on Wednesdays."
//
//   whyNot(n, input, sessions, s)        the reason session s can't be where it
//                                        is in `sessions`, or null
//   cantMove(n, s, from, reason)         "Can't move <lesson> to <where>: <reason>."
//   violationReason(n, violation)        a reason for a validator violation by
//                                        its code (and rule), when whyNot found none
//   refusal(n, input, sessions, moved, violations)
//                                        the sentence for a refused swap
//   cantSave(n, input, sessions, violations)
//                                        the sentence for a week that can't be saved
//
// `n` is naming() (naming.js). A stand-in teacher ("No one") is never named.

const { sessionGroupIds, parallelTag } = require('../scheduleSolver/rules');

const list = (v) => (Array.isArray(v) ? v : []);
const overlaps = (a, b) => a.day === b.day && a.startMin < b.endMin && b.startMin < a.endMin;
const times = (k) => (k === 2 ? 'twice' : `${k} times`);

function splitPartners(courseById, a, b) {
  const tag = parallelTag(courseById.get(a.courseId));
  return tag !== null && a.courseId !== b.courseId && tag === parallelTag(courseById.get(b.courseId)) && a.day === b.day && a.startMin === b.startMin;
}

const lessonName = (n, s) => {
  const info = n.course(s.courseId);
  return (info && info.name) || s.courseName || n.words.lesson.one;
};

/** Why session `s` can't be where it is among `sessions`, in words; null when this finds nothing. */
function whyNot(n, input, sessions, s) {
  const courseById = new Map(list(input.courses).map((c) => [c.courseId, c]));
  const course = courseById.get(s.courseId);
  if (!course) return `this ${n.words.lesson.one} isn't in your setup any more`;
  const dayDef = list(input.days).find((d) => d.day === s.day);
  if (!dayDef || !list(dayDef.fillableRanges).some((r) => s.startMin >= r.startMin && s.endMin <= r.endMin)) {
    return dayDef ? `that's outside ${n.day(s.day)}'s hours` : `there are no hours on ${n.day(s.day)}`;
  }
  const groups = sessionGroupIds(course, s);
  for (const block of list(input.fixedBlocks)) {
    const ids = list(block.classGroupIds);
    if ((ids.length === 0 || ids.some((g) => groups.includes(g))) && overlaps(s, block)) {
      return block.label ? `that's during ${block.label}` : `that's during a fixed block (${n.span(block.startMin, block.endMin)})`;
    }
  }
  const who = n.person(s.teacherId);
  const teacher = list(input.teachers).find((t) => t.teacherId === s.teacherId);
  if (teacher && who) {
    if (Array.isArray(teacher.allowedDays) && !teacher.allowedDays.includes(s.day)) {
      return n.template === 'school' ? `${who} doesn't teach ${n.onDays(s.day)}` : `${who} isn't in ${n.onDays(s.day)}`;
    }
    if (list(teacher.excludedWindows).some((w) => overlaps(s, w))) return `${who} isn't free then`;
  }
  for (const o of sessions) {
    if (o === s || (o.courseId === s.courseId && o.sessionIndex === s.sessionIndex) || !overlaps(s, o)) continue;
    const other = n.courseLabel(o.courseId) || o.courseName || `another ${n.words.lesson.one}`;
    if (who && o.teacherId === s.teacherId) return `${who} already has ${other} then`;
    if (s.roomId && o.roomId === s.roomId) return `${n.room(s.roomId) || `the ${n.words.one.places}`} is in use for ${other} then`;
    const oGroups = sessionGroupIds(courseById.get(o.courseId), o);
    const shared = groups.find((g) => oGroups.includes(g));
    if (shared !== undefined && !splitPartners(courseById, s, o)) {
      return `${n.group(shared) || `that ${n.words.one.groups}`} already has ${other} then`;
    }
  }
  const maxPerDay = course.maxPerDay == null ? 1 : course.maxPerDay;
  const sameDay = sessions.filter((o) => o.courseId === s.courseId && o.day === s.day).length;
  if (sameDay > maxPerDay) return `${lessonName(n, s)} would come ${times(sameDay)} on ${n.day(s.day)}`;
  return null;
}

/** A reason for a validator violation, by its code and rule. */
function violationReason(n, v) {
  if (v && v.ruleId) {
    const text = n.ruleText(v.ruleId);
    if (text) return `it breaks "${text}"`;
    return 'it breaks one of your rules';
  }
  const p = n.words.one.people;
  switch (v && v.code) {
    case 'SPARE_VIOLATION':
    case 'SPARE_CAP_VIOLATION':
    case 'SPARE_MIN_VIOLATION':
      return `a ${p} would lose the free ${n.words.slot.one} they need`;
    case 'MAX_DAYS_EXCEEDED':
      return `a ${p} would come in on more days than they can`;
    case 'TEACHER_OVER_MAX':
      return `a ${p} would have more ${n.words.lesson.many} than they can take`;
    case 'MAX_REPEAT_DAYS_EXCEEDED':
    case 'MAX_PER_DAY_EXCEEDED':
      return `a ${n.words.one.activities} would come too often in one day`;
    case 'PARALLEL_MISMATCH':
      return `it's a split ${n.words.lesson.one} and has to stay with its partners`;
    case 'PERIOD_RULE_VIOLATION':
      return 'it breaks one of your period rules';
    case 'PIN_MOVED':
      return `it's a ${n.words.lesson.one} you locked in place`;
    case 'WRONG_SESSION_COUNT':
    case 'UNKNOWN_COURSE':
    case 'INVALID_TEACHER':
    case 'WRONG_DURATION':
    case 'OFF_SNAP':
      return "this timetable doesn't match your setup any more";
    default:
      return "it doesn't fit with the rest of the week";
  }
}

/** "Can't move Gym to Wednesday: <reason>." The place is the new day, or the new time on the same day. */
function cantMove(n, s, from, reason) {
  const where = from && from.day === s.day ? n.clock(s.startMin) : n.day(s.day);
  return `Can't move ${lessonName(n, s)} to ${where}: ${reason}.`;
}

/**
 * The sentence for a refused swap. `moved` is [{ s, from }] (where each
 * moved lesson is now and where it was); `violations` are the ones the swap added.
 */
function refusal(n, input, sessions, moved, violations) {
  for (const { s, from } of moved) {
    const reason = whyNot(n, input, sessions, s);
    if (reason) return cantMove(n, s, from, reason);
  }
  const first = moved[0];
  return cantMove(n, first.s, first.from, violationReason(n, violations[0]));
}

/** The sentence for a whole week that can't be saved. */
function cantSave(n, input, sessions, violations) {
  for (const s of sessions) {
    const reason = whyNot(n, input, sessions, s);
    if (reason) return `This timetable can't be saved: ${lessonName(n, s)} on ${n.day(s.day)} at ${n.clock(s.startMin)}, ${reason}.`;
  }
  return `This timetable can't be saved: ${violationReason(n, violations[0])}.`;
}

module.exports = { whyNot, violationReason, cantMove, refusal, cantSave };
