// The Schedule Planner as a timetable setup (TimetableSetup), and back: what
// "Describe your school in words" reads and saves, what a failed generate's
// fixes are worked out against, and how a free generator workspace comes
// into a school's planner.
//
//   plannerToSetup(school, yearId, { client? })          -> setup
//   applySetupToPlanner(school, yearId, setup, { client? }) -> { created, updated, removed, keptByAccount }
//       one transaction (the caller's, when it passes a client). Call
//       validateSetup first; a setup the planner can't hold is a BridgeError.
//   importWorkspace(workspaceId, school, yearId, { actorUserId })
//       -> { ok: true, scheduleIds, droppedLessons, keptByAccount } | { ok: false, message }
//   plannerFixes(rows, input, core, { solve?, deadline? }) -> { fixes, base } | null
//   rowsToSetup(rows), planApply(rows, setup)            the pure halves
//
// The setup's ids are the planner's own: teacher, room, class, course and
// rule ids, so a patch made against one read applies to the next.
//
// Saving replaces the year's setup and keeps ids where things match: by id,
// then by name (nameKey: case, spacing, accents and punctuation aside); a
// course by its name within its own class. A teacher still unmatched keeps a
// linked teacher's row (and so their staff account) only when the name is
// surely theirs: every word of it is a word of the account's or the old
// planner name, and no other name or teacher fits (accountMatching
// surelySame). Those are listed in the result's keptByAccount. Anything the
// setup leaves out is removed; the database's cascades take period rules
// with their teacher or class. Published schedules are never written to,
// but a removed teacher or class empties the published rows' links to it
// (ON DELETE SET NULL); their names, times and teacher account stay.
//
// What maps to what (setup -> planner):
//   defaultMinutes        planner_settings.default_duration_minutes
//   days                  planner_day_templates (iso, ranges, label when not the weekday)
//   breaks                planner_fixed_blocks, one per day; the setup id in break_key
//   groups                planner_class_groups (sort_order = place in the list)
//   people                planner_teachers: name, role, max_lessons_per_day/week, max_days_per_week
//   places                planner_rooms
//   activities            planner_courses: groupIds[0] the owner, all of them in
//                         class_group_ids, as the planner's form saves them (an
//                         older row's NULL stays while the classes are the same);
//                         one person is the assigned teacher, several a candidate
//                         pool; maxPerDay unset is max_per_day = perWeek
//   rules                 planner_rules, as they are, with planner ids and ISO days
// And four kinds of rule are the planner's own fields, read as Must rules
// with ids of their own and saved back into the fields while they still say
// only what the field can (otherwise they are kept as rules, and the field
// goes back to its default):
//   teacher-days:<teacherId>   allowed_days       availability only (or never), whole days
//   teacher-times:<teacherId>  excluded_windows   availability never
//   teacher-spares:<teacherId> max_spares_per_day load { maxSparesPerDay }
//   course-repeats:<courseId>  max_repeat_days    spread { maxDaysWithRepeats }
// Period rules, a teacher's account, hours, part time and adjacent spares, a
// class's grade and a room's note are the planner's alone: a save keeps them.

const crypto = require('crypto');
const db = require('../../config/database');
const logger = require('../../logger');
const bq = require('../../queries/plannerBridge.queries');
const pq = require('../../queries/schedulePlanner.queries');
const audit = require('../audit/auditLog');
const { loadPlannerRows, inputFromRows } = require('../schedulePlanner/solverInput');
const { setupBreakIds } = require('../schedulePlanner/breaks');
const { surelySame } = require('../schedulePlanner/accountMatching');
const plannerRules = require('../schedulePlanner/rules');
const { validateSetup } = require('./setupSchema');
const { nameKey } = require('./names');
const { proposeFixes, verifyFixes } = require('./fixes');
const solverClient = require('./solverClient');
const { isSchoolCode } = require('../schools/schoolCode');
const { FIX_CHECK_BUDGET_MS, SOLVER_GRACE_MS } = require('../../config/timetableLimits');

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const DAY_IDS = WEEKDAYS.map((d) => d.toLowerCase());
/** The source of a rule made in the planner (planner_rules.source is NULL). */
const PLANNER_SOURCE = Object.freeze({ assumed: 'Set in the Schedule Planner.' });
const SYNTHETIC = {
  days: 'teacher-days:',
  times: 'teacher-times:',
  spares: 'teacher-spares:',
  repeats: 'course-repeats:',
};
const TO_PLANNER = { activityIds: 'courseIds', peopleIds: 'teacherIds', groupIds: 'classGroupIds', placeIds: 'roomIds' };
const TO_SETUP = { courseIds: 'activityIds', teacherIds: 'peopleIds', classGroupIds: 'groupIds', roomIds: 'placeIds' };
const LIST_OF = { activityIds: 'activities', peopleIds: 'people', groupIds: 'groups', placeIds: 'places' };
const DEFAULT_ALLOWED = [1, 2, 3, 4, 5];
const DEFAULT_MINUTES = 40;
const MAX_NAME = 255;
const MAX_SPLIT_NAME = 100;
const MAX_WEIGHT = 100;
const MAX_LESSONS = 2000; // planner_courses' caps (timetable_bridge_migration.sql)
const MAX_INT = 2147483647;
const NO_SETUP = 'This workspace has no timetable setup to bring in yet.';

class BridgeError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isUnset = (v) => v === undefined || v === null;
const isInt = (v, min = -Infinity) => Number.isInteger(v) && v >= min;
const isIsoDay = (v) => Number.isInteger(v) && v >= 1 && v <= 7;
const list = (v) => (Array.isArray(v) ? v : []);
const unique = (v) => [...new Set(list(v))];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const newId = () => crypto.randomUUID();

/** JSON with sorted keys, so two values compare by what they hold. */
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
const same = (a, b) => stable(a) === stable(b);

const sortedDays = (days) => unique(days).filter(isIsoDay).sort((a, b) => a - b);
const byWindow = (a, b) => a.day - b.day || a.startMin - b.startMin || a.endMin - b.endMin;
const sortedWindows = (windows) => list(windows).filter(isObj).map((w) => ({ day: w.day, startMin: w.startMin, endMin: w.endMin })).sort(byWindow);

// Rows in the order they were made (a new row, not saved yet, after them in
// its place in the list); rows made in the same millisecond keep the query's order.
function inOrder(rows) {
  const at = (r) => (r.created_at ? new Date(r.created_at).getTime() : Infinity);
  return rows
    .map((r, i) => ({ r, i, t: at(r) }))
    .sort((a, b) => (a.t === b.t ? a.i - b.i : a.t < b.t ? -1 : 1))
    .map(({ r }) => r);
}

function normalizeRows(rows) {
  const r = rows || {};
  return {
    settings: r.settings || null,
    teachers: list(r.teachers),
    rooms: list(r.rooms),
    groups: list(r.groups),
    courses: list(r.courses),
    days: list(r.days),
    blocks: list(r.blocks),
    periodRules: list(r.periodRules),
    rules: list(r.rules),
    accounts: r.accounts instanceof Map ? r.accounts : new Map(),
  };
}

const daySpan = (ranges) => ({
  startMin: Math.min(...ranges.map((x) => x.startMin)),
  endMin: Math.max(...ranges.map((x) => x.endMin)),
});

// ─── The planner as a setup ─────────────────────────────────────────────

function rowsToSetup(rowsIn) {
  const rows = normalizeRows(rowsIn);
  const known = {
    teacherIds: new Set(rows.teachers.map((r) => r.planner_teacher_id)),
    classGroupIds: new Set(rows.groups.map((r) => r.class_group_id)),
    courseIds: new Set(rows.courses.map((r) => r.course_id)),
    roomIds: new Set(rows.rooms.map((r) => r.room_id)),
  };
  const teachers = inOrder(rows.teachers);
  const rooms = inOrder(rows.rooms);
  const courses = inOrder(rows.courses);
  const ruleRows = inOrder(rows.rules);

  // ── Days and their breaks. A break for classes that are all gone is left
  // out, never turned into one for everyone.
  const breakIds = setupBreakIds(rows.blocks);
  const blocks = inOrder(rows.blocks)
    .map((b) => ({ b, groupIds: unique(b.class_group_ids).filter((id) => known.classGroupIds.has(id)), scoped: list(b.class_group_ids).length > 0 }))
    .filter((x) => !x.scoped || x.groupIds.length > 0);
  const templates = new Map(rows.days.map((d) => [Number(d.day_of_week), d]));
  const ruleDays = ruleRows.flatMap((r) => list(isObj(r.params) ? r.params.windows : []).map((w) => w && w.day)).filter(isIsoDay);
  const isos = sortedDays([...templates.keys(), ...blocks.map((x) => Number(x.b.day_of_week)), ...ruleDays]);
  const days = isos.map((iso) => {
    const t = templates.get(iso);
    return {
      id: DAY_IDS[iso - 1],
      label: t && typeof t.label === 'string' && t.label.trim() ? t.label : WEEKDAYS[iso - 1],
      iso,
      ranges: list(t && t.fillable_ranges).map((x) => ({ startMin: x.startMin, endMin: x.endMin })),
      breaks: blocks
        .filter((x) => Number(x.b.day_of_week) === iso)
        .map(({ b, groupIds }) => ({
          id: breakIds.get(b.fixed_block_id),
          label: b.label,
          startMin: b.start_min,
          endMin: b.end_min,
          ...(groupIds.length ? { groupIds } : {}),
        })),
    };
  });
  const openDays = days.filter((d) => d.ranges.length > 0);

  const people = teachers.map((t) => {
    const p = { id: t.planner_teacher_id, name: t.display_name };
    if (typeof t.role === 'string') p.role = t.role;
    if (isInt(t.max_lessons_per_day, 1)) p.maxPerDay = t.max_lessons_per_day;
    if (isInt(t.max_lessons_per_week, 1)) p.maxPerWeek = t.max_lessons_per_week;
    if (isInt(t.max_days_per_week, 1)) p.maxDaysPerWeek = t.max_days_per_week;
    return p;
  });

  // A split set is one set whatever its spelling: the first one seen names it.
  const splitKey = (raw) => (typeof raw === 'string' ? raw.trim().toLowerCase() : '');
  const splitNames = new Map();
  for (const c of courses) {
    const key = splitKey(c.parallel_group);
    if (key && !splitNames.has(key)) splitNames.set(key, c.parallel_group.trim());
  }
  const activities = courses.map((c) => {
    const pool = unique(c.candidate_teacher_ids).filter((id) => known.teacherIds.has(id));
    const a = {
      id: c.course_id,
      name: c.name,
      groupIds: plannerRules.courseGroupIds(c).filter((id) => known.classGroupIds.has(id)),
      peopleIds: c.assigned_teacher_id && known.teacherIds.has(c.assigned_teacher_id) ? [c.assigned_teacher_id] : pool,
      perWeek: c.sessions_per_week,
    };
    if (c.required_room_id && known.roomIds.has(c.required_room_id)) a.placeId = c.required_room_id;
    if (isInt(c.duration_minutes, 1)) a.minutes = c.duration_minutes;
    if (isInt(c.max_per_day, 1) && c.max_per_day !== c.sessions_per_week) a.maxPerDay = c.max_per_day;
    const split = splitKey(c.parallel_group);
    if (split) a.parallelGroup = splitNames.get(split);
    return a;
  });

  const breakSet = new Set(days.flatMap((d) => d.breaks.map((b) => b.id)));
  const rules = [];
  for (const row of ruleRows) {
    const rule = storedRuleToSetup(row, known, breakSet);
    if (rule) rules.push(rule);
  }
  for (const t of teachers) rules.push(...teacherRules(t, openDays));
  for (const c of courses) {
    if (!isInt(c.max_repeat_days, 0)) continue;
    rules.push({
      id: SYNTHETIC.repeats + c.course_id,
      kind: 'spread',
      strength: 'must',
      target: { activityIds: [c.course_id] },
      params: { maxDaysWithRepeats: c.max_repeat_days },
      source: { ...PLANNER_SOURCE },
    });
  }

  return {
    version: 1,
    template: 'school',
    defaultMinutes: rows.settings && isInt(rows.settings.default_duration_minutes, 1) ? rows.settings.default_duration_minutes : DEFAULT_MINUTES,
    days,
    groups: rows.groups.map((g) => ({ id: g.class_group_id, name: g.name })),
    people,
    places: rooms.map((r) => ({ id: r.room_id, name: r.name })),
    activities,
    rules,
  };
}

// A planner rule in the setup's words. Ids no longer in the planner come off
// the way a delete takes them off; a rule that would only widen, or that names
// a break no longer in the week, is left out.
function storedRuleToSetup(row, known, breakSet) {
  if (!plannerRules.STORED_RULE_KINDS.includes(row.kind)) return null;
  if (row.strength !== 'must' && row.strength !== 'prefer') return null;
  let target = isObj(row.target) ? row.target : {};
  let params = isObj(row.params) ? row.params : {};
  let text = row.text;
  const removed = {};
  for (const key of plannerRules.TARGET_FIELDS) removed[key] = list(target[key]).filter((id) => !known[key].has(id));
  if (Array.isArray(params.beforeActivityIds)) {
    removed.courseIds = [...removed.courseIds, ...params.beforeActivityIds.filter((id) => !known.courseIds.has(id))];
  }
  const pruned = plannerRules.pruneRule({ kind: row.kind, target, params }, removed);
  if (pruned && pruned.remove) return null;
  if (pruned) {
    target = pruned.target;
    params = pruned.params;
    text = null;
  }
  if (row.kind === 'avoid_after' && !breakSet.has(params.breakId)) return null;

  const outTarget = {};
  for (const [key, ids] of Object.entries(target)) {
    if (TO_SETUP[key]) outTarget[TO_SETUP[key]] = Array.isArray(ids) ? [...ids] : ids;
  }
  const outParams = { ...params };
  if (Array.isArray(params.windows)) {
    outParams.windows = params.windows.map((w) => {
      const out = {};
      if (isObj(w) && isIsoDay(w.day)) out.dayId = DAY_IDS[w.day - 1];
      out.startMin = isObj(w) ? w.startMin : undefined;
      out.endMin = isObj(w) ? w.endMin : undefined;
      return out;
    });
  }
  const rule = { id: row.rule_id, kind: row.kind, strength: row.strength };
  if (!isUnset(row.weight)) rule.weight = row.weight;
  rule.target = outTarget;
  rule.params = outParams;
  rule.source = isObj(row.source) ? row.source : { ...PLANNER_SOURCE };
  if (typeof text === 'string') rule.text = text;
  return rule;
}

// A teacher's days, hours and spares as Must rules (see the top of the file).
function teacherRules(t, openDays) {
  const out = [];
  const tid = t.planner_teacher_id;
  const target = () => ({ peopleIds: [tid] });
  const source = () => ({ ...PLANNER_SOURCE });
  if (openDays.length) {
    const allowed = new Set(list(t.allowed_days));
    const on = openDays.filter((d) => allowed.has(d.iso));
    if (on.length < openDays.length) {
      const whole = (d) => ({ dayId: d.id, ...daySpan(d.ranges) });
      out.push({
        id: SYNTHETIC.days + tid,
        kind: 'availability',
        strength: 'must',
        target: target(),
        params: on.length ? { mode: 'only', windows: on.map(whole) } : { mode: 'never', windows: openDays.map(whole) },
        source: source(),
      });
    }
    const dayOf = new Map(openDays.map((d) => [d.iso, d]));
    const windows = sortedWindows(t.excluded_windows).filter((w) => dayOf.has(w.day) && isInt(w.startMin, 0) && isInt(w.endMin, 1) && w.endMin > w.startMin && w.endMin <= 1440);
    if (windows.length) {
      out.push({
        id: SYNTHETIC.times + tid,
        kind: 'availability',
        strength: 'must',
        target: target(),
        params: { mode: 'never', windows: windows.map((w) => ({ dayId: dayOf.get(w.day).id, startMin: w.startMin, endMin: w.endMin })) },
        source: source(),
      });
    }
  }
  if (isInt(t.max_spares_per_day, 0)) {
    out.push({
      id: SYNTHETIC.spares + tid,
      kind: 'load',
      strength: 'must',
      target: target(),
      params: { maxSparesPerDay: t.max_spares_per_day },
      source: source(),
    });
  }
  return out;
}

// ─── A setup into the planner (what a save does, worked out) ────────────

const nameOfRule = (text) => (typeof text === 'string' && text.trim() ? `The rule "${text.trim()}"` : 'A rule');

// What the planner can't hold, in plain words. validateSetup has run.
function precheck(setup) {
  if (!isObj(setup)) throw new BridgeError("That setup can't be read.");
  if (setup.template !== 'school') throw new BridgeError('Only a school timetable can go into the Schedule Planner.');
  if (!isUnset(setup.pairings)) throw new BridgeError("The Schedule Planner can't hold a round robin.");
  for (const [key, word] of [['groups', 'classes'], ['people', 'teachers'], ['places', 'rooms']]) {
    const seen = new Set();
    for (const item of list(setup[key])) {
      const k = nameKey(item.name);
      if (seen.has(k)) throw new BridgeError(`Two ${word} are called "${item.name}". Give each its own name.`);
      seen.add(k);
    }
  }
  const named = [
    ...list(setup.groups), ...list(setup.people), ...list(setup.places), ...list(setup.activities),
    ...list(setup.days).flatMap((d) => list(d.breaks)),
  ];
  for (const item of named) {
    const name = typeof item.name === 'string' ? item.name : item.label;
    if (typeof name === 'string' && name.length > MAX_NAME) throw new BridgeError(`A name can be at most ${MAX_NAME} characters.`);
  }
  for (const a of list(setup.activities)) {
    if (typeof a.parallelGroup === 'string' && a.parallelGroup.length > MAX_SPLIT_NAME) {
      throw new BridgeError(`The name for lessons at the same time can be at most ${MAX_SPLIT_NAME} characters.`);
    }
  }
  for (const r of list(setup.rules)) {
    if (typeof r.weight === 'number' && r.weight > MAX_WEIGHT) {
      throw new BridgeError(`${nameOfRule(r.text)} can have a weight of at most ${MAX_WEIGHT}.`);
    }
  }
}

// A target that is exactly [id] in `key`, with any other list empty.
function onlyTarget(target, key, id) {
  if (!isObj(target) || !Array.isArray(target[key])) return false;
  return Object.entries(target).every(([k, v]) => (k === key ? v.length === 1 && v[0] === id : Array.isArray(v) && v.length === 0));
}
const hasOnlyKeys = (obj, keys) => Object.keys(obj).length === keys.length && keys.every((k) => k in obj);

// One of the four planner-field rules, still saying only what its field can,
// as { kind, id, value }; null for any other rule.
function foldOf(rule, ctx) {
  if (!isObj(rule) || typeof rule.id !== 'string' || !isUnset(rule.text) || rule.strength !== 'must') return null;
  const which = Object.keys(SYNTHETIC).find((k) => rule.id.startsWith(SYNTHETIC[k]));
  if (!which) return null;
  const id = rule.id.slice(SYNTHETIC[which].length);
  const params = isObj(rule.params) ? rule.params : {};
  if (which === 'repeats') {
    if (rule.kind !== 'spread' || !ctx.activityIds.has(id) || !onlyTarget(rule.target, 'activityIds', id)) return null;
    if (!hasOnlyKeys(params, ['maxDaysWithRepeats']) || !isInt(params.maxDaysWithRepeats, 0)) return null;
    return { kind: which, id, value: params.maxDaysWithRepeats };
  }
  if (!ctx.personIds.has(id) || !onlyTarget(rule.target, 'peopleIds', id)) return null;
  if (which === 'spares') {
    if (rule.kind !== 'load' || !hasOnlyKeys(params, ['maxSparesPerDay']) || !isInt(params.maxSparesPerDay, 0)) return null;
    return { kind: which, id, value: params.maxSparesPerDay };
  }
  if (rule.kind !== 'availability' || !hasOnlyKeys(params, ['mode', 'windows']) || !Array.isArray(params.windows) || !params.windows.length) return null;
  if (which === 'days') {
    if (params.mode !== 'only' && params.mode !== 'never') return null;
    const isos = new Set();
    for (const w of params.windows) {
      const d = isObj(w) ? ctx.dayById.get(w.dayId) : null;
      if (!d || !ctx.openIsos.has(d.iso)) return null;
      const span = daySpan(d.ranges);
      if (w.startMin > span.startMin || w.endMin < span.endMin) return null;
      isos.add(d.iso);
    }
    const allowed = params.mode === 'only' ? [...isos] : [...ctx.openIsos].filter((iso) => !isos.has(iso));
    return { kind: which, id, value: allowed };
  }
  if (params.mode !== 'never') return null;
  const windows = [];
  for (const w of params.windows) {
    if (!isObj(w)) return null;
    if (isUnset(w.dayId)) {
      for (const iso of ctx.openIsos) windows.push({ day: iso, startMin: w.startMin, endMin: w.endMin });
      continue;
    }
    const d = ctx.dayById.get(w.dayId);
    if (!d) return null;
    windows.push({ day: d.iso, startMin: w.startMin, endMin: w.endMin });
  }
  return { kind: which, id, value: windows };
}

// Setup items onto rows: by id, then by key, then (teachers) by account.
// extra(unmatched: [{ item, i }], freeRows) -> Map(i -> row).
function matchItems(items, rows, { idOf, keyOfRow, keyOfItem, extra }) {
  const used = new Set();
  const out = items.map(() => null);
  const byId = new Map(rows.map((r) => [idOf(r), r]));
  items.forEach((item, i) => {
    const r = byId.get(item.id);
    if (r && !used.has(r)) {
      out[i] = r;
      used.add(r);
    }
  });
  const byKey = new Map();
  for (const r of rows) {
    if (used.has(r)) continue;
    const k = keyOfRow(r);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(r);
  }
  items.forEach((item, i) => {
    if (out[i]) return;
    const candidates = byKey.get(keyOfItem(item)) || [];
    const r = candidates.find((c) => !used.has(c));
    if (r) {
      out[i] = r;
      used.add(r);
    }
  });
  if (extra) {
    const unmatched = items.map((item, i) => ({ item, i })).filter(({ i }) => !out[i]);
    for (const [i, r] of extra(unmatched, rows.filter((x) => !used.has(x)))) {
      if (used.has(r)) continue;
      out[i] = r;
      used.add(r);
    }
  }
  return { matched: out, removed: rows.filter((r) => !used.has(r)) };
}

const emptyChange = () => ({ insert: [], update: [], remove: [] });

function planApply(rowsIn, setup) {
  const rows = normalizeRows(rowsIn);
  precheck(setup);
  const counts = { created: 0, updated: 0, removed: 0 };
  const ids = { groups: new Map(), people: new Map(), places: new Map(), activities: new Map(), rules: new Map() };
  const changes = {
    groups: emptyChange(), teachers: emptyChange(), rooms: emptyChange(), courses: emptyChange(),
    days: emptyChange(), blocks: emptyChange(), rules: emptyChange(), settings: null,
    renames: { groups: [], teachers: [], rooms: [] },
  };
  const next = {
    settings: rows.settings, teachers: [], rooms: [], groups: [], courses: [], days: [], blocks: [], periodRules: [], rules: [],
    accounts: rows.accounts,
  };
  // A row is counted as updated only when something a setup says changed;
  // `quiet` fields (a class's place in the list, a break's id) are saved
  // without counting.
  const track = (table, old, row, fields, quiet = []) => {
    if (!old) {
      changes[table].insert.push(row);
      counts.created += 1;
      return;
    }
    const differs = (f) => !same(old[f], row[f]);
    if (fields.some(differs)) {
      changes[table].update.push(row);
      counts.updated += 1;
    } else if (quiet.some(differs)) {
      changes[table].update.push(row);
    }
  };
  const drop = (table, idKey, gone) => {
    for (const r of gone) {
      changes[table].remove.push(r[idKey]);
      counts.removed += 1;
    }
  };
  const mapId = (kind, id) => {
    const out = ids[kind].get(id);
    if (!out) throw new BridgeError('Something in this setup names a part that isn\'t in it.');
    return out;
  };

  const days = list(setup.days);
  const dayById = new Map(days.map((d) => [d.id, d]));
  const openDays = days.filter((d) => list(d.ranges).length > 0);
  const openIsos = new Set(openDays.map((d) => d.iso));

  // ── The rules that are the planner's own fields.
  const ctx = {
    dayById,
    openIsos,
    personIds: new Set(list(setup.people).map((p) => p.id)),
    activityIds: new Set(list(setup.activities).map((a) => a.id)),
  };
  const folds = { days: new Map(), times: new Map(), spares: new Map(), repeats: new Map() };
  const storedRules = [];
  for (const rule of list(setup.rules)) {
    const f = foldOf(rule, ctx);
    if (f) folds[f.kind].set(f.id, f.value);
    else storedRules.push(rule);
  }

  // ── Classes.
  const groups = matchItems(list(setup.groups), rows.groups, {
    idOf: (r) => r.class_group_id, keyOfRow: (r) => nameKey(r.name), keyOfItem: (g) => nameKey(g.name),
  });
  list(setup.groups).forEach((g, i) => {
    const old = groups.matched[i];
    const row = old ? { ...old } : { class_group_id: newId(), grade: null, created_at: null };
    row.name = g.name;
    row.sort_order = i;
    ids.groups.set(g.id, row.class_group_id);
    next.groups.push(row);
    if (old && old.name !== row.name) changes.renames.groups.push(row);
    track('groups', old, row, ['name'], ['sort_order']);
  });
  drop('groups', 'class_group_id', groups.removed);

  // ── Teachers. A name the setup changed still finds a linked teacher when
  // it is surely theirs (see the top of the file); never on a guess.
  const accountOf = (t) => (t.user_id ? rows.accounts.get(t.user_id) : null);
  const byAccount = new Set();
  const teachers = matchItems(list(setup.people), rows.teachers, {
    idOf: (r) => r.planner_teacher_id,
    keyOfRow: (r) => nameKey(r.display_name),
    keyOfItem: (p) => nameKey(p.name),
    extra: (unmatched, free) => {
      const linked = free.filter((t) => t.user_id);
      const found = surelySame(unmatched.map(({ item }) => item.name), linked.map((t) => ({ t, names: [accountOf(t), t.display_name] })));
      const out = new Map();
      for (const [k, c] of found) {
        out.set(unmatched[k].i, c.t);
        byAccount.add(unmatched[k].i);
      }
      return out;
    },
  });
  const keptByAccount = [];
  list(setup.people).forEach((p, i) => {
    const old = teachers.matched[i];
    const row = old
      ? { ...old }
      : {
          planner_teacher_id: newId(), user_id: null, staff_id: null, is_full_time: true, max_weekly_minutes: null,
          daily_spare_minutes: null, notes: null, avoid_adjacent_spares: null, allowed_days: DEFAULT_ALLOWED,
          excluded_windows: [], created_at: null,
        };
    row.display_name = p.name;
    row.role = isUnset(p.role) ? null : p.role;
    row.max_lessons_per_day = isUnset(p.maxPerDay) ? null : Math.min(p.maxPerDay, MAX_INT);
    row.max_lessons_per_week = isUnset(p.maxPerWeek) ? null : Math.min(p.maxPerWeek, MAX_INT);
    row.max_days_per_week = isUnset(p.maxDaysPerWeek) ? null : p.maxDaysPerWeek;
    // What a setup says about school days; what was said about other days stays.
    const before = Array.isArray(row.allowed_days) ? row.allowed_days : DEFAULT_ALLOWED;
    const onOpen = folds.days.has(p.id) ? folds.days.get(p.id) : [...openIsos];
    row.allowed_days = sortedDays([...before.filter((d) => !openIsos.has(d)), ...onOpen]);
    row.excluded_windows = sortedWindows([
      ...list(row.excluded_windows).filter((w) => isObj(w) && !openIsos.has(w.day)),
      ...(folds.times.get(p.id) || []),
    ]);
    row.max_spares_per_day = folds.spares.has(p.id) ? folds.spares.get(p.id) : null;
    if (byAccount.has(i)) keptByAccount.push({ id: row.planner_teacher_id, name: p.name, was: old.display_name });
    ids.people.set(p.id, row.planner_teacher_id);
    next.teachers.push(row);
    if (old && old.display_name !== row.display_name) changes.renames.teachers.push(row);
    if (old) {
      // Compare a teacher's lists as sets, the way they read.
      const was = { ...old, allowed_days: sortedDays(old.allowed_days), excluded_windows: sortedWindows(old.excluded_windows) };
      track('teachers', was, row, ['display_name', 'role', 'max_lessons_per_day', 'max_lessons_per_week', 'max_days_per_week', 'allowed_days', 'excluded_windows', 'max_spares_per_day']);
    } else {
      track('teachers', null, row, []);
    }
  });
  drop('teachers', 'planner_teacher_id', teachers.removed);

  // ── Rooms.
  const rooms = matchItems(list(setup.places), rows.rooms, {
    idOf: (r) => r.room_id, keyOfRow: (r) => nameKey(r.name), keyOfItem: (p) => nameKey(p.name),
  });
  list(setup.places).forEach((p, i) => {
    const old = rooms.matched[i];
    const row = old ? { ...old } : { room_id: newId(), capacity_note: null, created_at: null };
    row.name = p.name;
    ids.places.set(p.id, row.room_id);
    next.rooms.push(row);
    if (old && old.name !== row.name) changes.renames.rooms.push(row);
    track('rooms', old, row, ['name']);
  });
  drop('rooms', 'room_id', rooms.removed);

  // ── Courses, each matched within its own class.
  const ownerOf = (a) => mapId('groups', list(a.groupIds)[0]);
  const courses = matchItems(list(setup.activities), rows.courses, {
    idOf: (r) => r.course_id,
    keyOfRow: (r) => `${r.class_group_id}|${nameKey(r.name)}`,
    keyOfItem: (a) => `${ownerOf(a)}|${nameKey(a.name)}`,
  });
  list(setup.activities).forEach((a, i) => {
    const old = courses.matched[i];
    const row = old ? { ...old } : { course_id: newId(), created_at: null };
    const groupIds = unique(a.groupIds).map((id) => mapId('groups', id));
    const people = unique(a.peopleIds).map((id) => mapId('people', id));
    row.class_group_id = groupIds[0];
    // As the planner's form saves it, [owner, ...others]; an older row's
    // NULL (its owner alone) stays while the classes are the same.
    row.class_group_ids = old && same(plannerRules.courseGroupIds(old), groupIds) ? old.class_group_ids : groupIds;
    row.name = a.name;
    row.sessions_per_week = a.perWeek;
    row.duration_minutes = isUnset(a.minutes) ? null : a.minutes;
    row.max_per_day = Math.min(isUnset(a.maxPerDay) ? a.perWeek : a.maxPerDay, MAX_LESSONS);
    row.assigned_teacher_id = people.length === 1 ? people[0] : null;
    row.candidate_teacher_ids = people.length > 1 ? people : [];
    row.required_room_id = isUnset(a.placeId) ? null : mapId('places', a.placeId);
    row.max_repeat_days = folds.repeats.has(a.id) ? folds.repeats.get(a.id) : null;
    row.parallel_group = isUnset(a.parallelGroup) ? null : a.parallelGroup;
    ids.activities.set(a.id, row.course_id);
    next.courses.push(row);
    track('courses', old, row, [
      'class_group_id', 'class_group_ids', 'name', 'sessions_per_week', 'duration_minutes', 'max_per_day',
      'assigned_teacher_id', 'candidate_teacher_ids', 'required_room_id', 'max_repeat_days', 'parallel_group',
    ]);
  });
  drop('courses', 'course_id', courses.removed);

  // ── Days.
  const templates = new Map(rows.days.map((t) => [Number(t.day_of_week), t]));
  const keptDays = new Set();
  for (const d of days) {
    const old = templates.get(d.iso) || null;
    if (old) keptDays.add(old);
    const row = old ? { ...old } : { day_template_id: newId(), day_of_week: d.iso };
    row.fillable_ranges = list(d.ranges).map((r) => ({ startMin: r.startMin, endMin: r.endMin }));
    row.label = d.label === WEEKDAYS[d.iso - 1] ? null : d.label;
    next.days.push(row);
    track('days', old, row, ['fillable_ranges', 'label']);
  }
  drop('days', 'day_template_id', rows.days.filter((t) => !keptDays.has(t)));

  // ── Breaks: on their own day, by their setup id, then by name.
  const derived = setupBreakIds(rows.blocks);
  const usedBlocks = new Set();
  for (const d of days) {
    const here = inOrder(rows.blocks.filter((b) => Number(b.day_of_week) === d.iso));
    for (const b of list(d.breaks)) {
      const free = here.filter((x) => !usedBlocks.has(x));
      const old =
        free.find((x) => derived.get(x.fixed_block_id) === b.id) ||
        free.find((x) => x.fixed_block_id === b.id) ||
        free.find((x) => nameKey(x.label) === nameKey(b.label)) ||
        null;
      if (old) usedBlocks.add(old);
      const row = old ? { ...old } : { fixed_block_id: newId(), created_at: null };
      row.label = b.label;
      row.day_of_week = d.iso;
      row.start_min = b.startMin;
      row.end_min = b.endMin;
      row.class_group_ids = unique(b.groupIds).map((id) => mapId('groups', id));
      row.break_key = b.id === row.fixed_block_id ? null : b.id;
      next.blocks.push(row);
      track('blocks', old, row, ['label', 'day_of_week', 'start_min', 'end_min', 'class_group_ids'], ['break_key']);
    }
  }
  drop('blocks', 'fixed_block_id', rows.blocks.filter((b) => !usedBlocks.has(b)));

  // ── Rules, as they are, with the planner's ids and ISO days.
  const ruleKey = (kind, text) => (typeof text === 'string' && text.trim() ? `${kind}|${nameKey(text)}` : `${kind}|\u0000`);
  const plannerRulesMatched = matchItems(storedRules, rows.rules, {
    idOf: (r) => r.rule_id,
    keyOfRow: (r) => (typeof r.text === 'string' && r.text.trim() ? ruleKey(r.kind, r.text) : `none:${r.rule_id}`),
    keyOfItem: (r) => (typeof r.text === 'string' && r.text.trim() ? ruleKey(r.kind, r.text) : `none:${r.id}`),
  });
  storedRules.forEach((rule, i) => {
    const old = plannerRulesMatched.matched[i];
    const row = old ? { ...old } : { rule_id: newId(), created_at: null };
    row.kind = rule.kind;
    row.strength = rule.strength;
    row.weight = isUnset(rule.weight) ? null : rule.weight;
    row.target = {};
    for (const [key, value] of Object.entries(isObj(rule.target) ? rule.target : {})) {
      if (!TO_PLANNER[key]) continue;
      row.target[TO_PLANNER[key]] = list(value).map((id) => mapId(LIST_OF[key], id));
    }
    const params = isObj(rule.params) ? { ...rule.params } : {};
    if (Array.isArray(params.windows)) {
      params.windows = params.windows.map((w) => {
        const out = {};
        if (!isUnset(w.dayId)) {
          const d = dayById.get(w.dayId);
          if (!d) throw new BridgeError(`${nameOfRule(rule.text)} names a day that isn't in your week.`);
          out.day = d.iso;
        }
        out.startMin = w.startMin;
        out.endMin = w.endMin;
        return out;
      });
    }
    if (Array.isArray(params.beforeActivityIds)) params.beforeActivityIds = params.beforeActivityIds.map((id) => mapId('activities', id));
    row.params = params;
    row.source = isObj(rule.source) && !same(rule.source, PLANNER_SOURCE) ? rule.source : null;
    row.text = isUnset(rule.text) ? null : rule.text;
    ids.rules.set(rule.id, row.rule_id);
    next.rules.push(row);
    track('rules', old, row, ['kind', 'strength', 'weight', 'target', 'params', 'source', 'text']);
  });
  drop('rules', 'rule_id', plannerRulesMatched.removed);

  // ── Period rules stay with their teacher and class (the planner's cascades).
  const teacherIds = new Set(next.teachers.map((t) => t.planner_teacher_id));
  const groupIds = new Set(next.groups.map((g) => g.class_group_id));
  for (const pr of rows.periodRules) {
    if (teacherIds.has(pr.teacher_id) && (isUnset(pr.class_group_id) || groupIds.has(pr.class_group_id))) next.periodRules.push(pr);
    else counts.removed += 1;
  }

  // ── The default length of a lesson.
  const minutesNow = rows.settings && isInt(rows.settings.default_duration_minutes, 1) ? rows.settings.default_duration_minutes : DEFAULT_MINUTES;
  if (setup.defaultMinutes !== minutesNow) {
    next.settings = { ...(rows.settings || { snap_minutes: 5 }), default_duration_minutes: setup.defaultMinutes };
    changes.settings = next.settings;
    counts.updated += 1;
  }

  return { next, changes, counts, ids, keptByAccount };
}

// ─── Reading and writing the database ───────────────────────────────────

async function loadBridgeRows(conn, school, yearId) {
  const rows = await loadPlannerRows(conn, school, yearId);
  const linked = unique(rows.teachers.map((t) => t.user_id).filter(Boolean));
  rows.accounts = new Map();
  if (linked.length) {
    const { rows: users } = await conn.query(bq.selectAccountNames, [linked]);
    for (const u of users) rows.accounts.set(u.user_id, [u.first_name, u.last_name].filter(Boolean).join(' '));
  }
  return rows;
}

const jsonOrNull = (v) => (v === null || v === undefined ? null : JSON.stringify(v));

async function writePlan(conn, { school, schoolId, yearId }, plan) {
  const { changes } = plan;
  const scope = [school, yearId];
  let n = 0; // each new row's place in the save, for its created_at

  // What goes, first; classes, teachers and rooms only once no kept course
  // points at them (deleting a class deletes its courses).
  const remove = async (table) => {
    if (changes[table].remove.length) await conn.query(bq.deletes[table], [changes[table].remove, ...scope]);
  };
  for (const table of ['rules', 'courses', 'blocks', 'days']) await remove(table);
  // Names are unique in a year: before any is given out, the names of rows
  // that go and of rows being renamed step aside, so a kept row can take
  // either (two rows can swap names, or one take a removed row's name).
  const idOf = { groups: 'class_group_id', teachers: 'planner_teacher_id', rooms: 'room_id' };
  for (const table of ['groups', 'teachers', 'rooms']) {
    if (changes[table].remove.length) await conn.query(bq.asides[table], [changes[table].remove, ...scope]);
    for (const row of changes.renames[table]) await conn.query(bq.renames[table], [row[idOf[table]], `~${row[idOf[table]]}`, ...scope]);
  }

  for (const row of changes.groups.update) {
    await conn.query(bq.updateGroup, [row.class_group_id, row.name, row.sort_order, ...scope]);
  }
  for (const row of changes.groups.insert) {
    await conn.query(bq.insertGroup, [row.class_group_id, school, schoolId, yearId, row.name, row.grade, row.sort_order, n++]);
  }

  for (const row of changes.teachers.update) {
    await conn.query(bq.updateTeacher, [
      row.planner_teacher_id, row.display_name, row.role, row.max_lessons_per_day, row.max_lessons_per_week,
      row.max_days_per_week, JSON.stringify(row.allowed_days), JSON.stringify(row.excluded_windows),
      row.max_spares_per_day, ...scope,
    ]);
  }
  for (const row of changes.teachers.insert) {
    await conn.query(bq.insertTeacher, [
      row.planner_teacher_id, school, schoolId, yearId, row.user_id, row.staff_id, row.display_name, row.is_full_time,
      row.max_weekly_minutes, row.daily_spare_minutes, row.max_days_per_week, JSON.stringify(row.allowed_days),
      JSON.stringify(row.excluded_windows), row.notes, row.max_spares_per_day, row.avoid_adjacent_spares, row.role,
      row.max_lessons_per_day, row.max_lessons_per_week, n++,
    ]);
  }

  for (const row of changes.rooms.update) await conn.query(bq.updateRoom, [row.room_id, row.name, ...scope]);
  for (const row of changes.rooms.insert) {
    await conn.query(bq.insertRoom, [row.room_id, school, schoolId, yearId, row.name, row.capacity_note, n++]);
  }

  const courseFields = (row) => [
    row.class_group_id, row.name, row.sessions_per_week, row.duration_minutes, row.max_per_day,
    row.assigned_teacher_id, JSON.stringify(row.candidate_teacher_ids), row.required_room_id,
    row.max_repeat_days, row.class_group_ids, row.parallel_group,
  ];
  for (const row of changes.courses.update) await conn.query(bq.updateCourse, [row.course_id, ...courseFields(row), ...scope]);
  for (const row of changes.courses.insert) {
    const [owner, name, perWeek, minutes, maxPerDay, assigned, pool, room, repeats, groupIds, split] = courseFields(row);
    await conn.query(bq.insertCourse, [
      row.course_id, school, schoolId, yearId, owner, name, perWeek, minutes, maxPerDay, assigned, pool, room,
      repeats, groupIds, split, n++,
    ]);
  }

  // Classes, teachers and rooms that go come out once no kept course points
  // at them (deleting a class deletes its courses); their names are aside.
  for (const table of ['groups', 'teachers', 'rooms']) await remove(table);

  for (const row of changes.days.update) {
    await conn.query(bq.updateDay, [row.day_template_id, JSON.stringify(row.fillable_ranges), row.label, ...scope]);
  }
  for (const row of changes.days.insert) {
    await conn.query(bq.insertDay, [row.day_template_id, school, schoolId, yearId, row.day_of_week, JSON.stringify(row.fillable_ranges), row.label]);
  }

  for (const row of changes.blocks.update) {
    await conn.query(bq.updateBlock, [
      row.fixed_block_id, JSON.stringify(row.class_group_ids), row.label, row.day_of_week, row.start_min, row.end_min,
      row.break_key, ...scope,
    ]);
  }
  for (const row of changes.blocks.insert) {
    await conn.query(bq.insertBlock, [
      row.fixed_block_id, school, schoolId, yearId, JSON.stringify(row.class_group_ids), row.label, row.day_of_week,
      row.start_min, row.end_min, row.break_key, n++,
    ]);
  }

  const ruleFields = (row) => [row.kind, row.strength, row.weight, JSON.stringify(row.target), JSON.stringify(row.params), jsonOrNull(row.source), row.text];
  for (const row of changes.rules.update) await conn.query(bq.updateRule, [row.rule_id, ...ruleFields(row), ...scope]);
  for (const row of changes.rules.insert) {
    await conn.query(bq.insertRule, [row.rule_id, school, schoolId, yearId, ...ruleFields(row), n++]);
  }

  if (changes.settings) {
    await conn.query(pq.upsertSettings, [school, schoolId, changes.settings.default_duration_minutes, changes.settings.snap_minutes ?? 5, yearId]);
  }
}

async function schoolIdOf(conn, school) {
  const { rows } = await conn.query(bq.selectSchoolId, [school]);
  return rows[0] ? rows[0].school_id : null;
}

// fn(conn) in one transaction: the caller's when it passes a client (it
// begins and ends it), else one of our own.
async function inTransaction(client, fn) {
  if (client) return fn(client);
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    const out = await fn(conn);
    await conn.query('COMMIT');
    return out;
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

const lockKey = (school, yearId) => `planner-setup:${school}:${yearId}`;

async function saveSetup(conn, school, yearId, setup) {
  await conn.query(bq.lockSetup, [lockKey(school, yearId)]);
  const rows = await loadBridgeRows(conn, school, yearId);
  const plan = planApply(rows, setup);
  const schoolId = await schoolIdOf(conn, school);
  await writePlan(conn, { school, schoolId, yearId }, plan);
  return { plan, rows, schoolId };
}

async function plannerToSetup(school, yearId, { client } = {}) {
  if (!yearId) throw new BridgeError('No school year configured for your school');
  return rowsToSetup(await loadPlannerRows(client || db, school, yearId));
}

async function applySetupToPlanner(school, yearId, setup, { client } = {}) {
  if (!yearId) throw new BridgeError('No school year configured for your school');
  return inTransaction(client, async (conn) => {
    const { plan } = await saveSetup(conn, school, yearId, setup);
    return { ...plan.counts, keptByAccount: plan.keptByAccount };
  });
}

// ─── A free workspace into a school's planner ───────────────────────────

const OPTION_TITLE = /^option \d+$/i;
const MAX_SCHEDULE_NAME = 255;

function draftName(timetable) {
  const title = typeof timetable.title === 'string' ? timetable.title.trim() : '';
  const name = title && !OPTION_TITLE.test(title) ? title : `Option ${(Number(timetable.option_index) || 0) + 1}`;
  return `From free generator: ${name}`.slice(0, MAX_SCHEDULE_NAME);
}

// A free timetable's lessons with the planner's ids: { sessions, dropped }.
// A lesson whose course or class didn't come in is left out (and counted); a
// teacher or room that didn't is left empty.
function draftSessions(sessions, ids, setup) {
  const names = new Map(list(setup.activities).map((a) => [a.id, a.name]));
  const all = list(sessions);
  const kept = all.flatMap((s) => {
    if (!isObj(s)) return [];
    const courseId = ids.activities.get(s.courseId);
    const classGroupId = ids.groups.get(s.classGroupId);
    if (!courseId || !classGroupId) return [];
    const out = {
      ...s,
      courseId,
      courseName: typeof s.courseName === 'string' && s.courseName ? s.courseName : names.get(s.courseId),
      classGroupId,
      teacherId: ids.people.get(s.teacherId) || null,
      roomId: isUnset(s.roomId) ? null : ids.places.get(s.roomId) || null,
      pinned: s.pinned === true,
    };
    if (Array.isArray(s.classGroupIds)) out.classGroupIds = s.classGroupIds.map((id) => ids.groups.get(id)).filter(Boolean);
    return [out];
  });
  return { sessions: kept, dropped: all.length - kept.length };
}

// The timetables to bring in: those of the latest build made from the setup
// being brought in, else (the setup changed since) the latest build's.
function timetablesFor(setup, runs, timetables) {
  const built = runs.filter((r) => timetables.some((t) => t.run_id === r.id));
  const run = built.find((r) => isObj(r.setup_snapshot) && same(r.setup_snapshot, setup)) || built[0] || null;
  return run ? timetables.filter((t) => t.run_id === run.id) : [];
}

// "From free generator: Option 1", then "… (2)" when that name is taken.
function freeName(base, taken) {
  let name = base;
  for (let k = 2; taken.has(name); k += 1) {
    const suffix = ` (${k})`;
    name = `${base.slice(0, MAX_SCHEDULE_NAME - suffix.length)}${suffix}`;
  }
  taken.add(name);
  return name;
}

/**
 * Bring a free workspace into a school's planner, all in one transaction:
 * the year's setup as it was goes into planner_setup_backups, the
 * workspace's latest valid setup is saved over it, and the timetables of
 * the build made from that setup (else of the latest build) become draft
 * schedules, named so none repeats. droppedLessons counts the lessons whose
 * course or class isn't in that setup. The workspace is left as it is.
 * An unknown workspace is a BridgeError(404); a school or year that doesn't
 * fit is { ok: false, message }.
 */
async function importWorkspace(workspaceId, school, yearId, { actorUserId = null } = {}) {
  const notFound = new BridgeError('That workspace was not found.', 404);
  if (!isUuid(workspaceId)) throw notFound;
  const { rows: found } = await db.query(bq.selectWorkspace, [workspaceId]);
  if (!found.length) throw notFound;
  if (!isSchoolCode(school) || !isUuid(yearId)) return { ok: false, message: 'Pick a school and a school year.' };
  const { rows: years } = await db.query(bq.selectSchoolYearOf, [yearId, school]);
  if (!years.length) {
    const { rows: schools } = await db.query('SELECT 1 FROM schools WHERE school_code::text = $1', [school]);
    return { ok: false, message: schools.length ? "That school year isn't one of that school's." : "There's no school with that code." };
  }

  const { rows: runs } = await db.query(bq.selectRuns, [workspaceId]);
  const setup = [found[0].setup, ...runs.map((r) => r.setup_snapshot)].find((s) => isObj(s) && validateSetup(s).ok);
  if (!setup) return { ok: false, message: NO_SETUP };
  const { rows: allTimetables } = await db.query(bq.selectWorkspaceTimetables, [workspaceId]);
  const timetables = timetablesFor(setup, runs, allTimetables);

  let result;
  try {
    result = await inTransaction(null, async (conn) => {
      await conn.query(bq.lockSetup, [lockKey(school, yearId)]);
      const before = rowsToSetup(await loadPlannerRows(conn, school, yearId));
      const { rows: backup } = await conn.query(bq.insertBackup, [
        school, yearId, JSON.stringify(before), `Before importing free timetable workspace ${workspaceId}`, actorUserId,
      ]);
      const { plan, schoolId } = await saveSetup(conn, school, yearId, setup);
      const { rows: named } = await conn.query(bq.selectScheduleNames, [school, yearId]);
      const taken = new Set(named.map((r) => r.name));
      const scheduleIds = [];
      let droppedLessons = 0;
      for (const t of timetables) {
        const { sessions, dropped } = draftSessions(t.sessions, plan.ids, setup);
        droppedLessons += dropped;
        if (!sessions.length) continue;
        const { rows: made } = await conn.query(pq.insertSchedule, [school, schoolId, freeName(draftName(t), taken), JSON.stringify(sessions), null, null, yearId]);
        scheduleIds.push(made[0].schedule_id);
      }
      return { scheduleIds, droppedLessons, backupId: backup[0].id, keptByAccount: plan.keptByAccount };
    });
  } catch (err) {
    if (err instanceof BridgeError) return { ok: false, message: err.message };
    throw err;
  }

  await audit.record({
    school,
    schoolYearId: yearId,
    action: 'timetable.workspace_import',
    entityType: 'planner_setup_backup',
    entityId: result.backupId,
    summary: `Brought in a timetable from the free generator (${result.scheduleIds.length} draft${result.scheduleIds.length === 1 ? '' : 's'})`,
    source: 'ui',
    actorUserId,
    changes: [{ key: 'workspace', label: 'Workspace', before: null, after: workspaceId }],
  });
  return { ok: true, scheduleIds: result.scheduleIds, droppedLessons: result.droppedLessons, keptByAccount: result.keptByAccount };
}

// ─── Fixes for a failed generate ────────────────────────────────────────

// proposeFixes' idMap for a planner input: setup ids are planner ids, so the
// core's ids are the setup's; rules map back to theirs (an avoid_after's
// "<id>-2" to its rule), a person's own limits to no rule.
function plannerIdMap(base, input) {
  const baseRules = new Set(base.rules.map((r) => r.id));
  const teachers = {};
  for (const p of base.people) {
    const own = [SYNTHETIC.days + p.id, SYNTHETIC.times + p.id].filter((id) => baseRules.has(id));
    teachers[p.id] = { id: p.id, name: p.name, ruleIds: own };
  }
  const rules = {};
  for (const r of list(input.rules)) {
    if (r.ruleId.startsWith('limits:')) {
      rules[r.ruleId] = { id: null, personId: r.ruleId.slice('limits:'.length), text: r.text || '' };
      continue;
    }
    const own = baseRules.has(r.ruleId) ? r.ruleId : r.ruleId.replace(/-\d+$/, '');
    rules[r.ruleId] = { id: baseRules.has(own) ? own : null, text: r.text || '' };
  }
  return { days: {}, teachers, classGroups: {}, rooms: {}, courses: {}, rules, setupRules: {} };
}

/**
 * Fixes for a generate that found nothing, each built and checked by the
 * in-app scheduler (SOLVER_URL, FIX_CHECK_BUDGET_MS, three at a time) before
 * it is offered: { fixes, base }, base being the planner as a setup now
 * (what GET /setup says), which each fix's patch points into. null when the
 * planner can't be read as a setup.
 *
 * `deadline` (Date.now() terms) is when the generate's reply is due: a check
 * whose budget plus the client's grace would end after it isn't started, and
 * how many weren't is logged once. No deadline, no such limit.
 */
async function plannerFixes(rows, input, core, { solve, deadline } = {}) {
  let base;
  try {
    base = rowsToSetup(rows);
  } catch (err) {
    logger.warn({ err }, 'The planner could not be read as a setup for fixes');
    return null;
  }
  if (!validateSetup(base).ok) return null;
  // A period rule is about its teacher's time.
  const items = list(core).map((item) =>
    isObj(item) && item.type === 'period_rule' && Number.isInteger(item.index) && list(input.periodRules)[item.index]
      ? { type: 'teacher_cap', teacherId: input.periodRules[item.index].teacherId }
      : item
  );
  const proposed = proposeFixes(base, items, plannerIdMap(base, input));
  const compile = (patched, { budgetMs, candidateCount }) => ({
    input: inputFromRows(planApply(rows, patched).next, { numCandidates: candidateCount, timeBudgetMs: budgetMs }),
  });
  const ask = solve || ((fixInput) => solverClient.solve(fixInput, { publicTool: false }));
  let fixChecksSkipped = 0;
  const solveInTime = (check, opts) => {
    const budgetMs = Number(check && check.config && check.config.timeBudgetMs) || FIX_CHECK_BUDGET_MS;
    if (!Number.isFinite(deadline) || Date.now() + budgetMs + SOLVER_GRACE_MS <= deadline) return ask(check, opts);
    fixChecksSkipped += 1;
    return Promise.resolve({ ok: false, phase: 'deadline' });
  };
  const fixes = await verifyFixes(base, proposed, { solve: solveInTime, pins: input.pins, compile });
  if (fixChecksSkipped) {
    logger.info({ reason: 'deadline', fixChecksSkipped }, 'Some planner fixes were not checked: no time left');
  }
  return { fixes, base };
}

module.exports = {
  plannerToSetup,
  applySetupToPlanner,
  importWorkspace,
  plannerFixes,
  rowsToSetup,
  planApply,
  BridgeError,
  PLANNER_SOURCE,
  SYNTHETIC,
};
