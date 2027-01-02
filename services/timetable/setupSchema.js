// The setup document (TimetableSetup): one shape for schools, camps, events
// and leagues, stored as JSON. validateSetup checks its shape, its size caps
// and that every id points at something, and words each problem plainly with
// the template's own words. Pure.
//
//   validateSetup(setup) -> { ok, errors: [{ path, message }] }
//
// `path` is a JSON pointer into the setup, the same form SetupPatch uses.
// An empty list is fine (a blank form, or a read that found nothing); what a
// build needs on top of a valid shape is the quick check's business.
//
// The shape (schoolmule src/lib/timetable/types.ts has the same in TS):
//   { version: 1, template, defaultMinutes,
//     days: [{ id, label, iso, ranges: [{startMin, endMin}], breaks: [{ id, label, startMin, endMin, groupIds? }] }],
//     groups: [{ id, name }], people: [{ id, name, role?, maxPerDay?, maxPerWeek?, maxDaysPerWeek? }],
//     places: [{ id, name }],
//     activities: [{ id, name, groupIds, peopleIds, placeId?, perWeek, minutes?, maxPerDay?, parallelGroup? }],
//     rules: [SetupRule], pairings? }
// Optional fields may also be null, which reads as not set.

const LIMITS = require('../../config/timetableLimits');
const { TEMPLATES, wordsFor, dayNumber } = require('./templates');

const TEMPLATE_IDS = Object.keys(TEMPLATES);
const RULE_KINDS = ['window', 'availability', 'spread', 'consecutive', 'load', 'same_time', 'order', 'avoid_after'];
const ENTITY_KINDS = new Set(['availability', 'consecutive', 'load']);
const TARGET_KEYS = ['activityIds', 'peopleIds', 'groupIds', 'placeIds'];
const LIST_OF_TARGET = { activityIds: 'activities', peopleIds: 'people', groupIds: 'groups', placeIds: 'places' };
const PARAM_KEYS = {
  window: ['mode', 'windows'],
  availability: ['mode', 'windows'],
  spread: ['maxPerDay', 'maxDaysWithRepeats', 'notConsecutiveDays'],
  consecutive: ['maxInRow', 'breakMinutes'],
  load: ['maxPerDay', 'maxPerWeek', 'maxDaysPerWeek', 'maxSparesPerDay'],
  same_time: [],
  order: ['beforeActivityIds'],
  avoid_after: ['breakId'],
};
// How each number in a rule reads in a message.
const PARAM_WORDS = {
  maxPerDay: 'the most a day',
  maxPerWeek: 'the most a week',
  maxDaysPerWeek: 'the most days a week',
  maxDaysWithRepeats: 'the days with repeats',
  maxSparesPerDay: 'the most spares a day',
  breakMinutes: 'the gap that starts a new run',
};
const KEYS = {
  top: ['version', 'template', 'defaultMinutes', 'days', 'groups', 'people', 'places', 'activities', 'rules', 'pairings'],
  day: ['id', 'label', 'iso', 'ranges', 'breaks'],
  range: ['startMin', 'endMin'],
  break: ['id', 'label', 'startMin', 'endMin', 'groupIds'],
  group: ['id', 'name'],
  person: ['id', 'name', 'role', 'maxPerDay', 'maxPerWeek', 'maxDaysPerWeek'],
  place: ['id', 'name'],
  activity: ['id', 'name', 'groupIds', 'peopleIds', 'placeId', 'perWeek', 'minutes', 'maxPerDay', 'parallelGroup'],
  rule: ['id', 'kind', 'strength', 'weight', 'target', 'params', 'source', 'text'],
  window: ['dayId', 'startMin', 'endMin'],
  source: ['quote', 'file', 'page', 'assumed'],
  pairings: ['mode', 'groupIds', 'perPair', 'minutes', 'placeIds', 'name', 'peopleIds'],
};
const LISTS = ['days', 'groups', 'people', 'places', 'activities', 'rules'];
const MAX_DAYS = 7;
const DAY_END = 24 * 60;
const MAX_ERRORS = 50;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, min, max = Infinity) => Number.isInteger(v) && v >= min && v <= max;
const isName = (v) => typeof v === 'string' && v.trim() !== '';
const isId = (v) => typeof v === 'string' && v !== '';
const isUnset = (v) => v === undefined || v === null;
const pointerKey = (k) => String(k).replace(/~/g, '~0').replace(/\//g, '~1');
const timeOk = (t) => isObj(t) && isInt(t.startMin, 0, DAY_END) && isInt(t.endMin, 0, DAY_END) && t.endMin > t.startMin;

/** Games a round robin makes: every pair of its distinct groups, perPair times. */
function pairingGames(pairings) {
  if (!isObj(pairings) || !Array.isArray(pairings.groupIds) || !isInt(pairings.perPair, 1)) return 0;
  const n = new Set(pairings.groupIds.filter(isId)).size;
  return ((n * (n - 1)) / 2) * pairings.perPair;
}

function validateSetup(setup) {
  const errors = [];
  const add = (path, message) => {
    if (errors.length < MAX_ERRORS) errors.push({ path, message });
  };
  const done = () => ({ ok: errors.length === 0, errors });

  if (!isObj(setup)) {
    add('', "That isn't a timetable setup.");
    return done();
  }
  const w = wordsFor(setup.template);
  const unknownKeys = (obj, allowed, path) => {
    for (const k of Object.keys(obj)) {
      if (!allowed.includes(k)) add(`${path}/${pointerKey(k)}`, `"${k}" isn't part of a timetable setup.`);
    }
  };

  // ── The top level. A list that isn't a list stops here: nothing below could be checked.
  unknownKeys(setup, KEYS.top, '');
  if (setup.version !== 1) add('/version', "This setup is from a version we can't read.");
  if (!TEMPLATE_IDS.includes(setup.template)) add('/template', 'Pick what you are scheduling: a school, a camp, an event or a league.');
  if (!isInt(setup.defaultMinutes, 5, 480)) add('/defaultMinutes', `A ${w.lesson.one} lasts 5 to 480 minutes.`);
  let broken = false;
  for (const key of LISTS) {
    if (!Array.isArray(setup[key])) {
      add(`/${key}`, `The list of ${listWord(w, key)} is missing.`);
      broken = true;
    }
  }
  if (!isUnset(setup.pairings) && !isObj(setup.pairings)) {
    add('/pairings', "The round robin can't be read.");
    broken = true;
  }
  if (broken) return done();

  // ── Size caps. Over a cap, the plain refusal is the only message.
  const caps = [
    ['days', MAX_DAYS],
    ['groups', LIMITS.MAX_GROUPS],
    ['people', LIMITS.MAX_PEOPLE],
    ['places', LIMITS.MAX_PLACES],
    ['activities', LIMITS.MAX_ACTIVITIES],
    ['rules', LIMITS.MAX_RULES],
  ];
  let over = false;
  for (const [key, max] of caps) {
    if (setup[key].length > max) {
      add(`/${key}`, `Up to ${max} ${listWord(w, key)} for now.`);
      over = true;
    }
  }
  const sessions =
    setup.activities.reduce((n, a) => n + (isObj(a) && isInt(a.perWeek, 1) ? a.perWeek : 0), 0) + pairingGames(setup.pairings);
  if (sessions > LIMITS.MAX_SESSIONS_PER_WEEK) {
    add('/activities', `Up to ${LIMITS.MAX_SESSIONS_PER_WEEK} ${w.lesson.many} a week for now.`);
    over = true;
  }
  if (over) return done();

  // ── Lists with ids and names.
  const ids = {};
  const named = (key, item, i) => {
    const p = `/${key}/${i}`;
    if (!isObj(item)) {
      add(p, `Each ${w.one[key]} needs an id and a name.`);
      return false;
    }
    unknownKeys(item, KEYS[ITEM_KIND[key]], p);
    if (!isId(item.id)) add(`${p}/id`, `Each ${w.one[key]} needs an id.`);
    else if (ids[key].has(item.id)) add(`${p}/id`, `Two ${w.many[key]} share the id "${item.id}".`);
    else ids[key].add(item.id);
    if (!isName(item.name)) add(`${p}/name`, `Each ${w.one[key]} needs a name.`);
    return true;
  };
  for (const key of ['groups', 'people', 'places', 'activities']) ids[key] = new Set();
  setup.groups.forEach((g, i) => named('groups', g, i));
  setup.people.forEach((person, i) => {
    if (!named('people', person, i)) return;
    const p = `/people/${i}`;
    const who = isName(person.name) ? person.name : `This ${w.one.people}`;
    if (!isUnset(person.role) && typeof person.role !== 'string') add(`${p}/role`, `${who}: the role must be words.`);
    if (!isUnset(person.maxPerDay) && !isInt(person.maxPerDay, 1)) {
      add(`${p}/maxPerDay`, `${who}: the most ${w.lesson.many} a day must be a whole number, 1 or more.`);
    }
    if (!isUnset(person.maxPerWeek) && !isInt(person.maxPerWeek, 1)) {
      add(`${p}/maxPerWeek`, `${who}: the most ${w.lesson.many} a week must be a whole number, 1 or more.`);
    }
    if (!isUnset(person.maxDaysPerWeek) && !isInt(person.maxDaysPerWeek, 1, 7)) {
      add(`${p}/maxDaysPerWeek`, `${who}: the most days a week must be from 1 to 7.`);
    }
  });
  setup.places.forEach((place, i) => named('places', place, i));

  // ── Days, their hours and breaks.
  const dayIds = new Set();
  const breakIds = new Set();
  const isoSeen = new Map();
  setup.days.forEach((day, i) => {
    const p = `/days/${i}`;
    if (!isObj(day)) {
      add(p, `Each ${w.one.days} needs an id, a name and hours.`);
      return;
    }
    unknownKeys(day, KEYS.day, p);
    if (!isId(day.id)) add(`${p}/id`, `Each ${w.one.days} needs an id.`);
    else if (dayIds.has(day.id)) add(`${p}/id`, `Two ${w.many.days} share the id "${day.id}".`);
    else dayIds.add(day.id);
    if (!isName(day.label)) add(`${p}/label`, `Each ${w.one.days} needs a name.`);
    const label = isName(day.label) ? day.label : `This ${w.one.days}`;
    if (setup.template === 'school') {
      if (!isInt(day.iso, 1, 7)) add(`${p}/iso`, `${label} needs to be a weekday.`);
      else if (isoSeen.has(day.iso)) add(`${p}/iso`, `${label} is the same weekday as ${isoSeen.get(day.iso)}.`);
      else isoSeen.set(day.iso, label);
    } else {
      // The day number lessons and rules use (templates.js dayNumber). A day
      // deleted leaves a gap; an older day with none counts by its place.
      const number = dayNumber(setup.template, day, i);
      if (!isUnset(day.iso) && !isInt(day.iso, 1, 7)) add(`${p}/iso`, `${label} needs a day number from 1 to 7.`);
      else if (isoSeen.has(number)) add(`${p}/iso`, `${label} has the same day number as ${isoSeen.get(number)}.`);
      else isoSeen.set(number, label);
    }
    if (!Array.isArray(day.ranges)) {
      add(`${p}/ranges`, `${label} needs a list of open hours.`);
    } else {
      day.ranges.forEach((r, j) => {
        if (isObj(r)) unknownKeys(r, KEYS.range, `${p}/ranges/${j}`);
        if (!timeOk(r)) add(`${p}/ranges/${j}`, `${label}: open hours must end after they start, within the day.`);
      });
      const sorted = day.ranges
        .map((r, j) => ({ r, j }))
        .filter(({ r }) => timeOk(r))
        .sort((a, b) => a.r.startMin - b.r.startMin || a.r.endMin - b.r.endMin);
      let reach = -1;
      for (const { r, j } of sorted) {
        if (r.startMin < reach) add(`${p}/ranges/${j}`, `${label}: two stretches of open hours overlap.`);
        reach = Math.max(reach, r.endMin);
      }
    }
    if (!Array.isArray(day.breaks)) {
      add(`${p}/breaks`, `${label} needs a list of breaks, even an empty one.`);
      return;
    }
    day.breaks.forEach((b, j) => {
      const bp = `${p}/breaks/${j}`;
      if (!isObj(b)) {
        add(bp, `Each break needs an id, a name and times.`);
        return;
      }
      unknownKeys(b, KEYS.break, bp);
      if (!isId(b.id)) add(`${bp}/id`, 'Each break needs an id.');
      else breakIds.add(b.id);
      if (!isName(b.label)) add(`${bp}/label`, 'Each break needs a name.');
      if (!timeOk(b)) add(bp, `${isName(b.label) ? b.label : 'A break'} on ${label} must end after it starts, within the day.`);
      if (!isUnset(b.groupIds)) {
        if (!Array.isArray(b.groupIds)) add(`${bp}/groupIds`, `${isName(b.label) ? b.label : 'A break'} lists its ${w.many.groups} in a way we can't read.`);
        else {
          b.groupIds.forEach((id, k) => {
            if (!ids.groups.has(id)) add(`${bp}/groupIds/${k}`, `${isName(b.label) ? b.label : 'A break'} names a ${w.one.groups} that isn't in your list.`);
          });
        }
      }
    });
  });

  // ── Activities.
  const idList = (value, path, who, key, { required, max }) => {
    if (!Array.isArray(value)) {
      add(path, `${who} lists its ${w.many[key]} in a way we can't read.`);
      return;
    }
    if (required && value.length === 0) add(path, `${who} needs at least one ${w.one[key]}.`);
    // A pool this big makes a model the solver won't build.
    if (max && value.length > max) {
      add(path, `${who} can have up to ${max} ${w.many[key]} to choose from.`);
      return;
    }
    const seen = new Set();
    value.forEach((id, k) => {
      if (!ids[key].has(id)) add(`${path}/${k}`, `${who} names a ${w.one[key]} that isn't in your list.`);
      else if (seen.has(id)) add(`${path}/${k}`, `${who} lists the same ${w.one[key]} twice.`);
      seen.add(id);
    });
  };
  const splitLead = new Map();
  setup.activities.forEach((a, i) => {
    if (!named('activities', a, i)) return;
    const p = `/activities/${i}`;
    const who = isName(a.name) ? a.name : `This ${w.one.activities}`;
    idList(a.groupIds, `${p}/groupIds`, who, 'groups', { required: true });
    idList(a.peopleIds, `${p}/peopleIds`, who, 'people', { required: false, max: LIMITS.MAX_PEOPLE_PER_ACTIVITY });
    if (!isUnset(a.placeId) && !ids.places.has(a.placeId)) add(`${p}/placeId`, `${who} names a ${w.one.places} that isn't in your list.`);
    if (!isInt(a.perWeek, 1)) add(`${p}/perWeek`, `${who} needs a whole number of ${w.lesson.many} a week, 1 or more.`);
    if (!isUnset(a.minutes) && !isInt(a.minutes, 5, 480)) add(`${p}/minutes`, `${who} must last 5 to 480 minutes.`);
    if (!isUnset(a.maxPerDay) && !isInt(a.maxPerDay, 1)) add(`${p}/maxPerDay`, `${who}: the most a day must be a whole number, 1 or more.`);
    if (!isUnset(a.parallelGroup)) {
      if (!isName(a.parallelGroup)) {
        add(`${p}/parallelGroup`, `${who} runs alongside other ${w.lesson.many}, so that set needs a name.`);
      } else {
        const minutes = isUnset(a.minutes) ? setup.defaultMinutes : a.minutes;
        const lead = splitLead.get(a.parallelGroup);
        if (!lead) splitLead.set(a.parallelGroup, { who, perWeek: a.perWeek, minutes });
        else if (lead.perWeek !== a.perWeek || lead.minutes !== minutes) {
          add(`${p}/parallelGroup`, `${who} runs at the same time as ${lead.who}, so they need the same number a week and the same length.`);
        }
      }
    }
  });

  // ── Rules.
  const ruleIds = new Set();
  const ruleContext = { add, w, ids, dayIds, breakIds, ruleIds, unknownKeys };
  setup.rules.forEach((rule, i) => checkRule(rule, i, ruleContext));

  // ── The round robin.
  const pr = setup.pairings;
  if (isObj(pr)) {
    unknownKeys(pr, KEYS.pairings, '/pairings');
    const who = 'The round robin';
    if (pr.mode !== 'round_robin') add('/pairings/mode', `${who} can only play every pair.`);
    if (Array.isArray(pr.groupIds) && new Set(pr.groupIds).size < 2) {
      add('/pairings/groupIds', `${who} needs at least two ${w.many.groups}.`);
    } else {
      idList(pr.groupIds, '/pairings/groupIds', who, 'groups', { required: true });
    }
    if (!isInt(pr.perPair, 1)) add('/pairings/perPair', `${who} needs how many ${w.lesson.many} each pair plays, 1 or more.`);
    if (!isInt(pr.minutes, 5, 480)) add('/pairings/minutes', `${who}: a ${w.lesson.one} lasts 5 to 480 minutes.`);
    idList(pr.placeIds, '/pairings/placeIds', who, 'places', { required: false });
    idList(pr.peopleIds, '/pairings/peopleIds', who, 'people', { required: false, max: LIMITS.MAX_PEOPLE_PER_ACTIVITY });
    if (!isUnset(pr.name) && typeof pr.name !== 'string') add('/pairings/name', `${who} needs its name in words.`);
  }

  return done();
}

// One rule's checks, shared by validateSetup and validateRule: `ctx` holds
// where problems go (add), the template's words and the ids the rule may name.
function checkRule(rule, i, ctx) {
  const { add, w, ids, dayIds, breakIds, ruleIds, unknownKeys } = ctx;
  const p = `/rules/${i}`;
  if (!isObj(rule)) {
    add(p, 'Each rule needs a kind, a target and a source.');
    return;
  }
  unknownKeys(rule, KEYS.rule, p);
  if (!isId(rule.id)) add(`${p}/id`, 'Each rule needs an id.');
  else if (ruleIds.has(rule.id)) add(`${p}/id`, `Two rules share the id "${rule.id}".`);
  else ruleIds.add(rule.id);
  const name = isName(rule.text) ? `The rule "${rule.text.trim()}"` : 'A rule';
  if (rule.strength !== 'must' && rule.strength !== 'prefer') add(`${p}/strength`, `${name} must be Must or Prefer.`);
  if (!isUnset(rule.weight) && !isInt(rule.weight, 1)) add(`${p}/weight`, `${name} needs a weight of 1 or more.`);
  if (!sourceOk(rule.source)) add(`${p}/source`, `${name} needs the sentence it came from, or why it was assumed.`);
  if (!isUnset(rule.text) && typeof rule.text !== 'string') add(`${p}/text`, `${name} needs its sentence in words.`);
  if (!RULE_KINDS.includes(rule.kind)) {
    add(`${p}/kind`, `${name} is of a kind we don't know.`);
    return;
  }

  // Target: lists of known ids, and the lists the kind allows.
  const used = {};
  if (!isObj(rule.target)) {
    add(`${p}/target`, `${name} needs a target.`);
  } else {
    for (const key of Object.keys(rule.target)) {
      if (!TARGET_KEYS.includes(key)) add(`${p}/target/${pointerKey(key)}`, `${name} has a target we don't know.`);
    }
    for (const key of TARGET_KEYS) {
      const list = rule.target[key];
      if (isUnset(list)) continue;
      const kind = LIST_OF_TARGET[key];
      if (!Array.isArray(list)) {
        add(`${p}/target/${key}`, `${name} lists its ${w.many[kind]} in a way we can't read.`);
        continue;
      }
      list.forEach((id, k) => {
        if (!ids[kind].has(id)) add(`${p}/target/${key}/${k}`, `${name} names a ${w.one[kind]} that isn't in your list.`);
      });
      used[key] = list.length > 0;
    }
  }
  if (ENTITY_KINDS.has(rule.kind) && used.activityIds) {
    add(
      `${p}/target/activityIds`,
      `${name} is about ${w.many.people}, ${w.many.groups} or ${w.many.places}, so it can't name ${w.many.activities}.`
    );
  }
  if (rule.kind === 'load' && used.placeIds) {
    add(`${p}/target/placeIds`, `${name} is about ${w.many.people} or ${w.many.groups}, so it can't name ${w.many.places}.`);
  }
  if ((rule.kind === 'same_time' || rule.kind === 'order') && !used.activityIds) {
    add(`${p}/target/activityIds`, `${name} needs at least one ${w.one.activities}.`);
  }

  // Params, per kind.
  if (!isUnset(rule.params) && !isObj(rule.params)) {
    add(`${p}/params`, `${name} has settings we can't read.`);
    return;
  }
  const params = rule.params || {};
  const pp = `${p}/params`;
  for (const key of Object.keys(params)) {
    if (!PARAM_KEYS[rule.kind].includes(key)) add(`${pp}/${pointerKey(key)}`, `${name} has a setting we don't know: ${key}.`);
  }
  const count = (key, min, max = Infinity) => {
    if (isUnset(params[key])) return false;
    if (!isInt(params[key], min, max)) {
      const range = max === Infinity ? `, ${min} or more` : ` from ${min} to ${max}`;
      add(`${pp}/${key}`, `${name}: ${PARAM_WORDS[key]} must be a whole number${range}.`);
    }
    return true;
  };
  switch (rule.kind) {
    case 'window':
    case 'availability': {
      if (params.mode !== 'only' && params.mode !== 'never') add(`${pp}/mode`, `${name} must say only or never.`);
      if (!Array.isArray(params.windows) || params.windows.length === 0) {
        add(`${pp}/windows`, `${name} needs at least one time.`);
        break;
      }
      params.windows.forEach((win, j) => {
        const wp = `${pp}/windows/${j}`;
        if (!isObj(win) || Object.keys(win).some((k) => !KEYS.window.includes(k))) {
          add(wp, `${name} has a time we can't read.`);
          return;
        }
        if (!timeOk(win)) add(wp, `${name} has a time that must end after it starts, within the day.`);
        if (!isUnset(win.dayId) && !dayIds.has(win.dayId)) add(`${wp}/dayId`, `${name} names a ${w.one.days} that isn't in your list.`);
      });
      break;
    }
    case 'spread': {
      const perDay = count('maxPerDay', 1);
      const repeats = count('maxDaysWithRepeats', 0);
      if (!isUnset(params.notConsecutiveDays) && typeof params.notConsecutiveDays !== 'boolean') {
        add(`${pp}/notConsecutiveDays`, `${name}: "not on days in a row" must be yes or no.`);
      }
      if (!perDay && !repeats && params.notConsecutiveDays !== true) add(pp, `${name} needs a limit.`);
      break;
    }
    case 'consecutive': {
      if (!isInt(params.maxInRow, 1)) add(`${pp}/maxInRow`, `${name} needs how many in a row, 1 or more.`);
      count('breakMinutes', 1);
      break;
    }
    case 'load': {
      const set = [count('maxPerDay', 1), count('maxPerWeek', 1), count('maxDaysPerWeek', 1, 7), count('maxSparesPerDay', 0)];
      if (!set.some(Boolean)) add(pp, `${name} needs a limit.`);
      if (!isUnset(params.maxSparesPerDay) && !used.peopleIds && (used.groupIds || used.placeIds)) {
        add(`${pp}/maxSparesPerDay`, `${name}: spares are for ${w.many.people}, so it needs to name ${w.many.people}.`);
      }
      break;
    }
    case 'order': {
      const before = params.beforeActivityIds;
      if (!Array.isArray(before) || before.length === 0) {
        add(`${pp}/beforeActivityIds`, `${name} needs the ${w.one.activities} that comes first.`);
        break;
      }
      const targets = isObj(rule.target) && Array.isArray(rule.target.activityIds) ? rule.target.activityIds : [];
      before.forEach((id, k) => {
        if (!ids.activities.has(id)) add(`${pp}/beforeActivityIds/${k}`, `${name} names a ${w.one.activities} that isn't in your list.`);
        else if (targets.includes(id)) add(`${pp}/beforeActivityIds/${k}`, `${name} can't put a ${w.one.activities} before itself.`);
      });
      break;
    }
    case 'avoid_after': {
      if (!breakIds.has(params.breakId)) add(`${pp}/breakId`, `${name} names a break that isn't in your week.`);
      break;
    }
    default:
      break;
  }
}

/**
 * One rule on its own, checked the way validateSetup checks it inside a setup.
 * `known` = { template, ids: { activities, people, groups, places }, dayIds, breakIds },
 * each list a Set of ids. Returns [{ path, message }], empty when the rule is fine;
 * paths read as if the rule were the setup's first.
 */
function validateRule(rule, known = {}) {
  const errors = [];
  const add = (path, message) => {
    if (errors.length < MAX_ERRORS) errors.push({ path, message });
  };
  const unknownKeys = (obj, allowed, path) => {
    for (const k of Object.keys(obj)) {
      if (!allowed.includes(k)) add(`${path}/${pointerKey(k)}`, `"${k}" isn't part of a timetable setup.`);
    }
  };
  const given = known.ids || {};
  const ids = {};
  for (const key of ['activities', 'people', 'groups', 'places']) ids[key] = given[key] instanceof Set ? given[key] : new Set(given[key] || []);
  const asSet = (v) => (v instanceof Set ? v : new Set(v || []));
  checkRule(rule, 0, {
    add,
    w: wordsFor(known.template),
    ids,
    dayIds: asSet(known.dayIds),
    breakIds: asSet(known.breakIds),
    ruleIds: new Set(),
    unknownKeys,
  });
  return errors;
}

const ITEM_KIND = { groups: 'group', people: 'person', places: 'place', activities: 'activity' };

function listWord(w, key) {
  return key === 'rules' ? 'rules' : w.many[key];
}

// A rule's source: the sentence it came from ({ quote, file?, page? }), or why it was assumed ({ assumed }).
function sourceOk(s) {
  if (!isObj(s) || Object.keys(s).some((k) => !KEYS.source.includes(k))) return false;
  if (!isUnset(s.file) && typeof s.file !== 'string') return false;
  if (!isUnset(s.page) && !isInt(s.page, 1)) return false;
  if (s.assumed !== undefined) return isName(s.assumed);
  return typeof s.quote === 'string';
}

module.exports = { validateSetup, validateRule, RULE_KINDS, TARGET_KEYS, KEYS, PARAM_KEYS, pairingGames };
