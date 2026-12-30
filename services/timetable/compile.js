// compileSetup turns a TimetableSetup into the solver's input (the shape
// services/scheduleSolver/normalize.js accepts), plus an idMap from solver ids
// back to setup ids and names for messages. Pure; call validateSetup first.
//
//   compileSetup(setup, { budgetMs, candidateCount }) -> { input, idMap }
//
// What maps to what:
//   people -> teachers, groups -> classGroups, places -> rooms, and
//   activities (plus the round robin's games) -> courses, keeping their ids.
//   An activity's peopleIds of one is its teacherId; more is a candidate pool
//   (teacherCandidateIds); none is a stand-in teacher of its own ("No one"),
//   which never clashes with anything. groupIds[0] is classGroupId and the
//   whole list is classGroupIds. minutes defaults to setup.defaultMinutes;
//   maxPerDay defaults to perWeek (no daily cap: spreading is a rule).
//   Days with hours become days, each with its label, numbered by their own
//   `iso` for every template (templates.js dayNumber): the web keeps a day's
//   iso when another day is deleted, so a rule's dayId, a lesson's day and the
//   web's grid agree. Each break is a fixed block on its day, for its groups
//   or, without groupIds, for everyone.
//
// Rules: setup kinds map onto solver kinds with their ids compiled
// (activityIds -> courseIds, peopleIds -> teacherIds, groupIds ->
// classGroupIds, placeIds -> roomIds) and each window's dayId turned into an
// ISO `day`. Lesson kinds use any mix of lists as filters. An empty target
// means every lesson (all classGroupIds) for lesson kinds and everyone (all
// teachers and groups) for availability, consecutive and load. Then:
//   - avoid_after becomes window never [end, end + snap) on each day that has
//     the break, keeping its target. `end` is where the break ends, or where
//     the breaks that touch it end ("right after lunch" with Dhuhr straight
//     after lunch means after Dhuhr). Only a break for everyone, or for the
//     same classes, carries the chain on. A break for some classes narrows
//     the rule to those classes; days whose break is for a different set get
//     their own solver rule ("<id>-2"), and a day with no class in common
//     gets none.
//   - a Must availability on people goes into those teachers' allowedDays
//     and excludedWindows, so the pre-check and the explainer see it. Only
//     its groups and places, if any, stay a solver rule.
//   - a load's maxSparesPerDay goes onto each person's own maxSparesPerDay,
//     always kept, and the rest of that rule is Must too (the Check screen
//     shows it as "Always kept"). The other load limits stay a solver rule;
//     with none left there is no solver rule.
//   - a person's own maxDaysPerWeek is the teacher's maxDaysPerWeek; their
//     maxPerDay and maxPerWeek become one Must load rule.
// idMap.setupRules says, for every setup rule, which solver rules (if any:
// solverRuleId is the first of solverRuleIds) and which teachers' fields
// now carry it.

const { TEMPLATES, dayNumber } = require('./templates');
const { expandPairings } = require('./roundRobin');

// The solver's grid when config.snapMinutes is unset (normalize.js
// normalizeConfig). The compiler leaves the snap alone unless the template
// sets one, and needs the value only for avoid_after.
const SOLVER_DEFAULT_SNAP = 5;
const DEFAULT_WEIGHT = 10;
const STAND_IN_NAME = 'No one';

const LESSON_KINDS = new Set(['window', 'spread', 'same_time', 'order', 'avoid_after']);
const TARGETS = [
  ['activityIds', 'courseIds'],
  ['peopleIds', 'teacherIds'],
  ['groupIds', 'classGroupIds'],
  ['placeIds', 'roomIds'],
];
const PARAM_KEYS = {
  spread: ['maxPerDay', 'maxDaysWithRepeats', 'notConsecutiveDays'],
  consecutive: ['maxInRow', 'breakMinutes'],
  load: ['maxPerDay', 'maxPerWeek', 'maxDaysPerWeek'],
};

const isSet = (v) => v !== undefined && v !== null;
const unique = (list) => [...new Set(Array.isArray(list) ? list : [])];
const byStart = (a, b) => a.startMin - b.startMin || a.endMin - b.endMin;

function pick(params, keys) {
  const out = {};
  for (const key of keys) if (isSet(params[key])) out[key] = params[key];
  return out;
}

// An id not in `used`, which then holds it.
function freeId(base, used) {
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  used.add(id);
  return id;
}

// Sorted, with touching and overlapping intervals joined.
function merge(intervals) {
  const out = [];
  for (const iv of [...intervals].sort(byStart)) {
    const last = out[out.length - 1];
    if (last && iv.startMin <= last.endMin) last.endMin = Math.max(last.endMin, iv.endMin);
    else out.push({ startMin: iv.startMin, endMin: iv.endMin });
  }
  return out;
}

// The parts of `span` that no merged interval covers.
function gaps(merged, span) {
  const out = [];
  let cursor = span.startMin;
  for (const iv of merged) {
    if (iv.startMin > cursor) out.push({ startMin: cursor, endMin: Math.min(iv.startMin, span.endMin) });
    cursor = Math.max(cursor, iv.endMin);
  }
  if (cursor < span.endMin) out.push({ startMin: cursor, endMin: span.endMin });
  return out.filter((iv) => iv.endMin > iv.startMin);
}

// Where a break ends once the breaks that touch it are counted: lunch 12:05 to
// 12:45 then Dhuhr 12:45 to 13:00 ends at 13:00. A break carries the chain on
// when it is for everyone or for the same classes as the first break, and it
// starts by the time the chain so far ends.
function chainEnd(first, breaks) {
  const groupsOf = (b) => unique(b.groupIds).sort().join('\n');
  const own = groupsOf(first);
  let end = first.endMin;
  for (let grew = true; grew; ) {
    grew = false;
    for (const b of breaks) {
      const joins = groupsOf(b) === '' || groupsOf(b) === own;
      if (joins && b.startMin <= end && b.endMin > end) {
        end = b.endMin;
        grew = true;
      }
    }
  }
  return end;
}

// "Not right after this break" as never-windows, one set per group of
// classes: [end, end + snap) on each open day that has the break, where end
// is chainEnd. A break for some classes only blocks those classes (and only
// the ones the rule names, if it names any). Days whose break is for a
// different set of classes get a set of their own; a day with no class in
// common gets none. `days` = [{ iso, breaks: [{ id, startMin, endMin,
// groupIds? }] }], open days only. -> [{ classGroupIds | null, windows }]
function avoidAfterScopes({ breakId, classGroupIds: named, days, snap }) {
  const scopes = new Map(); // sorted classes -> { classGroupIds, windows }
  for (const d of days) {
    for (const b of d.breaks || []) {
      if (b.id !== breakId) continue;
      const breakGroups = unique(b.groupIds);
      let classGroupIds = named || null;
      if (breakGroups.length) {
        classGroupIds = classGroupIds ? classGroupIds.filter((id) => breakGroups.includes(id)) : breakGroups;
        if (!classGroupIds.length) continue;
      }
      const key = classGroupIds ? [...classGroupIds].sort().join('\n') : '';
      if (!scopes.has(key)) scopes.set(key, { classGroupIds, windows: [] });
      const end = chainEnd(b, d.breaks);
      scopes.get(key).windows.push({ day: d.iso, startMin: end, endMin: end + snap });
    }
  }
  return [...scopes.values()];
}

function solverTarget(target) {
  const out = {};
  for (const [from, to] of TARGETS) {
    const ids = unique(target && target[from]);
    if (ids.length) out[to] = ids;
  }
  return out;
}

function compileSetup(setup, { budgetMs, candidateCount } = {}) {
  const template = TEMPLATES[setup.template] || TEMPLATES.school;
  const snap = template.snapMinutes || SOLVER_DEFAULT_SNAP;
  const games = expandPairings(setup);
  const activities = [...setup.activities, ...games];
  const gameIds = new Set(games.map((g) => g.id));
  const allGroupIds = setup.groups.map((g) => g.id);
  const allPeopleIds = setup.people.map((p) => p.id);

  const idMap = { days: {}, teachers: {}, classGroups: {}, rooms: {}, courses: {}, rules: {}, setupRules: {} };

  // ── Days, hours and breaks.
  const isoOf = new Map();
  setup.days.forEach((d, i) => {
    const iso = dayNumber(setup.template, d, i);
    isoOf.set(d.id, iso);
    idMap.days[iso] = { id: d.id, label: d.label };
  });
  const open = setup.days
    .filter((d) => Array.isArray(d.ranges) && d.ranges.length > 0)
    .map((d) => {
      const ranges = [...d.ranges].sort(byStart).map((r) => ({ startMin: r.startMin, endMin: r.endMin }));
      const span = { startMin: ranges[0].startMin, endMin: Math.max(...ranges.map((r) => r.endMin)) };
      return { iso: isoOf.get(d.id), day: d, ranges, span };
    });
  const days = open.map((o) => ({ day: o.iso, label: o.day.label, fillableRanges: o.ranges }));
  const fixedBlocks = open.flatMap((o) =>
    (o.day.breaks || []).map((b) => ({
      label: b.label,
      day: o.iso,
      startMin: b.startMin,
      endMin: b.endMin,
      classGroupIds: unique(b.groupIds),
    }))
  );
  const compileWindows = (windows) =>
    windows.map((w) => {
      const out = {};
      if (isSet(w.dayId)) out.day = isoOf.get(w.dayId);
      out.startMin = w.startMin;
      out.endMin = w.endMin;
      return out;
    });

  // ── People, groups and places.
  const teacherById = new Map();
  const teachers = setup.people.map((p) => {
    const t = { teacherId: p.id, name: p.name };
    if (isSet(p.maxDaysPerWeek)) t.maxDaysPerWeek = p.maxDaysPerWeek;
    teacherById.set(p.id, t);
    idMap.teachers[p.id] = { id: p.id, name: p.name, ruleIds: [] };
    return t;
  });
  const classGroups = setup.groups.map((g) => {
    idMap.classGroups[g.id] = { id: g.id, name: g.name };
    return { classGroupId: g.id, name: g.name };
  });
  const rooms = setup.places.map((p) => {
    idMap.rooms[p.id] = { id: p.id, name: p.name };
    return { roomId: p.id, name: p.name };
  });

  // ── Rules.
  const rules = [];
  const ruleIdsUsed = new Set(setup.rules.map((r) => r.id));
  const folded = new Map(); // personId -> Must availability rules in their own fields
  const carry = (entry, personId, ruleId) => {
    if (!entry.teacherIds.includes(personId)) entry.teacherIds.push(personId);
    const ids = idMap.teachers[personId].ruleIds;
    if (!ids.includes(ruleId)) ids.push(ruleId);
  };

  for (const rule of setup.rules) {
    const entry = { solverRuleId: null, solverRuleIds: [], teacherIds: [] };
    idMap.setupRules[rule.id] = entry;
    const params = rule.params || {};
    const target = solverTarget(rule.target);
    if (Object.keys(target).length === 0) {
      if (!LESSON_KINDS.has(rule.kind) && allPeopleIds.length) target.teacherIds = [...allPeopleIds];
      if (allGroupIds.length) target.classGroupIds = [...allGroupIds];
    }

    let solver = null; // or a list of them, each with its own target
    let strength = rule.strength;
    switch (rule.kind) {
      case 'window':
        solver = { kind: 'window', params: { mode: params.mode, windows: compileWindows(params.windows) } };
        break;
      case 'availability': {
        const compiledParams = { mode: params.mode, windows: compileWindows(params.windows) };
        if (rule.strength === 'must' && target.teacherIds) {
          for (const id of target.teacherIds) {
            if (!folded.has(id)) folded.set(id, []);
            folded.get(id).push(rule);
            carry(entry, id, rule.id);
          }
          delete target.teacherIds;
          if (target.classGroupIds || target.roomIds) solver = { kind: 'availability', params: compiledParams };
        } else {
          solver = { kind: 'availability', params: compiledParams };
        }
        break;
      }
      case 'spread':
      case 'consecutive':
        solver = { kind: rule.kind, params: pick(params, PARAM_KEYS[rule.kind]) };
        break;
      case 'load': {
        if (isSet(params.maxSparesPerDay)) {
          // The Check screen locks a rule with spares as "Always kept", so
          // all of it is Must, whatever strength it was stored with.
          strength = 'must';
          for (const id of target.teacherIds || []) {
            const t = teacherById.get(id);
            t.maxSparesPerDay = isSet(t.maxSparesPerDay) ? Math.min(t.maxSparesPerDay, params.maxSparesPerDay) : params.maxSparesPerDay;
            carry(entry, id, rule.id);
          }
        }
        const limits = pick(params, PARAM_KEYS.load);
        if (Object.keys(limits).length) solver = { kind: 'load', params: limits };
        break;
      }
      case 'same_time':
        solver = { kind: 'same_time', params: {} };
        break;
      case 'order':
        solver = { kind: 'order', params: { beforeActivityIds: unique(params.beforeActivityIds) } };
        break;
      case 'avoid_after': {
        const week = open.map((o) => ({ iso: o.iso, breaks: o.day.breaks || [] }));
        solver = avoidAfterScopes({ breakId: params.breakId, classGroupIds: target.classGroupIds || null, days: week, snap })
          .map(({ classGroupIds, windows }) => ({
            kind: 'window',
            target: classGroupIds ? { ...target, classGroupIds } : target,
            params: { mode: 'never', windows },
          }));
        break;
      }
      default:
        break;
    }
    const parts = Array.isArray(solver) ? solver : solver ? [solver] : [];
    parts.forEach((part, i) => {
      // The first keeps the setup rule's id; more get "<id>-2", "<id>-3".
      const ruleId = i === 0 ? rule.id : freeId(rule.id, ruleIdsUsed);
      const out = { ruleId, kind: part.kind, strength };
      if (strength === 'prefer') out.weight = isSet(rule.weight) ? rule.weight : DEFAULT_WEIGHT;
      out.target = part.target || target;
      out.params = part.params;
      rules.push(out);
      entry.solverRuleIds.push(ruleId);
      idMap.rules[ruleId] = { id: rule.id, text: rule.text || '' };
    });
    entry.solverRuleId = entry.solverRuleIds[0] || null;
  }

  // Must availability, folded into each teacher's allowed days and excluded
  // windows: a day the rules close completely is a day off.
  for (const [personId, list] of folded) {
    const blocked = new Map(open.map((o) => [o.iso, []]));
    for (const rule of list) {
      const windows = rule.params.windows.map((w) => ({
        day: isSet(w.dayId) ? isoOf.get(w.dayId) : null,
        startMin: w.startMin,
        endMin: w.endMin,
      }));
      for (const o of open) {
        const here = windows.filter((w) => w.day === null || w.day === o.iso);
        if (rule.params.mode === 'never') blocked.get(o.iso).push(...here);
        else blocked.get(o.iso).push(...gaps(merge(here), o.span));
      }
    }
    const allowedDays = [];
    const excludedWindows = [];
    for (const o of open) {
      const closed = merge(blocked.get(o.iso))
        .map((iv) => ({ startMin: Math.max(iv.startMin, o.span.startMin), endMin: Math.min(iv.endMin, o.span.endMin) }))
        .filter((iv) => iv.endMin > iv.startMin);
      const off = o.ranges.every((r) => closed.some((iv) => iv.startMin <= r.startMin && iv.endMin >= r.endMin));
      if (off) continue;
      allowedDays.push(o.iso);
      for (const iv of closed) excludedWindows.push({ day: o.iso, ...iv });
    }
    const t = teacherById.get(personId);
    t.allowedDays = allowedDays;
    t.excludedWindows = excludedWindows;
  }

  // A person's own limits on lessons a day and a week: one Must load rule.
  for (const p of setup.people) {
    const limits = {};
    const words = [];
    if (isSet(p.maxPerDay)) {
      limits.maxPerDay = p.maxPerDay;
      words.push(`at most ${p.maxPerDay} a day`);
    }
    if (isSet(p.maxPerWeek)) {
      limits.maxPerWeek = p.maxPerWeek;
      words.push(`at most ${p.maxPerWeek} a week`);
    }
    if (!words.length) continue;
    const ruleId = freeId(`limits:${p.id}`, ruleIdsUsed);
    rules.push({ ruleId, kind: 'load', strength: 'must', target: { teacherIds: [p.id] }, params: limits });
    idMap.rules[ruleId] = { id: null, personId: p.id, text: `${p.name}: ${words.join(', ')}` };
  }

  // ── Activities and games.
  const teacherIdsUsed = new Set(allPeopleIds);
  const courses = activities.map((a) => {
    const groupIds = unique(a.groupIds);
    const course = {
      courseId: a.id,
      classGroupId: groupIds[0],
      classGroupIds: groupIds,
      name: a.name,
      sessionsPerWeek: a.perWeek,
      durationMinutes: isSet(a.minutes) ? a.minutes : setup.defaultMinutes,
      maxPerDay: isSet(a.maxPerDay) ? a.maxPerDay : a.perWeek,
    };
    const people = unique(a.peopleIds);
    if (people.length === 1) {
      course.teacherId = people[0];
    } else if (people.length > 1) {
      course.teacherCandidateIds = people;
    } else {
      const standIn = freeId(`nobody:${a.id}`, teacherIdsUsed);
      teachers.push({ teacherId: standIn, name: STAND_IN_NAME });
      idMap.teachers[standIn] = { id: null, name: STAND_IN_NAME, standInFor: a.id, ruleIds: [] };
      course.teacherId = standIn;
    }
    if (isSet(a.placeId)) course.roomId = a.placeId;
    if (isSet(a.parallelGroup)) course.parallelGroup = a.parallelGroup;
    idMap.courses[a.id] = { id: a.id, name: a.name, groupIds: [...groupIds], pairing: gameIds.has(a.id) };
    return course;
  });

  const config = { defaultCourseDurationMinutes: setup.defaultMinutes };
  if (template.snapMinutes) config.snapMinutes = template.snapMinutes;
  if (isSet(budgetMs)) config.timeBudgetMs = budgetMs;
  if (isSet(candidateCount)) config.candidateCount = candidateCount;

  return {
    input: { config, days, fixedBlocks, teachers, rooms, classGroups, courses, pins: [], periodRules: [], rules },
    idMap,
  };
}

module.exports = { compileSetup, avoidAfterScopes, SOLVER_DEFAULT_SNAP };
