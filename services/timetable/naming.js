// Names for messages about a solver input: the free generator's (a setup
// compiled with an idMap) or the Schedule Planner's (its input alone). Pure.
//
//   naming({ input, idMap?, setup? }) -> {
//     words, school, person(id), group(id), room(id), course(id), courseLabel(id),
//     courseLessons(id, count), day(iso), onDays(iso), clock(min), span(start, end), ruleText(solverRuleId),
//     setupRule(solverRuleId), isStandIn(teacherId)
//   }
//
// A stand-in teacher ("No one", an activity nobody leads) is never named as a
// person: person() gives null for it.

const { wordsFor, listText } = require('./templates');

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const list = (v) => (Array.isArray(v) ? v : []);

/** 510 -> "8:30", 900 -> "3:00": the web's clock (src/lib/timetable/time.ts). */
function clock(min) {
  const h24 = Math.floor(min / 60) % 24;
  const m = min % 60;
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h}:${String(m).padStart(2, '0')}`;
}

const span = (startMin, endMin) => `${clock(startMin)} to ${clock(endMin)}`;
const capital = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

function naming({ input, idMap = null, setup = null }) {
  const template = (setup && setup.template) || 'school';
  const words = wordsFor(template);
  const weekdays = template === 'school';
  const byId = (items, key) => new Map(list(items).map((x) => [x[key], x]));
  const teachers = byId(input.teachers, 'teacherId');
  const groups = byId(input.classGroups, 'classGroupId');
  const rooms = byId(input.rooms, 'roomId');
  const courses = byId(input.courses, 'courseId');
  const rules = byId(input.rules, 'ruleId');
  const dayLabels = new Map(list(input.days).filter((d) => d.label).map((d) => [d.day, d.label]));

  const isStandIn = (id) => {
    const info = idMap && idMap.teachers && idMap.teachers[id];
    return Boolean(info && info.id === null);
  };
  const person = (id) => {
    if (isStandIn(id)) return null;
    const info = idMap && idMap.teachers && idMap.teachers[id];
    return (info && info.name) || (teachers.get(id) && teachers.get(id).name) || null;
  };
  const group = (id) => {
    const info = idMap && idMap.classGroups && idMap.classGroups[id];
    return (info && info.name) || (groups.get(id) && groups.get(id).name) || null;
  };
  const room = (id) => {
    const info = idMap && idMap.rooms && idMap.rooms[id];
    return (info && info.name) || (rooms.get(id) && rooms.get(id).name) || null;
  };
  /** { id, name, groupIds, pairing } or null. */
  const course = (id) => {
    const info = idMap && idMap.courses && idMap.courses[id];
    if (info) return info;
    const c = courses.get(id);
    if (!c) return null;
    const groupIds = list(c.classGroupIds).length ? c.classGroupIds : [c.classGroupId];
    return { id, name: c.name || id, groupIds, pairing: false };
  };
  const groupsText = (ids) => listText(ids.map(group).filter(Boolean));
  // An activity's name and who it is for: a game is for no one (its name
  // says who plays), and neither is an activity with no group named.
  const forWho = (what, info) => {
    const who = info.pairing ? '' : groupsText(info.groupIds);
    return who ? `${what} for ${who}` : what;
  };
  /** "French for Grade 1", or a game's own name. */
  const courseLabel = (id) => {
    const info = course(id);
    return info ? forWho(info.name, info) : null;
  };
  /** "3 French lessons for Grade 1" in the template's words, or "1 Lions vs Tigers game". */
  const courseLessons = (id, count) => {
    const info = course(id);
    return info ? forWho(`${count} ${info.name} ${count === 1 ? words.lesson.one : words.lesson.many}`, info) : null;
  };
  const day = (iso) => dayLabels.get(iso) || (idMap && idMap.days && idMap.days[iso] && idMap.days[iso].label) || WEEKDAYS[iso - 1] || `day ${iso}`;
  /** "on Wednesdays" for a school's weekday, "on Day 2" otherwise. */
  const onDays = (iso) => (weekdays && WEEKDAYS.includes(day(iso)) ? `on ${day(iso)}s` : `on ${day(iso)}`);
  /** The rule's own words for a solver rule id, or null. */
  const ruleText = (ruleId) => {
    const info = idMap && idMap.rules && idMap.rules[ruleId];
    const text = (info && info.text) || (rules.get(ruleId) && rules.get(ruleId).text) || '';
    return text.trim() ? text.trim() : null;
  };
  /** The setup rule a solver rule came from, or null (a person's own limits, or in-app). */
  const setupRule = (ruleId) => {
    const info = idMap && idMap.rules && idMap.rules[ruleId];
    if (!info || !info.id || !setup) return null;
    return list(setup.rules).find((r) => r.id === info.id) || null;
  };

  return {
    words, template, weekdays, input, idMap, setup,
    person, group, room, course, courseLabel, courseLessons, groupsText, day, onDays, clock, span, ruleText, setupRule, isStandIn,
    lessons: (n) => `${n} ${n === 1 ? words.lesson.one : words.lesson.many}`,
    slots: (n) => `${n} ${n === 1 ? words.slot.one : words.slot.many}`,
  };
}

module.exports = { naming, clock, span, capital, WEEKDAYS };
