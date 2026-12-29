// The Schedule Planner's Must and Prefer rules (planner_rules). Pure.
//
// A planner rule is the solver's rule (shared context, Task 2) with the
// planner's own ids: { kind, strength, weight?, target: { teacherIds,
// classGroupIds, courseIds, roomIds }, params, text? }. The web (schoolmule
// src/lib/plannerRules.ts) sends params the way the solver reads them: a
// window's day is an ISO weekday (`day`, 1 to 7) and an order rule's
// `beforeActivityIds` holds course ids.
//
//   readRule(body)               -> { rule, problem }   the body, tidied (problem: a refusal before any check)
//   ruleProblem(rule, known)     -> message | null      validateSetup's checks, for this one rule
//   pruneRule(rule, removed)     -> null | { remove } | { target, params }   after a delete
//   compileRules(rows, ctx)      -> the solver's rules, for generate
//   namesSetup(rows)             -> the setup-shaped names ruleSentence reads
//   ruleText(rule, names)        -> the rule's own words, or its sentence
//   mapRule(row)                 -> what the API answers

const { validateRule } = require('../timetable/setupSchema');
const { ruleCardText } = require('../timetable/ruleSentence');
const { avoidAfterScopes } = require('../timetable/compile');
const { setupBreakIds } = require('./breaks');
const logger = require('../../logger');

/** What the planner offers. "Right after a break" is said with a time window instead. */
const PLANNER_RULE_KINDS = ['window', 'availability', 'spread', 'consecutive', 'load', 'same_time', 'order'];
/**
 * What planner_rules may hold: the planner's own kinds, and avoid_after, which
 * only a setup brings (POST /apply-setup). The rules API keeps refusing it.
 */
const STORED_RULE_KINDS = [...PLANNER_RULE_KINDS, 'avoid_after'];
const TARGET_FIELDS = ['teacherIds', 'classGroupIds', 'courseIds', 'roomIds'];
const SETUP_TARGET = { courseIds: 'activityIds', teacherIds: 'peopleIds', classGroupIds: 'groupIds', roomIds: 'placeIds' };
/** Kinds about lessons: an empty list on them means every lesson, so a list may never be emptied by a delete. */
const LESSON_KINDS = new Set(['window', 'spread', 'same_time', 'order', 'avoid_after']);
const SOLVER_PARAMS = {
  window: ['mode', 'windows'],
  availability: ['mode', 'windows'],
  spread: ['maxPerDay', 'maxDaysWithRepeats', 'notConsecutiveDays'],
  consecutive: ['maxInRow', 'breakMinutes'],
  load: ['maxPerDay', 'maxPerWeek', 'maxDaysPerWeek'],
  same_time: [],
  order: ['beforeActivityIds'],
};
const ISO_DAY_IDS = ['1', '2', '3', '4', '5', '6', '7'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const DEFAULT_WEIGHT = 10;
// The most a Prefer weighs (the web sets none; the column is a SMALLINT).
const MAX_WEIGHT = 100;
const MAX_TEXT = 1000;
const MAX_IDS = 500;

const SPARES_ON_TEACHER = 'Set spares a day on the teacher, in the Teachers tab.';
const NO_AVOID_AFTER = 'In the planner, say this with "When lessons can happen": pick the time right after the break.';
const UNREADABLE = "That rule can't be read.";

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isUnset = (v) => v === undefined || v === null;
const isIsoDay = (v) => Number.isInteger(v) && v >= 1 && v <= 7;
const unique = (list) => [...new Set(list)];
const nameOf = (text) => (typeof text === 'string' && text.trim() ? `The rule "${text.trim()}"` : 'A rule');

/** A window as the planner stores it: { day?, startMin, endMin }. Anything odd is kept for the checks to refuse. */
function readWindow(win) {
  if (!isObj(win) || ('day' in win && 'dayId' in win)) return win;
  const out = { ...win };
  if ('dayId' in out) {
    const id = out.dayId;
    delete out.dayId;
    if (ISO_DAY_IDS.includes(id)) out.day = Number(id);
    else if (!isUnset(id)) out.dayId = id;
  }
  if ('day' in out && isUnset(out.day)) delete out.day;
  return out;
}

/** The body the web sends, tidied: a weight only on a Prefer, no empty lists, words trimmed. */
function readRule(body) {
  if (!isObj(body)) return { rule: null, problem: UNREADABLE };
  const params = isUnset(body.params) ? {} : body.params;
  if (body.kind === 'avoid_after') return { rule: null, problem: NO_AVOID_AFTER };
  if (body.kind === 'load' && isObj(params) && !isUnset(params.maxSparesPerDay)) return { rule: null, problem: SPARES_ON_TEACHER };
  if (!isUnset(body.text) && typeof body.text !== 'string') return { rule: null, problem: `${nameOf()} needs its sentence in words.` };
  if (typeof body.text === 'string' && body.text.trim().length > MAX_TEXT) {
    return { rule: null, problem: `${nameOf()} can say at most ${MAX_TEXT} characters.` };
  }

  let target = isUnset(body.target) ? {} : body.target;
  if (isObj(target)) {
    const tidy = {};
    for (const [key, list] of Object.entries(target)) {
      if (Array.isArray(list)) {
        if (list.length > MAX_IDS) return { rule: null, problem: `${nameOf(body.text)} names too many at once.` };
        if (list.length) tidy[key] = unique(list);
      } else if (!isUnset(list)) tidy[key] = list;
    }
    target = tidy;
  }

  let tidyParams = params;
  if (isObj(params)) {
    tidyParams = { ...params };
    if (Array.isArray(params.windows)) {
      if (params.windows.length > MAX_IDS) return { rule: null, problem: `${nameOf(body.text)} has too many times.` };
      tidyParams.windows = params.windows.map(readWindow);
    }
    if (Array.isArray(params.beforeActivityIds)) tidyParams.beforeActivityIds = unique(params.beforeActivityIds);
  }

  const text = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : null;
  const weight = body.strength === 'prefer' && !isUnset(body.weight) ? body.weight : null;
  if (typeof weight === 'number' && weight > MAX_WEIGHT) {
    return { rule: null, problem: `${nameOf(body.text)} can have a weight of at most ${MAX_WEIGHT}.` };
  }
  return {
    rule: { kind: body.kind, strength: body.strength, weight, target, params: tidyParams, text },
    problem: null,
  };
}

/** The same rule in the setup's words (TimetableSetup), for validateRule and ruleSentence. */
function toSetupRule(rule) {
  let target = rule.target;
  if (isObj(rule.target)) {
    target = {};
    for (const [key, list] of Object.entries(rule.target)) {
      // A key the planner doesn't know must stay unknown in the setup too, even one the setup uses.
      target[SETUP_TARGET[key] || `planner:${key}`] = list;
    }
  }
  let params = rule.params;
  if (isObj(params) && Array.isArray(params.windows)) {
    params = {
      ...params,
      windows: params.windows.map((win) => {
        if (!isObj(win) || !('day' in win) || 'dayId' in win) return win;
        const { day, ...rest } = win;
        if (isUnset(day)) return rest;
        return { dayId: isIsoDay(day) ? String(day) : `not-a-day:${String(day)}`, ...rest };
      }),
    };
  }
  const out = { id: 'rule', kind: rule.kind, strength: rule.strength, target, params, source: { quote: '' } };
  if (!isUnset(rule.weight)) out.weight = rule.weight;
  if (!isUnset(rule.text)) out.text = rule.text;
  return out;
}

/**
 * validateSetup's checks for one planner rule, worded for a school. `known`
 * holds the ids of this school year: { teacherIds, classGroupIds, courseIds, roomIds }, each a Set.
 */
function ruleProblem(rule, known) {
  if (!rule) return UNREADABLE;
  const errors = validateRule(toSetupRule(rule), {
    template: 'school',
    ids: {
      activities: known.courseIds,
      people: known.teacherIds,
      groups: known.classGroupIds,
      places: known.roomIds,
    },
    dayIds: new Set(ISO_DAY_IDS),
    breakIds: new Set(),
  });
  return errors.length ? errors[0].message : null;
}

/**
 * What a delete does to a rule. `removed` lists the ids going: { teacherIds?,
 * classGroupIds?, courseIds?, roomIds? }. A rule that never named them stays
 * (null). Otherwise the ids come off, unless that would leave the rule about
 * no one, or widen a lesson rule (an emptied list there means every lesson):
 * then the rule goes ({ remove: true }).
 */
function pruneRule(rule, removed) {
  const target = {};
  let changed = false;
  const source = isObj(rule.target) ? rule.target : {};
  for (const key of TARGET_FIELDS) {
    const list = source[key];
    if (!Array.isArray(list) || list.length === 0) continue;
    const gone = new Set(removed[key] || []);
    const kept = list.filter((id) => !gone.has(id));
    if (kept.length !== list.length) {
      changed = true;
      if (kept.length === 0 && LESSON_KINDS.has(rule.kind)) return { remove: true };
    }
    if (kept.length) target[key] = kept;
  }
  let params = isObj(rule.params) ? rule.params : {};
  if (rule.kind === 'order' && Array.isArray(params.beforeActivityIds)) {
    const gone = new Set(removed.courseIds || []);
    const kept = params.beforeActivityIds.filter((id) => !gone.has(id));
    if (kept.length !== params.beforeActivityIds.length) {
      if (kept.length === 0) return { remove: true };
      changed = true;
      params = { ...params, beforeActivityIds: kept };
    }
  }
  if (!changed) return null;
  if (Object.keys(target).length === 0) return { remove: true };
  return { target, params };
}

/** Each kind's params, as the solver takes them: a window as { day?, startMin, endMin }. */
function solverParams(kind, params) {
  const p = isObj(params) ? params : {};
  const out = {};
  for (const key of SOLVER_PARAMS[kind]) {
    if (isUnset(p[key])) continue;
    if (key === 'windows') {
      out.windows = (Array.isArray(p.windows) ? p.windows : []).map((win) => {
        const w = { startMin: win.startMin, endMin: win.endMin };
        if (isIsoDay(win.day)) w.day = win.day;
        return w;
      });
    } else out[key] = p[key];
  }
  return out;
}

/**
 * The solver's rules (shared context, Task 2) from the stored rows. `ctx` =
 * { known: { teacherIds, classGroupIds, courseIds, roomIds } as Sets, names:
 * namesSetup(...), teacherIds, classGroupIds (the lists an empty target
 * fills with), week?: { snap, days: [{ iso, breaks: [{ id, startMin, endMin,
 * groupIds }] }] } (open days, each break with its setup id), spares?: Map }.
 * An id no longer in the planner comes off the way a delete takes it off; a
 * rule that could only widen without it is left out. As compile.js does for
 * a setup: avoid_after becomes never-windows right after the break (and its
 * chain), and a load's maxSparesPerDay goes onto each teacher it names
 * (ctx.spares: teacherId -> the lowest), the rest of that rule a Must.
 */
function compileRules(rows, ctx) {
  const out = [];
  const spares = ctx.spares instanceof Map ? ctx.spares : new Map();
  // A rule left out is never silent: a Must that vanished would let a
  // timetable break it.
  const skip = (row, reason) => {
    logger.warn({ ruleId: row.rule_id, kind: row.kind, strength: row.strength, reason }, 'A planner rule was left out of generate');
  };
  for (const row of rows || []) {
    if (!STORED_RULE_KINDS.includes(row.kind)) {
      skip(row, 'kind the planner cannot send the scheduler');
      continue;
    }
    if (row.strength !== 'must' && row.strength !== 'prefer') {
      skip(row, 'strength is neither must nor prefer');
      continue;
    }
    let rule = { kind: row.kind, strength: row.strength, weight: row.weight, target: isObj(row.target) ? row.target : {}, params: isObj(row.params) ? row.params : {}, text: row.text };

    const removed = {};
    for (const key of TARGET_FIELDS) {
      const list = Array.isArray(rule.target[key]) ? rule.target[key] : [];
      removed[key] = list.filter((id) => !ctx.known[key].has(id));
    }
    if (Array.isArray(rule.params.beforeActivityIds)) {
      removed.courseIds = [...removed.courseIds, ...rule.params.beforeActivityIds.filter((id) => !ctx.known.courseIds.has(id))];
    }
    const pruned = pruneRule(rule, removed);
    if (pruned && pruned.remove) {
      skip(row, 'names a teacher, class, course or room no longer in the planner, and would cover more without it');
      continue;
    }
    if (pruned) rule = { ...rule, target: pruned.target, params: pruned.params, text: null };

    const text = ruleText(rule, ctx.names);
    const target = {};
    for (const key of TARGET_FIELDS) {
      if (Array.isArray(rule.target[key]) && rule.target[key].length) target[key] = [...rule.target[key]];
    }
    if (Object.keys(target).length === 0) {
      // An empty target is every lesson (lesson rules) or everyone (the others).
      if (!LESSON_KINDS.has(rule.kind) && ctx.teacherIds.length) target.teacherIds = [...ctx.teacherIds];
      if (ctx.classGroupIds.length) target.classGroupIds = [...ctx.classGroupIds];
      if (Object.keys(target).length === 0) {
        skip(row, 'no teachers or classes to apply it to');
        continue;
      }
    }
    let strength = rule.strength;
    let parts;
    if (rule.kind === 'avoid_after') {
      const week = ctx.week || { snap: 5, days: [] };
      parts = avoidAfterScopes({ breakId: rule.params.breakId, classGroupIds: target.classGroupIds || null, days: week.days, snap: week.snap })
        .map(({ classGroupIds, windows }) => ({
          kind: 'window',
          target: classGroupIds ? { ...target, classGroupIds } : target,
          params: { mode: 'never', windows },
        }));
      if (parts.length === 0) {
        skip(row, 'the break it names is not in the week');
        continue;
      }
    } else {
      const params = solverParams(rule.kind, rule.params);
      if (rule.kind === 'load' && Number.isInteger(rule.params.maxSparesPerDay)) {
        // Spares are always kept, so all of the rule is (compile.js does the same).
        strength = 'must';
        for (const id of target.teacherIds || []) {
          spares.set(id, spares.has(id) ? Math.min(spares.get(id), rule.params.maxSparesPerDay) : rule.params.maxSparesPerDay);
        }
        if (Object.keys(params).length === 0) continue;
      } else if (rule.kind === 'load' && Object.keys(params).length === 0) {
        skip(row, 'a load rule with no limit the scheduler takes');
        continue;
      }
      parts = [{ kind: rule.kind, target, params }];
    }

    parts.forEach((part, i) => {
      // The first keeps the rule's id; more get "<id>-2", "<id>-3".
      const compiled = { ruleId: i === 0 ? row.rule_id : `${row.rule_id}-${i + 1}`, kind: part.kind, strength };
      if (strength === 'prefer') compiled.weight = Number.isInteger(rule.weight) && rule.weight >= 1 ? rule.weight : DEFAULT_WEIGHT;
      compiled.target = part.target;
      compiled.params = part.params;
      compiled.text = text;
      out.push(compiled);
    });
  }
  return out;
}

/** Every class a course is for, its own class first. A course from before combined lessons is for its own class. */
function courseGroupIds(course) {
  const owner = course.class_group_id;
  const extra = Array.isArray(course.class_group_ids) ? course.class_group_ids : [];
  return unique([owner, ...extra].filter(Boolean));
}

/** The planner's names in the setup's shape, for ruleSentence. Every weekday is there, so a rule always names its day. */
function namesSetup({ teachers = [], rooms = [], groups = [], courses = [], days = [], blocks = [] }) {
  const ranges = new Map(days.map((d) => [Number(d.day_of_week), Array.isArray(d.fillable_ranges) ? d.fillable_ranges : []]));
  const breakIds = setupBreakIds(blocks);
  return {
    template: 'school',
    days: WEEKDAYS.map((label, i) => {
      const iso = i + 1;
      return {
        id: String(iso),
        label,
        iso,
        ranges: ranges.get(iso) || [],
        breaks: blocks
          .filter((b) => Number(b.day_of_week) === iso)
          .map((b) => ({ id: breakIds.get(b.fixed_block_id), label: b.label, startMin: b.start_min, endMin: b.end_min })),
      };
    }),
    groups: groups.map((g) => ({ id: g.class_group_id, name: g.name })),
    people: teachers.map((t) => ({ id: t.planner_teacher_id, name: t.display_name })),
    places: rooms.map((r) => ({ id: r.room_id, name: r.name })),
    activities: courses.map((c) => {
      const candidates = Array.isArray(c.candidate_teacher_ids) ? c.candidate_teacher_ids : [];
      const activity = {
        id: c.course_id,
        name: c.name,
        groupIds: courseGroupIds(c),
        peopleIds: c.assigned_teacher_id ? [c.assigned_teacher_id] : [...candidates],
      };
      if (c.required_room_id) activity.placeId = c.required_room_id;
      return activity;
    }),
  };
}

/** A rule's own words, or the sentence the web would give it. */
function ruleText(rule, names) {
  return ruleCardText(toSetupRule(rule), names);
}

function mapRule(row) {
  return {
    ruleId: row.rule_id,
    kind: row.kind,
    strength: row.strength,
    weight: row.weight == null ? null : row.weight,
    target: isObj(row.target) ? row.target : {},
    params: isObj(row.params) ? row.params : {},
    source: row.source == null ? null : row.source,
    text: row.text == null ? null : row.text,
  };
}

module.exports = {
  readRule,
  ruleProblem,
  pruneRule,
  compileRules,
  namesSetup,
  ruleText,
  mapRule,
  courseGroupIds,
  toSetupRule,
  PLANNER_RULE_KINDS,
  STORED_RULE_KINDS,
  TARGET_FIELDS,
  DEFAULT_WEIGHT,
  MAX_WEIGHT,
  SPARES_ON_TEACHER,
};
