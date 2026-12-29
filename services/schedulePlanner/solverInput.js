// The Schedule Planner's rows for one school year, and the solver's input
// built from them (shared context, Task 2).
//
//   loadPlannerRows(conn, school, yearId) -> rows   the nine reads, in this order:
//       settings, teachers, rooms, class groups, courses, day templates,
//       fixed blocks, period rules, Must and Prefer rules
//   inputFromRows(rows, body)             -> the solver's input. Pure.
//
// rows = { settings: row | null, teachers, rooms, groups, courses, days,
// blocks, periodRules, rules }: planner rows as the queries return them.
// generate, check-swap and the fixes a failed generate offers (each built
// from the rows a fix would leave, plannerBridge.planApply) all build here.

const q = require('../../queries/schedulePlanner.queries');
const plannerRules = require('./rules');
const { setupBreakIds } = require('./breaks');

const DEFAULT_SETTINGS = { defaultDurationMinutes: 40, snapMinutes: 5 };

async function loadPlannerRows(conn, school, yearId) {
  const [settings, teachers, rooms, groups, courses, days, blocks, periodRules, rules] = await Promise.all([
    conn.query(q.selectSettings, [school, yearId]),
    conn.query(q.selectTeachersBySchool, [school, yearId]),
    conn.query(q.selectRoomsBySchool, [school, yearId]),
    conn.query(q.selectClassGroupsBySchool, [school, yearId]),
    conn.query(q.selectCoursesBySchool, [school, yearId]),
    conn.query(q.selectDayTemplatesBySchool, [school, yearId]),
    conn.query(q.selectFixedBlocksBySchool, [school, yearId]),
    conn.query(q.selectPeriodRulesBySchool, [school, yearId]),
    conn.query(q.selectPlannerRules, [school, yearId]),
  ]);
  const list = (r) => (r && Array.isArray(r.rows) ? r.rows : []);
  return {
    settings: list(settings)[0] || null,
    teachers: list(teachers),
    rooms: list(rooms),
    groups: list(groups),
    courses: list(courses),
    days: list(days),
    blocks: list(blocks),
    periodRules: list(periodRules),
    rules: list(rules),
  };
}

const settingsOf = (row) =>
  row ? { defaultDurationMinutes: row.default_duration_minutes, snapMinutes: row.snap_minutes } : DEFAULT_SETTINGS;

function inputFromRows(rows, body = {}) {
  const settings = settingsOf(rows.settings);
  // JSONB id arrays are not FK-enforced — drop references to deleted rows
  // so a stale pool/block entry can't fail the whole generate call.
  const knownGroupIds = new Set(rows.groups.map((r) => r.class_group_id));
  const knownTeacherIds = new Set(rows.teachers.map((r) => r.planner_teacher_id));
  const known = {
    teacherIds: knownTeacherIds,
    classGroupIds: knownGroupIds,
    courseIds: new Set(rows.courses.map((r) => r.course_id)),
    roomIds: new Set(rows.rooms.map((r) => r.room_id)),
  };
  // A split group is one group whatever its spelling: the first one seen
  // names it. One course alone runs at the same time as nothing, so it is
  // sent as a plain course (and the old scheduler can still build it).
  const splitKey = (raw) => (typeof raw === 'string' ? raw.trim().toLowerCase() : '');
  const splitNames = new Map();
  const splitSizes = new Map();
  for (const r of rows.courses) {
    const key = splitKey(r.parallel_group);
    if (!key) continue;
    if (!splitNames.has(key)) splitNames.set(key, r.parallel_group.trim());
    splitSizes.set(key, (splitSizes.get(key) || 0) + 1);
  }
  const splitName = (raw) => {
    const key = splitKey(raw);
    return key && splitSizes.get(key) >= 2 ? splitNames.get(key) : null;
  };

  const days = rows.days
    .filter((r) => Array.isArray(r.fillable_ranges) && r.fillable_ranges.length > 0)
    .map((r) => ({ day: r.day_of_week, fillableRanges: r.fillable_ranges }));
  const blocks = rows.blocks
    .map((r) => ({
      row: r,
      label: r.label,
      day: r.day_of_week,
      startMin: r.start_min,
      endMin: r.end_min,
      classGroupIds: (r.class_group_ids || []).filter((id) => knownGroupIds.has(id)),
      wasScoped: (r.class_group_ids || []).length > 0,
    }))
    // A scoped block whose groups were all deleted must not silently
    // become school-wide — drop it instead.
    .filter((b) => !b.wasScoped || b.classGroupIds.length > 0);

  // "Not right after lunch" reads the week's breaks by their setup ids.
  const breakIds = setupBreakIds(rows.blocks);
  const openDays = new Set(days.map((d) => d.day));
  const week = {
    snap: settings.snapMinutes,
    days: [...openDays].map((iso) => ({
      iso,
      breaks: blocks
        .filter((b) => b.day === iso)
        .map((b) => ({ id: breakIds.get(b.row.fixed_block_id), startMin: b.startMin, endMin: b.endMin, groupIds: b.classGroupIds })),
    })),
  };

  const spares = new Map();
  const rules = plannerRules.compileRules(rows.rules, {
    known,
    names: plannerRules.namesSetup({
      teachers: rows.teachers,
      rooms: rows.rooms,
      groups: rows.groups,
      courses: rows.courses,
      days: rows.days,
      blocks: rows.blocks,
    }),
    teacherIds: rows.teachers.map((r) => r.planner_teacher_id),
    classGroupIds: rows.groups.map((r) => r.class_group_id),
    week,
    spares,
  });
  // A teacher's own limits on lessons a day and a week (a setup's person
  // limits): one Must load rule, as compile.js makes it.
  for (const r of rows.teachers) {
    const params = {};
    const words = [];
    if (Number.isInteger(r.max_lessons_per_day)) {
      params.maxPerDay = r.max_lessons_per_day;
      words.push(`at most ${r.max_lessons_per_day} a day`);
    }
    if (Number.isInteger(r.max_lessons_per_week)) {
      params.maxPerWeek = r.max_lessons_per_week;
      words.push(`at most ${r.max_lessons_per_week} a week`);
    }
    if (!words.length) continue;
    rules.push({
      ruleId: `limits:${r.planner_teacher_id}`,
      kind: 'load',
      strength: 'must',
      target: { teacherIds: [r.planner_teacher_id] },
      params,
      text: `${r.display_name}: ${words.join(', ')}`,
    });
  }

  const leastSpares = (r) => {
    const own = r.max_spares_per_day;
    if (!spares.has(r.planner_teacher_id)) return own;
    const fromRules = spares.get(r.planner_teacher_id);
    return own === null || own === undefined ? fromRules : Math.min(own, fromRules);
  };

  return {
    config: {
      snapMinutes: settings.snapMinutes,
      defaultCourseDurationMinutes: settings.defaultDurationMinutes,
      candidateCount: body.numCandidates ?? 20,
      timeBudgetMs: body.timeBudgetMs ?? 10000,
      seed: body.seed,
    },
    days,
    fixedBlocks: blocks.map((b) => ({ label: b.label, day: b.day, startMin: b.startMin, endMin: b.endMin, classGroupIds: b.classGroupIds })),
    teachers: rows.teachers.map((r) => ({
      teacherId: r.planner_teacher_id,
      name: r.display_name,
      fullTime: r.is_full_time,
      maxMinutesPerWeek: r.max_weekly_minutes,
      dailySpareMinutes: r.daily_spare_minutes,
      maxDaysPerWeek: r.max_days_per_week,
      maxSparesPerDay: leastSpares(r),
      avoidAdjacentSpares: r.avoid_adjacent_spares === true,
      allowedDays: r.allowed_days,
      excludedWindows: r.excluded_windows,
    })),
    rooms: rows.rooms.map((r) => ({ roomId: r.room_id, name: r.name })),
    classGroups: rows.groups.map((r) => ({ classGroupId: r.class_group_id, name: r.name })),
    courses: rows.courses.map((r) => ({
      courseId: r.course_id,
      classGroupId: r.class_group_id,
      name: r.name,
      sessionsPerWeek: r.sessions_per_week,
      durationMinutes: r.duration_minutes,
      teacherId: r.assigned_teacher_id,
      teacherCandidateIds: (() => {
        const pool = (Array.isArray(r.candidate_teacher_ids) ? r.candidate_teacher_ids : []).filter(
          (id) => knownTeacherIds.has(id)
        );
        return pool.length > 0 ? pool : null;
      })(),
      roomId: r.required_room_id,
      maxPerDay: r.max_per_day,
      maxRepeatDays: r.max_repeat_days,
      // Only a combined or split lesson carries these, so a plain week stays
      // one the in-process scheduler can build (usesNewFeatures).
      ...(() => {
        const extra = {};
        const others = plannerRules.courseGroupIds(r).slice(1).filter((id) => knownGroupIds.has(id));
        if (others.length) extra.classGroupIds = [r.class_group_id, ...others];
        const split = splitName(r.parallel_group);
        if (split) extra.parallelGroup = split;
        return extra;
      })(),
    })),
    rules,
    pins: Array.isArray(body.pinnedSessions) ? body.pinnedSessions : [],
    // Drop rules whose teacher/class no longer exists (JSONB-era safety net)
    periodRules: rows.periodRules
      .filter(
        (r) =>
          knownTeacherIds.has(r.teacher_id) &&
          (r.kind !== 'teach' || knownGroupIds.has(r.class_group_id))
      )
      .map((r) => ({
        teacherId: r.teacher_id,
        classGroupId: r.class_group_id,
        kind: r.kind,
        startMin: r.start_min,
        endMin: r.end_min,
        minPerWeek: r.min_per_week,
      })),
  };
}

module.exports = { loadPlannerRows, inputFromRows, DEFAULT_SETTINGS };
