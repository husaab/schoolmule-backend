// A rule's plain sentence, built from the setup's own names:
// "Test Teacher: not available on Wednesday". The backend's copy of the web's
// ruleSentence (schoolmule src/lib/timetable/rules.ts), so a rule saved
// without words reads the same in the app and in what the backend answers
// (a missed preference, a swap warning, a reason a timetable can't be made).
// Pure. Keep the two in step: the unit test holds the web's own cases.
//
//   ruleSentence(rule, setup) -> "Math: at most 1 a day"
//   ruleCardText(rule, setup) -> the rule's own text when it has some, else the sentence

const { listText } = require('./templates');

/** Kinds whose rule is about lessons; the others are about people, groups or places. */
const ABOUT_LESSONS = new Set(['window', 'spread', 'same_time', 'order', 'avoid_after']);

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const idsOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
const listOf = (v) => (Array.isArray(v) ? v : []);
const windowsOf = (params) => (Array.isArray(params.windows) ? params.windows.filter((w) => w && typeof w === 'object') : []);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** 510 -> "8:30": a 12-hour clock with no am or pm, the way the app writes times. */
function clock(min) {
  const h24 = Math.floor(min / 60) % 24;
  const m = min % 60;
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h}:${String(m).padStart(2, '0')}`;
}

/** "9:50 to 10:05". Never a dash. */
const timeSpan = (startMin, endMin) => `${clock(startMin)} to ${clock(endMin)}`;

function namesOf(wanted, list) {
  const out = [];
  for (const id of idsOf(wanted)) {
    const found = listOf(list).find((x) => x && x.id === id);
    const name = found && found.name;
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Who or what the rule is about, from the setup's own names. */
function subject(rule, setup) {
  const t = rule.target && typeof rule.target === 'object' ? rule.target : {};
  const lessons = namesOf(t.activityIds, setup.activities);
  const groups = namesOf(t.groupIds, setup.groups);
  const people = namesOf(t.peopleIds, setup.people);
  const places = namesOf(t.placeIds, setup.places);
  if (ABOUT_LESSONS.has(rule.kind) && (people.length || places.length)) {
    // "PE for Grade 4 with Other Teacher in Gym", "Lessons in Gym"
    let text = lessons.length ? listText(lessons) : 'Lessons';
    if (groups.length) text += ` for ${listText(groups)}`;
    if (people.length) text += ` with ${listText(people)}`;
    if (places.length) text += ` in ${listText(places)}`;
    return text;
  }
  const parts = [];
  if (lessons.length) parts.push(groups.length ? `${listText(lessons)} for ${listText(groups)}` : listText(lessons));
  parts.push(...people);
  if (!lessons.length) parts.push(...groups);
  parts.push(...places);
  if (parts.length) return listText(parts);
  return ABOUT_LESSONS.has(rule.kind) ? 'Every lesson' : 'Everyone';
}

const dayStart = (day) => Math.min(...day.ranges.map((r) => r.startMin));
const dayEnd = (day) => Math.max(...day.ranges.map((r) => r.endMin));

function windowText(w, setup) {
  const span = `from ${timeSpan(w.startMin, w.endMin)}`;
  const day = w.dayId ? listOf(setup.days).find((d) => d.id === w.dayId) : undefined;
  if (!day) return span;
  const ranges = listOf(day.ranges);
  if (ranges.length && w.startMin <= dayStart({ ranges }) && w.endMin >= dayEnd({ ranges })) return `on ${day.label}`;
  return `on ${day.label} ${span}`;
}

function windowsText(params, setup) {
  const windows = windowsOf(params);
  return windows.length ? windows.map((w) => windowText(w, setup)).join(' or ') : 'at times still to pick';
}

function breakLabel(setup, breakId) {
  for (const day of listOf(setup.days)) {
    const found = listOf(day.breaks).find((b) => b.id === breakId);
    if (found) return found.label;
  }
  return undefined;
}

function predicate(rule, setup) {
  const p = rule.params && typeof rule.params === 'object' ? rule.params : {};
  switch (rule.kind) {
    case 'window':
      return `${p.mode === 'never' ? 'never' : 'only'} ${windowsText(p, setup)}`;
    case 'availability':
      return `${p.mode === 'never' ? 'not available' : 'only available'} ${windowsText(p, setup)}`;
    case 'spread': {
      const parts = [];
      const perDay = num(p.maxPerDay);
      const repeats = num(p.maxDaysWithRepeats);
      if (perDay !== undefined) parts.push(`at most ${perDay} a day`);
      if (repeats !== undefined) parts.push(`more than 1 a day on at most ${plural(repeats, 'day', 'days')}`);
      if (p.notConsecutiveDays === true) parts.push('not on days in a row');
      return parts.length ? parts.join(', ') : 'spread over the week';
    }
    case 'consecutive': {
      const gap = num(p.breakMinutes);
      const inRow = num(p.maxInRow);
      const base = `no more than ${inRow === undefined ? 'a few' : inRow} in a row`;
      return gap !== undefined && gap !== 10 ? `${base}, a ${gap}-minute gap starts a new run` : base;
    }
    case 'load': {
      const parts = [];
      const perDay = num(p.maxPerDay);
      const perWeek = num(p.maxPerWeek);
      const days = num(p.maxDaysPerWeek);
      const spares = num(p.maxSparesPerDay);
      if (perDay !== undefined) parts.push(`at most ${perDay} a day`);
      if (perWeek !== undefined) parts.push(`at most ${perWeek} a week`);
      if (days !== undefined) parts.push(`on at most ${plural(days, 'day', 'days')} a week`);
      if (spares !== undefined) parts.push(spares === 0 ? 'no spares in the day' : `at most ${plural(spares, 'spare', 'spares')} a day`);
      return parts.length ? parts.join(', ') : 'a limit still to set';
    }
    case 'same_time':
      return 'at the same time each day';
    case 'order': {
      const before = namesOf(p.beforeActivityIds, setup.activities);
      return `after ${before.length ? listText(before) : 'another lesson'} on the same day`;
    }
    case 'avoid_after':
      return `not right after ${breakLabel(setup, p.breakId) || 'a break'}`;
    default:
      return 'a rule';
  }
}

/** The card's plain sentence, built from the setup's names. */
function ruleSentence(rule, setup) {
  const s = setup && typeof setup === 'object' ? setup : {};
  return `${subject(rule, s)}: ${predicate(rule, s)}`;
}

/** What a rule says: its own text when it has some, else the sentence. */
const ruleCardText = (rule, setup) => (typeof rule.text === 'string' && rule.text.trim()) || ruleSentence(rule, setup);

module.exports = { ruleSentence, ruleCardText, timeSpan, clock };
