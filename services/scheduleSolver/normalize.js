// Validates the raw solver input and normalizes it into the internal model:
// integer indexes, snap-quantized slot grid, and base occupancy bitsets.
// All times are minutes-from-midnight ints; days are ISO weekday ints (1 = Monday).

const grid = require('./timeGrid');
const { KINDS: RULE_KIND_LIST, TARGET_FIELDS } = require('./rules');

class SolverInputError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'SolverInputError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new SolverInputError(code, message, details);
}

function clamp(value, min, max, fallback) {
  const n = Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeConfig(raw = {}) {
  const snap = clamp(raw.snapMinutes, 1, 60, 5);
  return {
    snap,
    defaultDur: clamp(raw.defaultCourseDurationMinutes, snap, 480, 40),
    candidateCount: clamp(raw.candidateCount, 1, 50, 20),
    timeBudgetMs: clamp(raw.timeBudgetMs, 500, 180000, 10000),
    seed: Number.isFinite(raw.seed) ? raw.seed : Date.now(),
  };
}

function normalizeDays(rawDays, snap) {
  if (!Array.isArray(rawDays) || rawDays.length === 0) {
    fail('NO_DAYS', 'At least one school day with fillable time ranges is required.');
  }
  const seen = new Set();
  const days = [];
  for (const rawDay of rawDays) {
    const iso = rawDay.day;
    if (!Number.isInteger(iso) || iso < 1 || iso > 7) {
      fail('INVALID_DAY', `Day of week must be an integer 1-7, got ${iso}.`);
    }
    if (seen.has(iso)) fail('DUPLICATE_DAY', `Day ${iso} appears more than once.`);
    seen.add(iso);
    if (!Array.isArray(rawDay.fillableRanges) || rawDay.fillableRanges.length === 0) {
      fail('NO_FILLABLE_RANGES', `Day ${iso} has no fillable time ranges.`);
    }
    const ranges = rawDay.fillableRanges.map((r) => {
      if (!Number.isInteger(r.startMin) || !Number.isInteger(r.endMin) || r.endMin <= r.startMin) {
        fail(
          'INVALID_RANGE',
          `Day ${iso} has an invalid fillable range (${r.startMin}-${r.endMin}).`
        );
      }
      const startMin = grid.snapUp(r.startMin, snap);
      const endMin = grid.snapDown(r.endMin, snap);
      if (endMin <= startMin) {
        fail(
          'INVALID_RANGE',
          `Day ${iso} fillable range (${r.startMin}-${r.endMin}) is shorter than the snap increment.`
        );
      }
      return { startMin, endMin };
    });
    days.push({ iso, ranges });
  }
  return days;
}

function indexById(items, idKey, kind) {
  const map = new Map();
  items.forEach((item, i) => {
    const id = item[idKey];
    if (!id) fail('MISSING_ID', `A ${kind} is missing its ${idKey}.`);
    if (map.has(id)) fail('DUPLICATE_ID', `Duplicate ${kind} id "${id}".`);
    map.set(id, i);
  });
  return map;
}

// Convert an absolute-minute window into a slot range on day d; null if empty.
function toSlotRange(startMin, endMin, dayStart, slotsInDay, snap) {
  const from = Math.max(0, Math.floor((grid.snapDown(startMin, snap) - dayStart) / snap));
  const to = Math.min(slotsInDay, Math.ceil((grid.snapUp(endMin, snap) - dayStart) / snap));
  if (to <= from) return null;
  return { start: from, len: to - from };
}

function validateAndNormalize(rawInput) {
  if (!rawInput || typeof rawInput !== 'object') {
    fail('INVALID_INPUT', 'Solver input must be an object.');
  }
  const config = normalizeConfig(rawInput.config);
  const { snap } = config;
  const days = normalizeDays(rawInput.days, snap);

  const numDays = days.length;
  const dayStartMin = new Int32Array(numDays);
  const slotsPerDay = new Int32Array(numDays);
  const dayIdxByIso = new Map();
  days.forEach((d, i) => {
    dayIdxByIso.set(d.iso, i);
    dayStartMin[i] = Math.min(...d.ranges.map((r) => r.startMin));
    const end = Math.max(...d.ranges.map((r) => r.endMin));
    slotsPerDay[i] = (end - dayStartMin[i]) / snap;
  });
  const W = grid.wordsForSlots(Math.max(...slotsPerDay));
  const totalWords = numDays * W;

  const teachers = rawInput.teachers || [];
  const rooms = rawInput.rooms || [];
  const classGroups = rawInput.classGroups || [];
  const courses = rawInput.courses || [];
  const teacherIndex = indexById(teachers, 'teacherId', 'teacher');
  const roomIndex = indexById(rooms, 'roomId', 'room');
  const classGroupIndex = indexById(classGroups, 'classGroupId', 'class group');
  if (teachers.length === 0) fail('NO_TEACHERS', 'At least one teacher is required.');
  if (classGroups.length === 0) fail('NO_CLASS_GROUPS', 'At least one class group is required.');
  if (courses.length === 0) fail('NO_COURSES', 'At least one course requirement is required.');

  // Base occupancy shared by every resource: everything outside fillable ranges blocked.
  const fillableBase = new Uint32Array(totalWords);
  for (let d = 0; d < numDays; d++) {
    for (let w = 0; w < W; w++) fillableBase[d * W + w] = 0xffffffff;
    for (const r of days[d].ranges) {
      const start = (r.startMin - dayStartMin[d]) / snap;
      grid.clearRange(fillableBase, d * W, start, (r.endMin - r.startMin) / snap);
    }
  }

  const applyWindow = (occ, dayIso, startMin, endMin) => {
    const d = dayIdxByIso.get(dayIso);
    if (d === undefined) return;
    const range = toSlotRange(startMin, endMin, dayStartMin[d], slotsPerDay[d], snap);
    if (range) grid.setRange(occ, d * W, range.start, range.len);
  };

  // Fixed blocks: an empty/missing classGroupIds list means school-wide
  // (blocks every resource); otherwise only the listed class groups.
  const fixedBlocks = (rawInput.fixedBlocks || []).map((block) => ({
    ...block,
    classGroupIds: Array.isArray(block.classGroupIds) ? block.classGroupIds : [],
  }));
  for (const block of fixedBlocks) {
    for (const groupId of block.classGroupIds) {
      if (!classGroupIndex.has(groupId)) {
        fail(
          'UNKNOWN_CLASS_GROUP',
          `Fixed block "${block.label}" references unknown class group "${groupId}".`
        );
      }
    }
    if (!Number.isInteger(block.startMin) || !Number.isInteger(block.endMin) || block.endMin <= block.startMin) {
      fail('INVALID_RANGE', `Fixed block "${block.label}" has an invalid time range.`);
    }
  }
  const schoolWideBase = new Uint32Array(fillableBase);
  for (const block of fixedBlocks) {
    if (block.classGroupIds.length === 0) {
      applyWindow(schoolWideBase, block.day, block.startMin, block.endMin);
    }
  }

  const teacherBase = teachers.map((t) => {
    const occ = new Uint32Array(schoolWideBase);
    const allowed = new Set(t.allowedDays || [1, 2, 3, 4, 5, 6, 7]);
    for (let d = 0; d < numDays; d++) {
      if (!allowed.has(days[d].iso)) grid.setRange(occ, d * W, 0, slotsPerDay[d]);
    }
    for (const win of t.excludedWindows || []) {
      applyWindow(occ, win.day, win.startMin, win.endMin);
    }
    return occ;
  });

  const roomBase = rooms.map(() => new Uint32Array(schoolWideBase));

  const classBase = classGroups.map((g) => {
    const occ = new Uint32Array(schoolWideBase);
    for (const block of fixedBlocks) {
      if (block.classGroupIds.includes(g.classGroupId)) {
        applyWindow(occ, block.day, block.startMin, block.endMin);
      }
    }
    return occ;
  });

  const warnings = [];

  const normTeachers = teachers.map((t) => ({
    id: t.teacherId,
    name: t.name,
    fullTime: t.fullTime !== false,
    maxMin: Number.isFinite(t.maxMinutesPerWeek) ? t.maxMinutesPerWeek : Infinity,
    // Contiguous free slots required on any day this teacher teaches
    spareSlots:
      Number.isFinite(t.dailySpareMinutes) && t.dailySpareMinutes > 0
        ? Math.ceil(t.dailySpareMinutes / snap)
        : 0,
    // Cap on distinct working days per week (7 = unlimited)
    maxDays:
      Number.isInteger(t.maxDaysPerWeek) && t.maxDaysPerWeek >= 1
        ? Math.min(t.maxDaysPerWeek, 7)
        : 7,
  }));

  const normCourses = courses.map((c) => {
    const classIdx = classGroupIndex.get(c.classGroupId);
    if (classIdx === undefined) {
      fail('UNKNOWN_CLASS_GROUP', `Course "${c.name}" references unknown class group "${c.classGroupId}".`);
    }
    // Combined lesson: one session for every listed group, led by classGroupId.
    if (c.classGroupIds != null) {
      const ids = c.classGroupIds;
      if (!Array.isArray(ids) || ids.length === 0 || ids[0] !== c.classGroupId) {
        fail(
          'INVALID_CLASS_GROUPS',
          `Course "${c.name}" lists its classes in classGroupIds, and the first one must be its classGroupId "${c.classGroupId}".`
        );
      }
      if (new Set(ids).size !== ids.length) {
        fail('INVALID_CLASS_GROUPS', `Course "${c.name}" lists the same class more than once.`);
      }
      for (const id of ids) {
        if (!classGroupIndex.has(id)) {
          fail('UNKNOWN_CLASS_GROUP', `Course "${c.name}" references unknown class group "${id}".`);
        }
      }
    }
    const hasAssigned = c.teacherId != null;
    const hasPool = Array.isArray(c.teacherCandidateIds) && c.teacherCandidateIds.length > 0;
    if (hasAssigned && hasPool) {
      fail(
        'AMBIGUOUS_TEACHER',
        `Course "${c.name}" has both an assigned teacher and a candidate pool — set exactly one.`
      );
    }
    if (!hasAssigned && !hasPool) {
      fail(
        'NO_TEACHER',
        `Course "${c.name}" has no assigned teacher and no candidate pool.`
      );
    }
    const candIds = hasAssigned ? [c.teacherId] : c.teacherCandidateIds;
    const teacherCands = new Int32Array(
      candIds.map((id) => {
        const idx = teacherIndex.get(id);
        if (idx === undefined) fail('UNKNOWN_TEACHER', `Course "${c.name}" references unknown teacher "${id}".`);
        return idx;
      })
    );
    let roomIdx = -1;
    if (c.roomId != null) {
      roomIdx = roomIndex.get(c.roomId);
      if (roomIdx === undefined) fail('UNKNOWN_ROOM', `Course "${c.name}" references unknown room "${c.roomId}".`);
    }
    if (!Number.isInteger(c.sessionsPerWeek) || c.sessionsPerWeek < 1) {
      fail('INVALID_SESSIONS', `Course "${c.name}" must have at least 1 session per week.`);
    }
    let durMin = Number.isFinite(c.durationMinutes) ? c.durationMinutes : config.defaultDur;
    const snapped = grid.snapUp(durMin, snap);
    if (snapped !== durMin) {
      warnings.push({
        code: 'DURATION_SNAPPED',
        message: `Course "${c.name}" duration ${durMin} min was rounded up to ${snapped} min to fit the ${snap}-minute grid.`,
      });
      durMin = snapped;
    }
    let maxPerDay = c.maxPerDay == null ? 1 : c.maxPerDay;
    if (!Number.isInteger(maxPerDay) || maxPerDay < 1) {
      fail('INVALID_MAX_PER_DAY', `Course "${c.name}" maxPerDay must be a positive integer.`);
    }
    // Cap on how many DAYS may hold 2+ sessions of this course (null = no cap).
    const maxRepeatDays =
      Number.isInteger(c.maxRepeatDays) && c.maxRepeatDays >= 0 ? c.maxRepeatDays : null;
    if (c.maxRepeatDays != null && maxRepeatDays === null) {
      fail(
        'INVALID_MAX_REPEAT_DAYS',
        `Course "${c.name}" maxRepeatDays must be a non-negative integer.`
      );
    }
    if (c.parallelGroup != null && (typeof c.parallelGroup !== 'string' || c.parallelGroup === '')) {
      fail('INVALID_PARALLEL_GROUP', `Course "${c.name}" has a parallelGroup that is not a name.`);
    }
    return {
      id: c.courseId,
      name: c.name,
      classIdx,
      // Every group the course occupies (a combined lesson lists several);
      // only the CP-SAT path schedules more than one.
      classIdxs: c.classGroupIds != null ? c.classGroupIds.map((id) => classGroupIndex.get(id)) : [classIdx],
      parallelGroup: c.parallelGroup != null ? c.parallelGroup : null,
      sessionsPerWeek: c.sessionsPerWeek,
      durMin,
      durSlots: durMin / snap,
      teacherCands,
      roomIdx,
      maxPerDay,
      maxRepeatDays,
    };
  });
  const courseIndex = indexById(normCourses, 'id', 'course');
  checkParallelGroups(courses, config.defaultDur);

  // startDomain: bit set = legal start slot, free in every group the course
  // occupies. Shared per (groups, durSlots).
  const domainCache = new Map();
  const startDomainFor = (classIdxs, durSlots) => {
    const key = `${classIdxs.join(',')}:${durSlots}`;
    let dom = domainCache.get(key);
    if (dom) return dom;
    dom = new Uint32Array(totalWords);
    for (let d = 0; d < numDays; d++) {
      const last = slotsPerDay[d] - durSlots;
      for (let s = 0; s <= last; s++) {
        if (classIdxs.every((g) => grid.rangeIsFree(classBase[g], d * W, s, durSlots))) {
          grid.setRange(dom, d * W, s, 1);
        }
      }
    }
    domainCache.set(key, dom);
    return dom;
  };

  const sessions = [];
  normCourses.forEach((course, courseIdx) => {
    for (let k = 0; k < course.sessionsPerWeek; k++) {
      sessions.push({
        sIdx: sessions.length,
        courseIdx,
        sessionIndex: k,
        classIdx: course.classIdx,
        durSlots: course.durSlots,
        durMin: course.durMin,
        teacherCands: course.teacherCands,
        roomIdx: course.roomIdx,
        startDomain: startDomainFor(course.classIdxs, course.durSlots),
        pin: null,
      });
    }
  });

  for (const pin of rawInput.pins || []) {
    const courseIdx = courseIndex.get(pin.courseId);
    if (courseIdx === undefined) {
      fail('UNKNOWN_PIN_COURSE', `Pin references unknown course "${pin.courseId}".`);
    }
    const course = normCourses[courseIdx];
    if (!Number.isInteger(pin.sessionIndex) || pin.sessionIndex < 0 || pin.sessionIndex >= course.sessionsPerWeek) {
      fail(
        'INVALID_PIN_SESSION',
        `Pin on course "${course.name}" has sessionIndex ${pin.sessionIndex}, but the course has ${course.sessionsPerWeek} sessions.`
      );
    }
    const dayIdx = dayIdxByIso.get(pin.day);
    if (dayIdx === undefined) fail('INVALID_PIN_DAY', `Pin on course "${course.name}" uses day ${pin.day}, which is not a school day.`);
    const rel = pin.startMin - dayStartMin[dayIdx];
    if (rel < 0 || rel % snap !== 0) {
      fail(
        'PIN_OFF_GRID',
        `Pin on course "${course.name}" starts at minute ${pin.startMin}, which is not on the ${snap}-minute grid.`
      );
    }
    const slot = rel / snap;
    if (slot + course.durSlots > slotsPerDay[dayIdx]) {
      fail('PIN_OFF_GRID', `Pin on course "${course.name}" does not fit inside the school day.`);
    }
    const teacherIdx = teacherIndex.get(pin.teacherId);
    if (teacherIdx === undefined) fail('UNKNOWN_TEACHER', `Pin on course "${course.name}" references unknown teacher "${pin.teacherId}".`);
    let roomIdx = course.roomIdx;
    if (pin.roomId != null) {
      roomIdx = roomIndex.get(pin.roomId);
      if (roomIdx === undefined) fail('UNKNOWN_ROOM', `Pin on course "${course.name}" references unknown room "${pin.roomId}".`);
    }
    const session = sessions.find(
      (s) => s.courseIdx === courseIdx && s.sessionIndex === pin.sessionIndex
    );
    if (session.pin) {
      fail('DUPLICATE_PIN', `Course "${course.name}" session ${pin.sessionIndex} is pinned twice.`);
    }
    session.pin = { dayIdx, slot, teacherIdx, roomIdx };
  }

  // Period rules: teach = "class classIdx's sessions inside [startMin, endMin)
  // belong to teacherIdx on >= minPerWeek days"; free = "teacherIdx keeps
  // >= minPerWeek period-slots free inside the window across the week".
  const periodRules = (rawInput.periodRules || []).map((rule) => {
    const teacherIdx = teacherIndex.get(rule.teacherId);
    if (teacherIdx === undefined) {
      fail('UNKNOWN_TEACHER', `Period rule references unknown teacher "${rule.teacherId}".`);
    }
    if (rule.kind !== 'teach' && rule.kind !== 'free') {
      fail('INVALID_PERIOD_RULE', `Period rule kind must be "teach" or "free", got "${rule.kind}".`);
    }
    let classIdx = -1;
    if (rule.kind === 'teach') {
      classIdx = classGroupIndex.get(rule.classGroupId);
      if (classIdx === undefined) {
        fail('UNKNOWN_CLASS_GROUP', `Period rule references unknown class group "${rule.classGroupId}".`);
      }
    }
    if (
      !Number.isInteger(rule.startMin) ||
      !Number.isInteger(rule.endMin) ||
      rule.endMin <= rule.startMin
    ) {
      fail('INVALID_PERIOD_RULE', 'Period rule has an invalid time window.');
    }
    if (!Number.isInteger(rule.minPerWeek) || rule.minPerWeek < 1) {
      fail('INVALID_PERIOD_RULE', 'Period rule minPerWeek must be a positive integer.');
    }
    // Window as slot ranges per day (null where the window misses the grid)
    const windowByDay = [];
    for (let d = 0; d < numDays; d++) {
      windowByDay.push(toSlotRange(rule.startMin, rule.endMin, dayStartMin[d], slotsPerDay[d], snap));
    }
    return {
      kind: rule.kind,
      teacherIdx,
      classIdx,
      startMin: rule.startMin,
      endMin: rule.endMin,
      minPerWeek: rule.minPerWeek,
      windowByDay,
    };
  });

  const rules = validateRules(rawInput.rules, {
    courseIds: courseIndex,
    teacherIds: teacherIndex,
    classGroupIds: classGroupIndex,
    roomIds: roomIndex,
  });

  return {
    config,
    numDays,
    days: days.map((d) => d.iso),
    dayStartMin,
    slotsPerDay,
    W,
    totalWords,
    teachers: normTeachers,
    teacherIndex,
    rooms: rooms.map((r) => ({ id: r.roomId, name: r.name })),
    roomIndex,
    classGroups: classGroups.map((g) => ({ id: g.classGroupId, name: g.name })),
    classGroupIndex,
    teacherBase,
    roomBase,
    classBase,
    courses: normCourses,
    sessions,
    periodRules,
    rules,
    warnings,
  };
}

// Split lessons run side by side, session for session, so every member of a
// parallelGroup needs the same sessionsPerWeek and the same length (the
// default length counts as its value, before snapping).
function checkParallelGroups(courses, defaultDur) {
  const first = new Map();
  for (const c of courses) {
    if (c.parallelGroup == null) continue;
    const dur = Number.isFinite(c.durationMinutes) ? c.durationMinutes : defaultDur;
    const lead = first.get(c.parallelGroup);
    if (!lead) {
      first.set(c.parallelGroup, { c, dur });
    } else if (lead.c.sessionsPerWeek !== c.sessionsPerWeek || lead.dur !== dur) {
      fail(
        'INVALID_PARALLEL_GROUP',
        `Split lessons "${c.parallelGroup}": "${lead.c.name}" and "${c.name}" need the same number of lessons a week and the same length.`
      );
    }
  }
}

// ── rules ──────────────────────────────────────────────────────────────
// The solver's rules list (see rules.js for what each kind means). Checks
// run in this order, and contract.py keeps the same order and codes:
// list and objects, ids (MISSING_ID, DUPLICATE_ID), then per rule: kind,
// strength, weight, target (shape, ids, fit for the kind), params.

const RULE_KINDS = new Set(RULE_KIND_LIST);
const ACTIVITY_KINDS = new Set(['window', 'spread', 'same_time', 'order']);
const PARAM_KEYS = {
  window: ['mode', 'windows'],
  availability: ['mode', 'windows'],
  spread: ['maxPerDay', 'maxDaysWithRepeats', 'notConsecutiveDays'],
  consecutive: ['maxInRow', 'breakMinutes'],
  load: ['maxPerDay', 'maxPerWeek', 'maxDaysPerWeek'],
  same_time: [],
  order: ['beforeActivityIds'],
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isIntAtLeast = (v, min) => Number.isInteger(v) && v >= min;

function ruleFail(rule, message) {
  fail('INVALID_RULE', `Rule "${rule.ruleId}" ${message}`);
}

function validateRules(rawRules, known) {
  if (rawRules == null) return [];
  if (!Array.isArray(rawRules)) fail('INVALID_RULE', 'Rules must be a list.');
  for (const rule of rawRules) {
    if (!isPlainObject(rule)) fail('INVALID_RULE', 'Every rule must be an object.');
    if (typeof rule.ruleId !== 'string' || rule.ruleId === '') fail('MISSING_ID', 'A rule is missing its ruleId.');
  }
  indexById(rawRules, 'ruleId', 'rule');
  for (const rule of rawRules) {
    if (!RULE_KINDS.has(rule.kind)) ruleFail(rule, `has an unknown kind "${rule.kind}".`);
    if (rule.strength !== 'must' && rule.strength !== 'prefer') {
      ruleFail(rule, 'has a strength that is not "must" or "prefer".');
    }
    if (rule.weight != null && !isIntAtLeast(rule.weight, 1)) {
      ruleFail(rule, 'has a weight that is not a whole number of at least 1.');
    }
    validateRuleTarget(rule, known);
    validateRuleParams(rule, known);
  }
  return rawRules;
}

function validateRuleTarget(rule, known) {
  const target = rule.target;
  if (!isPlainObject(target)) ruleFail(rule, 'needs a target.');
  for (const key of Object.keys(target)) {
    if (!TARGET_FIELDS.includes(key)) ruleFail(rule, `has an unknown target field "${key}".`);
  }
  const used = {};
  for (const field of TARGET_FIELDS) {
    const ids = target[field];
    if (ids == null) continue;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
      ruleFail(rule, `has a target ${field} that is not a list of ids.`);
    }
    for (const id of ids) {
      if (!known[field].has(id)) {
        fail('UNKNOWN_RULE_TARGET', `Rule "${rule.ruleId}" targets unknown ${field} id "${id}".`);
      }
    }
    used[field] = ids.length > 0;
  }
  if (ACTIVITY_KINDS.has(rule.kind)) {
    if (!TARGET_FIELDS.some((f) => used[f])) ruleFail(rule, 'targets nothing.');
    return;
  }
  // availability, consecutive and load judge people, groups and places.
  if (used.courseIds) ruleFail(rule, `is a ${rule.kind} rule, so it targets people, groups or places, not activities.`);
  if (rule.kind === 'load' && used.roomIds) ruleFail(rule, 'is a load rule, so it targets people or groups.');
  if (!used.teacherIds && !used.classGroupIds && !used.roomIds) ruleFail(rule, 'targets nothing.');
}

function validateRuleParams(rule, known) {
  const params = rule.params == null ? {} : rule.params;
  if (!isPlainObject(params)) ruleFail(rule, 'has params that are not an object.');
  if (rule.kind === 'load' && params.maxSparesPerDay !== undefined) {
    ruleFail(rule, "sets maxSparesPerDay, which belongs on the teacher's maxSparesPerDay field.");
  }
  for (const key of Object.keys(params)) {
    if (!PARAM_KEYS[rule.kind].includes(key)) ruleFail(rule, `has an unknown param "${key}".`);
  }
  const optionalInt = (key, min, max = Infinity) => {
    const v = params[key];
    if (v == null) return false;
    if (!isIntAtLeast(v, min) || v > max) ruleFail(rule, `has an invalid ${key}.`);
    return true;
  };

  switch (rule.kind) {
    case 'window':
    case 'availability': {
      if (params.mode !== 'only' && params.mode !== 'never') ruleFail(rule, 'has a mode that is not "only" or "never".');
      if (!Array.isArray(params.windows) || params.windows.length === 0) ruleFail(rule, 'needs at least one window.');
      for (const w of params.windows) {
        if (!isPlainObject(w) || Object.keys(w).some((k) => !['day', 'startMin', 'endMin'].includes(k))) {
          ruleFail(rule, 'has a window that is not { day?, startMin, endMin }.');
        }
        if (w.day != null && (!Number.isInteger(w.day) || w.day < 1 || w.day > 7)) {
          ruleFail(rule, 'has a window whose day is not 1-7.');
        }
        if (!Number.isInteger(w.startMin) || !Number.isInteger(w.endMin) || w.endMin <= w.startMin) {
          ruleFail(rule, 'has a window with an invalid time range.');
        }
      }
      break;
    }
    case 'spread': {
      const perDay = optionalInt('maxPerDay', 1);
      const repeats = optionalInt('maxDaysWithRepeats', 0);
      if (params.notConsecutiveDays != null && typeof params.notConsecutiveDays !== 'boolean') {
        ruleFail(rule, 'has a notConsecutiveDays that is not true or false.');
      }
      if (!perDay && !repeats && params.notConsecutiveDays !== true) ruleFail(rule, 'sets no limit.');
      break;
    }
    case 'consecutive': {
      if (!optionalInt('maxInRow', 1)) ruleFail(rule, 'needs maxInRow.');
      optionalInt('breakMinutes', 1);
      break;
    }
    case 'load': {
      const perDay = optionalInt('maxPerDay', 1);
      const perWeek = optionalInt('maxPerWeek', 1);
      const days = optionalInt('maxDaysPerWeek', 1, 7);
      if (!perDay && !perWeek && !days) ruleFail(rule, 'sets no limit.');
      break;
    }
    case 'order': {
      const before = params.beforeActivityIds;
      if (!Array.isArray(before) || before.length === 0 || before.some((id) => typeof id !== 'string')) {
        ruleFail(rule, 'needs beforeActivityIds, a list of activity ids.');
      }
      for (const id of before) {
        if (!known.courseIds.has(id)) {
          fail('UNKNOWN_RULE_TARGET', `Rule "${rule.ruleId}" orders after unknown course "${id}".`);
        }
      }
      if ((rule.target.courseIds || []).some((id) => before.includes(id))) {
        ruleFail(rule, 'lists an activity both as its target and in beforeActivityIds.');
      }
      break;
    }
    default:
      break;
  }
}

module.exports = { validateAndNormalize, SolverInputError };
