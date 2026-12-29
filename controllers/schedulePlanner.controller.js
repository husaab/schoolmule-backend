// Schedule Planner: per-school config CRUD (settings, teachers, rooms,
// class groups, courses, day templates, fixed blocks). All writes take the
// school from req.user, never the request body.

const db = require('../config/database');
const q = require('../queries/schedulePlanner.queries');
const calendarQ = require('../queries/schoolCalendar.queries');
const logger = require('../logger');
const { runSolverInWorker, BUSY_MESSAGE, UNAVAILABLE_MESSAGE } = require('../services/scheduleSolver/run');
const { screenCandidates } = require('../services/scheduleSolver/validator');
const { usesNewFeatures } = require('../services/scheduleSolver/rules');
const { nameOptions, preferencesFor } = require('../services/timetable/options');
const plannerRules = require('../services/schedulePlanner/rules');
const { usableCore, describeCore } = require('../services/timetable/causes');
const { naming } = require('../services/timetable/naming');
const { listText } = require('../services/timetable/templates');
const { checkSwapInput, SwapError } = require('../services/timetable/swap');
const {
  sendScheduleExport, scheduleDoc, renderSchedulePdf, sendFile, pdfFile, ScheduleExportError,
} = require('../services/scheduleExport');
const { DAY_LABELS } = require('../templates/scheduleTemplate');
const { publishScheduleTx, PublishError } = require('../services/schedulePlanner/publishTx');
const { bellTimesOf } = require('../services/schedulePlanner/bellTimes');
const {
  buildRetimeModel,
  previewRetime,
  summarizePreview,
  RetimeInputError,
} = require('../services/scheduleRetime');

const UNIQUE_VIOLATION = '23505';

const mapTeacher = (row) => ({
  plannerTeacherId: row.planner_teacher_id,
  school: row.school,
  userId: row.user_id,
  staffId: row.staff_id,
  displayName: row.display_name,
  isFullTime: row.is_full_time,
  maxWeeklyMinutes: row.max_weekly_minutes,
  dailySpareMinutes: row.daily_spare_minutes,
  maxDaysPerWeek: row.max_days_per_week,
  maxSparesPerDay: row.max_spares_per_day,
  avoidAdjacentSpares: row.avoid_adjacent_spares,
  allowedDays: row.allowed_days,
  excludedWindows: row.excluded_windows,
  notes: row.notes,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const mapRoom = (row) => ({
  roomId: row.room_id,
  school: row.school,
  name: row.name,
  capacityNote: row.capacity_note,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const mapClassGroup = (row) => ({
  classGroupId: row.class_group_id,
  school: row.school,
  name: row.name,
  grade: row.grade,
  sortOrder: row.sort_order,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const mapCourse = (row) => ({
  courseId: row.course_id,
  classGroupId: row.class_group_id,
  name: row.name,
  sessionsPerWeek: row.sessions_per_week,
  durationMinutes: row.duration_minutes,
  maxPerDay: row.max_per_day,
  maxRepeatDays: row.max_repeat_days,
  assignedTeacherId: row.assigned_teacher_id,
  candidateTeacherIds: row.candidate_teacher_ids,
  requiredRoomId: row.required_room_id,
  // Every class the course is for, its own class first; a split group's name or null.
  classGroupIds: plannerRules.courseGroupIds(row),
  parallelGroup: row.parallel_group ?? null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const mapDayTemplate = (row) => ({
  dayTemplateId: row.day_template_id,
  dayOfWeek: row.day_of_week,
  fillableRanges: row.fillable_ranges,
});

const mapFixedBlock = (row) => ({
  fixedBlockId: row.fixed_block_id,
  classGroupIds: row.class_group_ids,
  label: row.label,
  dayOfWeek: row.day_of_week,
  startMin: row.start_min,
  endMin: row.end_min,
});

const mapSettings = (row) => ({
  defaultDurationMinutes: row.default_duration_minutes,
  snapMinutes: row.snap_minutes,
});

const DEFAULT_SETTINGS = { defaultDurationMinutes: 40, snapMinutes: 5 };

async function resolveSchoolId(school) {
  const { rows } = await db.query('SELECT school_id FROM schools WHERE school_code = $1', [school]);
  return rows[0]?.school_id || null;
}

const fail = (res, status, message) => res.status(status).json({ status: 'failed', message });
const ok = (res, data, status = 200) => res.status(status).json({ status: 'success', data });

const handleError = (res, error, action) => {
  if (error.code === UNIQUE_VIOLATION) {
    return fail(res, 409, 'A record with that name already exists');
  }
  logger.error({ err: error }, `Error ${action}`);
  return fail(res, 500, `Error ${action}`);
};

// Shared guard for optional numeric limits (teacher spare caps, course repeat
// caps): null/undefined means "rule not applied", otherwise a non-negative int.
const isOptionalNonNegativeInt = (v) =>
  v === undefined || v === null || (Number.isInteger(v) && v >= 0);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

// A delete that also takes the deleted ids off the rules that name them
// (services/schedulePlanner/rules pruneRule), in one transaction. `run`
// deletes and answers the deleted row and the ids that went, or null.
async function deleteTakingOffRules(res, { run, notFound, map, action }) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const done = await run(client);
    if (!done) {
      await client.query('ROLLBACK');
      return fail(res, 404, notFound);
    }
    await pruneRulesFor(client, done.school, done.removed);
    await client.query('COMMIT');
    return ok(res, map(done.row));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return handleError(res, error, action);
  } finally {
    client.release();
  }
}

// Rules naming a deleted teacher, class, course or room lose that id; a rule
// left about no one, or that would widen to more lessons, goes.
async function pruneRulesFor(client, school, removed) {
  const ids = (key) => removed[key] || [];
  const { rows } = await client.query(q.selectPlannerRulesNaming, [
    school, ids('teacherIds'), ids('classGroupIds'), ids('courseIds'), ids('roomIds'),
  ]);
  const gone = [];
  for (const row of rows) {
    const result = plannerRules.pruneRule(row, removed);
    if (!result) continue;
    if (result.remove) gone.push(row.rule_id);
    else {
      await client.query(q.updatePlannerRuleTargets, [row.rule_id, JSON.stringify(result.target), JSON.stringify(result.params)]);
    }
  }
  if (gone.length) await client.query(q.deletePlannerRulesById, [gone]);
}

const isValidWindow = (w) =>
  Number.isInteger(w.startMin) &&
  Number.isInteger(w.endMin) &&
  w.startMin >= 0 &&
  w.endMin > w.startMin &&
  w.endMin <= 1440 &&
  Number.isInteger(w.day) &&
  w.day >= 1 &&
  w.day <= 7;

// ─── Settings ────────────────────────────────────────────────────────────

const getSettings = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectSettings, [req.user.school, req.schoolYear?.schoolYearId || null]);
    return ok(res, rows.length ? mapSettings(rows[0]) : DEFAULT_SETTINGS);
  } catch (error) {
    return handleError(res, error, 'fetching planner settings');
  }
};

const updateSettings = async (req, res) => {
  const { defaultDurationMinutes, snapMinutes } = req.body;
  if (!req.schoolYear?.schoolYearId) {
    return fail(res, 400, 'No school year configured for your school');
  }
  try {
    const { rows: existing } = await db.query(q.selectSettings, [req.user.school, req.schoolYear.schoolYearId]);
    const current = existing.length ? mapSettings(existing[0]) : DEFAULT_SETTINGS;
    const schoolId = await resolveSchoolId(req.user.school);
    const { rows } = await db.query(q.upsertSettings, [
      req.user.school,
      schoolId,
      defaultDurationMinutes ?? current.defaultDurationMinutes,
      snapMinutes ?? current.snapMinutes,
      req.schoolYear.schoolYearId,
    ]);
    return ok(res, mapSettings(rows[0]));
  } catch (error) {
    return handleError(res, error, 'updating planner settings');
  }
};

// ─── Teachers ────────────────────────────────────────────────────────────

/**
 * An account may back only one planner teacher per school year: two would
 * merge both teachers' published periods into one person's schedule. Returns
 * the conflicting teacher's name, or null when the link is free.
 */
const linkConflict = async (req, userId, plannerTeacherId) => {
  if (!userId) return null;
  const { rows } = await db.query(q.selectOtherTeacherLinkedToUser, [
    req.user.school,
    userId,
    req.schoolYear?.schoolYearId || null,
    plannerTeacherId,
  ]);
  return rows[0]?.display_name ?? null;
};

const linkConflictMessage = (name) =>
  `That account is already linked to ${name}. Unlink it there first.`;

const listTeachers = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectTeachersBySchool, [req.user.school, req.schoolYear?.schoolYearId || null]);
    return ok(res, rows.map(mapTeacher));
  } catch (error) {
    return handleError(res, error, 'fetching planner teachers');
  }
};

const createTeacher = async (req, res) => {
  const {
    userId, staffId, displayName, isFullTime, maxWeeklyMinutes,
    dailySpareMinutes, maxDaysPerWeek, allowedDays, excludedWindows, notes,
    maxSparesPerDay, avoidAdjacentSpares,
  } = req.body;
  if (!displayName || typeof displayName !== 'string') {
    return fail(res, 400, 'displayName is required');
  }
  if (excludedWindows && !excludedWindows.every(isValidWindow)) {
    return fail(res, 400, 'excludedWindows entries need day (1-7), startMin and endMin (endMin > startMin)');
  }
  if (!isOptionalNonNegativeInt(maxSparesPerDay)) {
    return fail(res, 400, 'maxSparesPerDay must be a non-negative integer or null');
  }
  try {
    const conflict = await linkConflict(req, userId, null);
    if (conflict) return fail(res, 409, linkConflictMessage(conflict));
    const schoolId = await resolveSchoolId(req.user.school);
    const { rows } = await db.query(q.insertTeacher, [
      req.user.school,
      schoolId,
      userId || null,
      staffId || null,
      displayName,
      isFullTime !== false,
      maxWeeklyMinutes ?? null,
      dailySpareMinutes ?? null,
      maxDaysPerWeek ?? null,
      JSON.stringify(allowedDays ?? [1, 2, 3, 4, 5]),
      JSON.stringify(excludedWindows ?? []),
      notes || null,
      req.schoolYear.schoolYearId,
      maxSparesPerDay ?? null,
      avoidAdjacentSpares ?? null,
    ]);
    return ok(res, mapTeacher(rows[0]), 201);
  } catch (error) {
    return handleError(res, error, 'creating planner teacher');
  }
};

const updateTeacher = async (req, res) => {
  const { teacherId } = req.params;
  const body = req.body;
  if (body.excludedWindows && !body.excludedWindows.every(isValidWindow)) {
    return fail(res, 400, 'excludedWindows entries need day (1-7), startMin and endMin (endMin > startMin)');
  }
  if (body.maxSparesPerDay !== undefined && !isOptionalNonNegativeInt(body.maxSparesPerDay)) {
    return fail(res, 400, 'maxSparesPerDay must be a non-negative integer or null');
  }
  try {
    const { rows: existingRows } = await db.query(q.selectTeacherById, [teacherId, req.user.school]);
    if (existingRows.length === 0) return fail(res, 404, 'Teacher not found');
    const existing = existingRows[0];
    if (body.userId && body.userId !== existing.user_id) {
      const conflict = await linkConflict(req, body.userId, teacherId);
      if (conflict) return fail(res, 409, linkConflictMessage(conflict));
    }
    const { rows } = await db.query(q.updateTeacher, [
      body.userId !== undefined ? body.userId : existing.user_id,
      body.staffId !== undefined ? body.staffId : existing.staff_id,
      body.displayName ?? existing.display_name,
      body.isFullTime !== undefined ? body.isFullTime === true : existing.is_full_time,
      body.maxWeeklyMinutes !== undefined ? body.maxWeeklyMinutes : existing.max_weekly_minutes,
      body.dailySpareMinutes !== undefined ? body.dailySpareMinutes : existing.daily_spare_minutes,
      body.maxDaysPerWeek !== undefined ? body.maxDaysPerWeek : existing.max_days_per_week,
      JSON.stringify(body.allowedDays ?? existing.allowed_days),
      JSON.stringify(body.excludedWindows ?? existing.excluded_windows),
      body.notes !== undefined ? body.notes : existing.notes,
      body.maxSparesPerDay !== undefined ? body.maxSparesPerDay : existing.max_spares_per_day,
      body.avoidAdjacentSpares !== undefined ? body.avoidAdjacentSpares : existing.avoid_adjacent_spares,
      teacherId,
      req.user.school,
    ]);
    return ok(res, mapTeacher(rows[0]));
  } catch (error) {
    return handleError(res, error, 'updating planner teacher');
  }
};

const deleteTeacher = async (req, res) => {
  const { teacherId } = req.params;
  if (!isUuid(teacherId)) return fail(res, 404, 'Teacher not found');
  return deleteTakingOffRules(res, {
    run: async (client) => {
      const { rows } = await client.query(q.deleteTeacher, [teacherId, req.user.school]);
      return rows.length ? { row: rows[0], school: req.user.school, removed: { teacherIds: [teacherId] } } : null;
    },
    notFound: 'Teacher not found',
    map: mapTeacher,
    action: 'deleting planner teacher',
  });
};

// ─── Rooms ───────────────────────────────────────────────────────────────

const listRooms = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectRoomsBySchool, [req.user.school, req.schoolYear?.schoolYearId || null]);
    return ok(res, rows.map(mapRoom));
  } catch (error) {
    return handleError(res, error, 'fetching planner rooms');
  }
};

const createRoom = async (req, res) => {
  const { name, capacityNote } = req.body;
  if (!name || typeof name !== 'string') return fail(res, 400, 'name is required');
  try {
    const schoolId = await resolveSchoolId(req.user.school);
    const { rows } = await db.query(q.insertRoom, [
      req.user.school, schoolId, name, capacityNote || null, req.schoolYear.schoolYearId,
    ]);
    return ok(res, mapRoom(rows[0]), 201);
  } catch (error) {
    return handleError(res, error, 'creating planner room');
  }
};

const updateRoom = async (req, res) => {
  const { roomId } = req.params;
  try {
    const { rows: existingRows } = await db.query(q.selectRoomById, [roomId, req.user.school]);
    if (existingRows.length === 0) return fail(res, 404, 'Room not found');
    const existing = existingRows[0];
    const { rows } = await db.query(q.updateRoom, [
      req.body.name ?? existing.name,
      req.body.capacityNote !== undefined ? req.body.capacityNote : existing.capacity_note,
      roomId,
      req.user.school,
    ]);
    return ok(res, mapRoom(rows[0]));
  } catch (error) {
    return handleError(res, error, 'updating planner room');
  }
};

const deleteRoom = async (req, res) => {
  const { roomId } = req.params;
  if (!isUuid(roomId)) return fail(res, 404, 'Room not found');
  return deleteTakingOffRules(res, {
    run: async (client) => {
      const { rows } = await client.query(q.deleteRoom, [roomId, req.user.school]);
      return rows.length ? { row: rows[0], school: req.user.school, removed: { roomIds: [roomId] } } : null;
    },
    notFound: 'Room not found',
    map: mapRoom,
    action: 'deleting planner room',
  });
};

// ─── Class groups ────────────────────────────────────────────────────────

const listClassGroups = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectClassGroupsBySchool, [req.user.school, req.schoolYear?.schoolYearId || null]);
    return ok(res, rows.map(mapClassGroup));
  } catch (error) {
    return handleError(res, error, 'fetching class groups');
  }
};

const createClassGroup = async (req, res) => {
  const { name, grade, sortOrder } = req.body;
  if (!name || typeof name !== 'string') return fail(res, 400, 'name is required');
  try {
    const schoolId = await resolveSchoolId(req.user.school);
    const { rows } = await db.query(q.insertClassGroup, [
      req.user.school, schoolId, name, grade || null, sortOrder ?? 0, req.schoolYear.schoolYearId,
    ]);
    return ok(res, mapClassGroup(rows[0]), 201);
  } catch (error) {
    return handleError(res, error, 'creating class group');
  }
};

const updateClassGroup = async (req, res) => {
  const { classGroupId } = req.params;
  try {
    const { rows: existingRows } = await db.query(q.selectClassGroupById, [classGroupId, req.user.school]);
    if (existingRows.length === 0) return fail(res, 404, 'Class group not found');
    const existing = existingRows[0];
    const { rows } = await db.query(q.updateClassGroup, [
      req.body.name ?? existing.name,
      req.body.grade !== undefined ? req.body.grade : existing.grade,
      req.body.sortOrder ?? existing.sort_order,
      classGroupId,
      req.user.school,
    ]);
    return ok(res, mapClassGroup(rows[0]));
  } catch (error) {
    return handleError(res, error, 'updating class group');
  }
};

// The class's own courses go with it (ON DELETE CASCADE); it also comes off
// the courses of other classes it was combined into, and off rules, as do
// its courses.
const deleteClassGroup = async (req, res) => {
  const { classGroupId } = req.params;
  if (!isUuid(classGroupId)) return fail(res, 404, 'Class group not found');
  const school = req.user.school;
  return deleteTakingOffRules(res, {
    run: async (client) => {
      const { rows: owned } = await client.query(q.selectCourseIdsOfClassGroup, [classGroupId, school]);
      const { rows } = await client.query(q.deleteClassGroup, [classGroupId, school]);
      if (rows.length === 0) return null;
      await client.query(q.removeClassGroupFromCourses, [school, classGroupId]);
      return {
        row: rows[0],
        school,
        removed: { classGroupIds: [classGroupId], courseIds: owned.map((r) => r.course_id) },
      };
    },
    notFound: 'Class group not found',
    map: mapClassGroup,
    action: 'deleting class group',
  });
};

// ─── Courses ─────────────────────────────────────────────────────────────

const validateCourseTeachers = (assignedTeacherId, candidateTeacherIds) => {
  const hasAssigned = assignedTeacherId != null;
  const hasPool = Array.isArray(candidateTeacherIds) && candidateTeacherIds.length > 0;
  if (hasAssigned && hasPool) return 'Set either an assigned teacher or a candidate pool, not both';
  if (!hasAssigned && !hasPool) return 'A course needs an assigned teacher or a candidate pool';
  return null;
};

const NOT_YOUR_CLASS = 'A lesson can only be for classes in your list.';
const MAX_COURSE_GROUPS = 100;
const MAX_SPLIT_NAME = 100;

// classGroupIds as the web sends them, [owner, ...others]: { ids } with
// `owner` (when given) first and no repeats, or { problem }.
function readCourseGroups(raw, owner = null) {
  if (!Array.isArray(raw) || raw.length === 0) return { problem: 'Pick at least one class for this lesson.' };
  if (raw.length > MAX_COURSE_GROUPS) return { problem: `A lesson can be for up to ${MAX_COURSE_GROUPS} classes.` };
  if (!raw.every(isUuid)) return { problem: NOT_YOUR_CLASS };
  return { ids: [...new Set(owner ? [owner, ...raw] : raw)] };
}

// Every one of these classes is this school's, in this school year.
async function courseGroupsProblem(school, yearId, ids) {
  const { rows } = await db.query(q.selectClassGroupIdsInYear, [school, yearId, ids]);
  return rows.length === ids.length ? null : NOT_YOUR_CLASS;
}

// parallelGroup as sent: { value } (undefined = not sent, null = none), or { problem }.
function readParallelGroup(raw) {
  if (raw === undefined || raw === null) return { value: raw };
  if (typeof raw !== 'string') return { problem: 'The name for lessons at the same time must be words.' };
  const name = raw.trim();
  if (!name) return { value: null };
  if (name.length > MAX_SPLIT_NAME) {
    return { problem: `The name for lessons at the same time can be at most ${MAX_SPLIT_NAME} characters.` };
  }
  return { value: name };
}

// A split group the course joins: the group's own spelling when it has
// members already, and why the course can't join (the web's splitGroupProblem).
async function checkSplitGroup(school, yearId, name, { courseId = null, sessionsPerWeek, durationMinutes }) {
  const { rows: members } = await db.query(q.selectSplitGroupMembers, [school, yearId, name, courseId]);
  if (members.length === 0) return { name };
  const { rows: settings } = await db.query(q.selectSettings, [school, yearId]);
  const defaultMinutes = settings[0]?.default_duration_minutes ?? DEFAULT_SETTINGS.defaultDurationMinutes;
  const minutes = durationMinutes ?? defaultMinutes;
  for (const other of members) {
    const otherMinutes = other.duration_minutes ?? defaultMinutes;
    if (other.sessions_per_week !== sessionsPerWeek || otherMinutes !== minutes) {
      return {
        problem:
          'Lessons at the same time need the same lessons a week and the same length. ' +
          `${other.name} for ${other.class_group_name || 'another class'} is ${other.sessions_per_week} a week, ${otherMinutes} minutes each.`,
      };
    }
  }
  return { name: members[0].parallel_group.trim() };
}

const createCourse = async (req, res) => {
  const { classGroupId } = req.params;
  const {
    name, sessionsPerWeek, durationMinutes, maxPerDay,
    assignedTeacherId, candidateTeacherIds, requiredRoomId, maxRepeatDays,
  } = req.body;
  if (!name || !Number.isInteger(sessionsPerWeek) || sessionsPerWeek < 1) {
    return fail(res, 400, 'name and sessionsPerWeek (>= 1) are required');
  }
  if (!isOptionalNonNegativeInt(maxRepeatDays)) {
    return fail(res, 400, 'maxRepeatDays must be a non-negative integer or null');
  }
  const teacherError = validateCourseTeachers(assignedTeacherId, candidateTeacherIds);
  if (teacherError) return fail(res, 400, teacherError);
  if (!isUuid(classGroupId)) return fail(res, 404, 'Class group not found');
  // The class in the address owns the course and leads its list of classes.
  const groups = req.body.classGroupIds === undefined ? { ids: [classGroupId] } : readCourseGroups(req.body.classGroupIds, classGroupId);
  if (groups.problem) return fail(res, 400, groups.problem);
  const split = readParallelGroup(req.body.parallelGroup);
  if (split.problem) return fail(res, 400, split.problem);
  try {
    const school = req.user.school;
    const yearId = req.schoolYear.schoolYearId;
    const { rows: groupRows } = await db.query(q.selectClassGroupById, [classGroupId, school]);
    if (groupRows.length === 0) return fail(res, 404, 'Class group not found');
    if (req.body.classGroupIds !== undefined) {
      const problem = await courseGroupsProblem(school, yearId, groups.ids);
      if (problem) return fail(res, 400, problem);
    }
    let parallelGroup = split.value ?? null;
    if (parallelGroup) {
      const joined = await checkSplitGroup(school, yearId, parallelGroup, { sessionsPerWeek, durationMinutes: durationMinutes ?? null });
      if (joined.problem) return fail(res, 400, joined.problem);
      parallelGroup = joined.name;
    }
    const schoolId = await resolveSchoolId(req.user.school);
    const { rows } = await db.query(q.insertCourse, [
      req.user.school,
      schoolId,
      classGroupId,
      name,
      sessionsPerWeek,
      durationMinutes ?? null,
      maxPerDay ?? 1,
      assignedTeacherId || null,
      JSON.stringify(candidateTeacherIds ?? []),
      requiredRoomId || null,
      req.schoolYear.schoolYearId,
      maxRepeatDays ?? null,
      groups.ids,
      parallelGroup,
    ]);
    return ok(res, mapCourse(rows[0]), 201);
  } catch (error) {
    return handleError(res, error, 'creating course requirement');
  }
};

const updateCourse = async (req, res) => {
  const { courseId } = req.params;
  const body = req.body;
  if (!isUuid(courseId)) return fail(res, 404, 'Course not found');
  try {
    if (body.maxRepeatDays !== undefined && !isOptionalNonNegativeInt(body.maxRepeatDays)) {
      return fail(res, 400, 'maxRepeatDays must be a non-negative integer or null');
    }
    const { rows: existingRows } = await db.query(q.selectCourseById, [courseId, req.user.school]);
    if (existingRows.length === 0) return fail(res, 404, 'Course not found');
    const existing = existingRows[0];
    const assignedTeacherId =
      body.assignedTeacherId !== undefined ? body.assignedTeacherId : existing.assigned_teacher_id;
    const candidateTeacherIds =
      body.candidateTeacherIds !== undefined ? body.candidateTeacherIds : existing.candidate_teacher_ids;
    const teacherError = validateCourseTeachers(assignedTeacherId, candidateTeacherIds);
    if (teacherError) return fail(res, 400, teacherError);

    // A new list of classes may move the course to another owner: its first class.
    let classGroupIds = existing.class_group_ids;
    let ownerId = existing.class_group_id;
    if (body.classGroupIds !== undefined) {
      const groups = readCourseGroups(body.classGroupIds);
      if (groups.problem) return fail(res, 400, groups.problem);
      const problem = await courseGroupsProblem(req.user.school, existing.school_year_id, groups.ids);
      if (problem) return fail(res, 400, problem);
      classGroupIds = groups.ids;
      ownerId = groups.ids[0];
    }
    const split = readParallelGroup(body.parallelGroup);
    if (split.problem) return fail(res, 400, split.problem);
    const sessionsPerWeek = body.sessionsPerWeek ?? existing.sessions_per_week;
    const durationMinutes = body.durationMinutes !== undefined ? body.durationMinutes : existing.duration_minutes;
    let parallelGroup = split.value === undefined ? existing.parallel_group : split.value;
    if (parallelGroup) {
      const joined = await checkSplitGroup(req.user.school, existing.school_year_id, parallelGroup, {
        courseId, sessionsPerWeek, durationMinutes,
      });
      if (joined.problem) return fail(res, 400, joined.problem);
      parallelGroup = joined.name;
    }

    const { rows } = await db.query(q.updateCourse, [
      body.name ?? existing.name,
      sessionsPerWeek,
      durationMinutes,
      body.maxPerDay ?? existing.max_per_day,
      assignedTeacherId || null,
      JSON.stringify(candidateTeacherIds ?? []),
      body.requiredRoomId !== undefined ? body.requiredRoomId : existing.required_room_id,
      body.maxRepeatDays !== undefined ? body.maxRepeatDays : existing.max_repeat_days,
      courseId,
      req.user.school,
      ownerId,
      classGroupIds,
      parallelGroup ?? null,
    ]);
    return ok(res, mapCourse(rows[0]));
  } catch (error) {
    return handleError(res, error, 'updating course requirement');
  }
};

const deleteCourse = async (req, res) => {
  const { courseId } = req.params;
  if (!isUuid(courseId)) return fail(res, 404, 'Course not found');
  return deleteTakingOffRules(res, {
    run: async (client) => {
      const { rows } = await client.query(q.deleteCourse, [courseId, req.user.school]);
      return rows.length ? { row: rows[0], school: req.user.school, removed: { courseIds: [courseId] } } : null;
    },
    notFound: 'Course not found',
    map: mapCourse,
    action: 'deleting course requirement',
  });
};

// ─── Day templates ───────────────────────────────────────────────────────

const listDayTemplates = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectDayTemplatesBySchool, [req.user.school, req.schoolYear?.schoolYearId || null]);
    return ok(res, rows.map(mapDayTemplate));
  } catch (error) {
    return handleError(res, error, 'fetching day templates');
  }
};

const replaceDayTemplates = async (req, res) => {
  const { days } = req.body;
  if (!Array.isArray(days)) return fail(res, 400, 'days array is required');
  for (const day of days) {
    if (!Number.isInteger(day.dayOfWeek) || day.dayOfWeek < 1 || day.dayOfWeek > 7) {
      return fail(res, 400, 'Each day needs dayOfWeek between 1 and 7');
    }
    if (!Array.isArray(day.fillableRanges) || !day.fillableRanges.every((r) => isValidWindow({ ...r, day: day.dayOfWeek }))) {
      return fail(res, 400, 'Each fillable range needs startMin and endMin (endMin > startMin)');
    }
  }
  const client = await db.connect();
  try {
    const schoolId = await resolveSchoolId(req.user.school);
    await client.query('BEGIN');
    await client.query(q.deleteDayTemplatesBySchool, [req.user.school, req.schoolYear.schoolYearId]);
    const rows = [];
    for (const day of days) {
      const { rows: inserted } = await client.query(q.insertDayTemplate, [
        req.user.school,
        schoolId,
        day.dayOfWeek,
        JSON.stringify(day.fillableRanges),
        req.schoolYear.schoolYearId,
      ]);
      rows.push(inserted[0]);
    }
    await client.query('COMMIT');
    return ok(res, rows.map(mapDayTemplate));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return handleError(res, error, 'saving day templates');
  } finally {
    client.release();
  }
};

// ─── Fixed blocks ────────────────────────────────────────────────────────

const listFixedBlocks = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectFixedBlocksBySchool, [req.user.school, req.schoolYear?.schoolYearId || null]);
    return ok(res, rows.map(mapFixedBlock));
  } catch (error) {
    return handleError(res, error, 'fetching fixed blocks');
  }
};

const createFixedBlock = async (req, res) => {
  const { classGroupIds, label, dayOfWeek, startMin, endMin } = req.body;
  if (!label || !isValidWindow({ day: dayOfWeek, startMin, endMin })) {
    return fail(res, 400, 'label, dayOfWeek (1-7), startMin and endMin (endMin > startMin) are required');
  }
  if (classGroupIds !== undefined && !Array.isArray(classGroupIds)) {
    return fail(res, 400, 'classGroupIds must be an array (empty = whole school)');
  }
  try {
    const schoolId = await resolveSchoolId(req.user.school);
    const { rows } = await db.query(q.insertFixedBlock, [
      req.user.school, schoolId, JSON.stringify(classGroupIds ?? []), label, dayOfWeek, startMin, endMin,
      req.schoolYear.schoolYearId,
    ]);
    return ok(res, mapFixedBlock(rows[0]), 201);
  } catch (error) {
    return handleError(res, error, 'creating fixed block');
  }
};

const updateFixedBlock = async (req, res) => {
  const { fixedBlockId } = req.params;
  const body = req.body;
  try {
    const { rows: existingRows } = await db.query(q.selectFixedBlockById, [fixedBlockId, req.user.school]);
    if (existingRows.length === 0) return fail(res, 404, 'Fixed block not found');
    const existing = existingRows[0];
    const next = {
      classGroupIds: body.classGroupIds !== undefined ? body.classGroupIds : existing.class_group_ids,
      label: body.label ?? existing.label,
      dayOfWeek: body.dayOfWeek ?? existing.day_of_week,
      startMin: body.startMin ?? existing.start_min,
      endMin: body.endMin ?? existing.end_min,
    };
    if (!isValidWindow({ day: next.dayOfWeek, startMin: next.startMin, endMin: next.endMin })) {
      return fail(res, 400, 'dayOfWeek (1-7), startMin and endMin (endMin > startMin) must be valid');
    }
    if (!Array.isArray(next.classGroupIds)) {
      return fail(res, 400, 'classGroupIds must be an array (empty = whole school)');
    }
    const { rows } = await db.query(q.updateFixedBlock, [
      JSON.stringify(next.classGroupIds), next.label, next.dayOfWeek, next.startMin, next.endMin,
      fixedBlockId, req.user.school,
    ]);
    return ok(res, mapFixedBlock(rows[0]));
  } catch (error) {
    return handleError(res, error, 'updating fixed block');
  }
};

const deleteFixedBlock = async (req, res) => {
  try {
    const { rows } = await db.query(q.deleteFixedBlock, [req.params.fixedBlockId, req.user.school]);
    if (rows.length === 0) return fail(res, 404, 'Fixed block not found');
    return ok(res, mapFixedBlock(rows[0]));
  } catch (error) {
    return handleError(res, error, 'deleting fixed block');
  }
};

// ─── Config (everything for the setup UI in one call) ───────────────────

const getConfig = async (req, res) => {
  try {
    const school = req.user.school;
    const yearId = req.schoolYear?.schoolYearId || null;
    const [settings, teachers, rooms, groups, courses, dayTemplates, fixedBlocks, periodRules] =
      await Promise.all([
        db.query(q.selectSettings, [school, yearId]),
        db.query(q.selectTeachersBySchool, [school, yearId]),
        db.query(q.selectRoomsBySchool, [school, yearId]),
        db.query(q.selectClassGroupsBySchool, [school, yearId]),
        db.query(q.selectCoursesBySchool, [school, yearId]),
        db.query(q.selectDayTemplatesBySchool, [school, yearId]),
        db.query(q.selectFixedBlocksBySchool, [school, yearId]),
        db.query(q.selectPeriodRulesBySchool, [school, yearId]),
      ]);
    const coursesByGroup = new Map();
    for (const row of courses.rows) {
      if (!coursesByGroup.has(row.class_group_id)) coursesByGroup.set(row.class_group_id, []);
      coursesByGroup.get(row.class_group_id).push(mapCourse(row));
    }
    return ok(res, {
      settings: settings.rows.length ? mapSettings(settings.rows[0]) : DEFAULT_SETTINGS,
      teachers: teachers.rows.map(mapTeacher),
      rooms: rooms.rows.map(mapRoom),
      classGroups: groups.rows.map((g) => ({
        ...mapClassGroup(g),
        courses: coursesByGroup.get(g.class_group_id) || [],
      })),
      dayTemplates: dayTemplates.rows.map(mapDayTemplate),
      fixedBlocks: fixedBlocks.rows.map(mapFixedBlock),
      periodRules: periodRules.rows.map(mapPeriodRule),
    });
  } catch (error) {
    return handleError(res, error, 'fetching planner config');
  }
};


const mapPeriodRule = (row) => ({
  ruleId: row.rule_id,
  teacherId: row.teacher_id,
  classGroupId: row.class_group_id,
  kind: row.kind,
  startMin: row.start_min,
  endMin: row.end_min,
  minPerWeek: row.min_per_week,
});

const listPeriodRules = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectPeriodRulesBySchool, [
      req.user.school,
      req.schoolYear?.schoolYearId || null,
    ]);
    return ok(res, rows.map(mapPeriodRule));
  } catch (error) {
    return handleError(res, error, 'fetching period rules');
  }
};

const validatePeriodRuleBody = (body) => {
  if (body.kind !== 'teach' && body.kind !== 'free') {
    return 'kind must be "teach" or "free"';
  }
  if (body.kind === 'teach' && !body.classGroupId) {
    return 'teach rules need a classGroupId';
  }
  if (
    !Number.isInteger(body.startMin) || !Number.isInteger(body.endMin) ||
    body.endMin <= body.startMin
  ) {
    return 'startMin and endMin (endMin > startMin) are required';
  }
  if (!Number.isInteger(body.minPerWeek) || body.minPerWeek < 1 || body.minPerWeek > 7) {
    return 'minPerWeek must be between 1 and 7';
  }
  return null;
};

const createPeriodRule = async (req, res) => {
  const { teacherId, classGroupId, kind, startMin, endMin, minPerWeek } = req.body;
  if (!teacherId) return fail(res, 400, 'teacherId is required');
  const bodyError = validatePeriodRuleBody(req.body);
  if (bodyError) return fail(res, 400, bodyError);
  try {
    const schoolId = await resolveSchoolId(req.user.school);
    const { rows } = await db.query(q.insertPeriodRule, [
      req.user.school,
      schoolId,
      req.schoolYear.schoolYearId,
      teacherId,
      kind === 'teach' ? classGroupId : null,
      kind,
      startMin,
      endMin,
      minPerWeek,
    ]);
    return ok(res, mapPeriodRule(rows[0]), 201);
  } catch (error) {
    return handleError(res, error, 'creating period rule');
  }
};

const updatePeriodRule = async (req, res) => {
  const { ruleId } = req.params;
  try {
    const { rows: existingRows } = await db.query(q.selectPeriodRuleById, [ruleId, req.user.school]);
    if (existingRows.length === 0) return fail(res, 404, 'Rule not found');
    const existing = mapPeriodRule(existingRows[0]);
    const next = { ...existing, ...req.body };
    const bodyError = validatePeriodRuleBody(next);
    if (bodyError) return fail(res, 400, bodyError);
    const { rows } = await db.query(q.updatePeriodRule, [
      next.teacherId,
      next.kind === 'teach' ? next.classGroupId : null,
      next.kind,
      next.startMin,
      next.endMin,
      next.minPerWeek,
      ruleId,
      req.user.school,
    ]);
    return ok(res, mapPeriodRule(rows[0]));
  } catch (error) {
    return handleError(res, error, 'updating period rule');
  }
};

const deletePeriodRule = async (req, res) => {
  try {
    const { rows } = await db.query(q.deletePeriodRule, [req.params.ruleId, req.user.school]);
    if (rows.length === 0) return fail(res, 404, 'Rule not found');
    return ok(res, mapPeriodRule(rows[0]));
  } catch (error) {
    return handleError(res, error, 'deleting period rule');
  }
};

// ─── Must and Prefer rules ───────────────────────────────────────────────
// { ruleId, kind, strength, weight, target: { teacherIds, classGroupIds,
// courseIds, roomIds }, params, source, text }, scoped to the school and
// the school year. Checked the way validateSetup checks a rule.

const RULE_NOT_FOUND = 'Rule not found';
const RULE_FIELDS = ['kind', 'strength', 'weight', 'target', 'params', 'text'];

// The ids of this school year a rule may name.
async function ruleIdsInYear(school, yearId) {
  const [teachers, groups, courses, rooms] = await Promise.all([
    db.query(q.selectTeachersBySchool, [school, yearId]),
    db.query(q.selectClassGroupsBySchool, [school, yearId]),
    db.query(q.selectCoursesBySchool, [school, yearId]),
    db.query(q.selectRoomsBySchool, [school, yearId]),
  ]);
  return {
    teacherIds: new Set(teachers.rows.map((r) => r.planner_teacher_id)),
    classGroupIds: new Set(groups.rows.map((r) => r.class_group_id)),
    courseIds: new Set(courses.rows.map((r) => r.course_id)),
    roomIds: new Set(rooms.rows.map((r) => r.room_id)),
  };
}

// The body as a stored rule, or the plain reason it can't be one.
async function checkedRule(school, yearId, body) {
  const { rule, problem } = plannerRules.readRule(body);
  if (problem) return { problem };
  const refused = plannerRules.ruleProblem(rule, await ruleIdsInYear(school, yearId));
  return refused ? { problem: refused } : { rule };
}

const listRules = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectPlannerRules, [req.user.school, req.schoolYear?.schoolYearId || null]);
    return ok(res, rows.map(plannerRules.mapRule));
  } catch (error) {
    return handleError(res, error, 'fetching planner rules');
  }
};

const createRule = async (req, res) => {
  try {
    const school = req.user.school;
    const yearId = req.schoolYear.schoolYearId;
    const { rule, problem } = await checkedRule(school, yearId, req.body);
    if (problem) return fail(res, 400, problem);
    const schoolId = await resolveSchoolId(school);
    const { rows } = await db.query(q.insertPlannerRule, [
      school, schoolId, yearId, rule.kind, rule.strength, rule.weight,
      JSON.stringify(rule.target), JSON.stringify(rule.params), rule.text,
    ]);
    return ok(res, plannerRules.mapRule(rows[0]), 201);
  } catch (error) {
    return handleError(res, error, 'creating planner rule');
  }
};

// PATCH: the web sends the whole rule; a field left out keeps its value.
const updateRule = async (req, res) => {
  const { ruleId } = req.params;
  if (!isUuid(ruleId)) return fail(res, 404, RULE_NOT_FOUND);
  try {
    const school = req.user.school;
    const yearId = req.schoolYear.schoolYearId;
    const { rows: existingRows } = await db.query(q.selectPlannerRuleById, [ruleId, school, yearId]);
    if (existingRows.length === 0) return fail(res, 404, RULE_NOT_FOUND);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
    if (!body) return fail(res, 400, "That rule can't be read.");
    const merged = { ...plannerRules.mapRule(existingRows[0]) };
    for (const key of RULE_FIELDS) if (body[key] !== undefined) merged[key] = body[key];
    const { rule, problem } = await checkedRule(school, yearId, merged);
    if (problem) return fail(res, 400, problem);
    const { rows } = await db.query(q.updatePlannerRule, [
      rule.kind, rule.strength, rule.weight, JSON.stringify(rule.target), JSON.stringify(rule.params), rule.text,
      ruleId, school, yearId,
    ]);
    if (rows.length === 0) return fail(res, 404, RULE_NOT_FOUND);
    return ok(res, plannerRules.mapRule(rows[0]));
  } catch (error) {
    return handleError(res, error, 'updating planner rule');
  }
};

const deleteRule = async (req, res) => {
  const { ruleId } = req.params;
  if (!isUuid(ruleId)) return fail(res, 404, RULE_NOT_FOUND);
  try {
    const { rows } = await db.query(q.deletePlannerRule, [ruleId, req.user.school, req.schoolYear.schoolYearId]);
    if (rows.length === 0) return fail(res, 404, RULE_NOT_FOUND);
    return ok(res, plannerRules.mapRule(rows[0]));
  } catch (error) {
    return handleError(res, error, 'deleting planner rule');
  }
};

// ─── Generate ────────────────────────────────────────────────────────────

// pg hands DATE columns back as local-midnight Dates; the API sends "YYYY-MM-DD".
const dayString = (value) => {
  if (value == null) return null;
  if (value instanceof Date) return isoDate(value);
  return String(value).slice(0, 10);
};

const mapScheduleSummary = (row) => ({
  scheduleId: row.schedule_id,
  school: row.school,
  name: row.name,
  status: row.status,
  shareToken: row.share_token,
  publishedAt: row.published_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  sourceScheduleId: row.source_schedule_id ?? null,
  hasOwnBellTimes: row.has_bell_times ?? row.bell_times != null,
  goLiveOn: dayString(row.go_live_on),
  goLiveStatus: row.go_live_status ?? null,
  goLiveError: row.go_live_error ?? null,
  effectiveFrom: dayString(row.effective_from),
  effectiveTo: dayString(row.effective_to),
});

const mapSchedule = (row) => ({
  ...mapScheduleSummary(row),
  sessions: row.sessions,
  diagnostics: row.diagnostics,
  configSnapshot: row.config_snapshot,
  bellTimes: row.bell_times ?? null,
});

// Loads the school's planner config and builds the solver input JSON.
async function assembleSolverInput(school, body = {}, yearId = null) {
  const [settingsQ, teachersQ, roomsQ, groupsQ, coursesQ, daysQ, blocksQ, rulesQ, plannerRulesQ] = await Promise.all([
    db.query(q.selectSettings, [school, yearId]),
    db.query(q.selectTeachersBySchool, [school, yearId]),
    db.query(q.selectRoomsBySchool, [school, yearId]),
    db.query(q.selectClassGroupsBySchool, [school, yearId]),
    db.query(q.selectCoursesBySchool, [school, yearId]),
    db.query(q.selectDayTemplatesBySchool, [school, yearId]),
    db.query(q.selectFixedBlocksBySchool, [school, yearId]),
    db.query(q.selectPeriodRulesBySchool, [school, yearId]),
    db.query(q.selectPlannerRules, [school, yearId]),
  ]);
  const settings = settingsQ.rows.length ? mapSettings(settingsQ.rows[0]) : DEFAULT_SETTINGS;
  // JSONB id arrays are not FK-enforced — drop references to deleted rows
  // so a stale pool/block entry can't fail the whole generate call.
  const knownGroupIds = new Set(groupsQ.rows.map((r) => r.class_group_id));
  const knownTeacherIds = new Set(teachersQ.rows.map((r) => r.planner_teacher_id));
  const known = {
    teacherIds: knownTeacherIds,
    classGroupIds: knownGroupIds,
    courseIds: new Set(coursesQ.rows.map((r) => r.course_id)),
    roomIds: new Set(roomsQ.rows.map((r) => r.room_id)),
  };
  // A split group is one group whatever its spelling: the first one seen
  // names it. One course alone runs at the same time as nothing, so it is
  // sent as a plain course (and the old scheduler can still build it).
  const splitKey = (raw) => (typeof raw === 'string' ? raw.trim().toLowerCase() : '');
  const splitNames = new Map();
  const splitSizes = new Map();
  for (const r of coursesQ.rows) {
    const key = splitKey(r.parallel_group);
    if (!key) continue;
    if (!splitNames.has(key)) splitNames.set(key, r.parallel_group.trim());
    splitSizes.set(key, (splitSizes.get(key) || 0) + 1);
  }
  const splitName = (raw) => {
    const key = splitKey(raw);
    return key && splitSizes.get(key) >= 2 ? splitNames.get(key) : null;
  };
  return {
    config: {
      snapMinutes: settings.snapMinutes,
      defaultCourseDurationMinutes: settings.defaultDurationMinutes,
      candidateCount: body.numCandidates ?? 20,
      timeBudgetMs: body.timeBudgetMs ?? 10000,
      seed: body.seed,
    },
    days: daysQ.rows
      .filter((r) => Array.isArray(r.fillable_ranges) && r.fillable_ranges.length > 0)
      .map((r) => ({ day: r.day_of_week, fillableRanges: r.fillable_ranges })),
    fixedBlocks: blocksQ.rows
      .map((r) => ({
        label: r.label,
        day: r.day_of_week,
        startMin: r.start_min,
        endMin: r.end_min,
        classGroupIds: (r.class_group_ids || []).filter((id) => knownGroupIds.has(id)),
        wasScoped: (r.class_group_ids || []).length > 0,
      }))
      // A scoped block whose groups were all deleted must not silently
      // become school-wide — drop it instead.
      .filter((b) => !b.wasScoped || b.classGroupIds.length > 0)
      .map(({ wasScoped, ...block }) => block), // eslint-disable-line no-unused-vars
    teachers: teachersQ.rows.map((r) => ({
      teacherId: r.planner_teacher_id,
      name: r.display_name,
      fullTime: r.is_full_time,
      maxMinutesPerWeek: r.max_weekly_minutes,
      dailySpareMinutes: r.daily_spare_minutes,
      maxDaysPerWeek: r.max_days_per_week,
      maxSparesPerDay: r.max_spares_per_day,
      avoidAdjacentSpares: r.avoid_adjacent_spares === true,
      allowedDays: r.allowed_days,
      excludedWindows: r.excluded_windows,
    })),
    rooms: roomsQ.rows.map((r) => ({ roomId: r.room_id, name: r.name })),
    classGroups: groupsQ.rows.map((r) => ({ classGroupId: r.class_group_id, name: r.name })),
    courses: coursesQ.rows.map((r) => ({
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
    rules: plannerRules.compileRules(plannerRulesQ.rows, {
      known,
      names: plannerRules.namesSetup({
        teachers: teachersQ.rows,
        rooms: roomsQ.rows,
        groups: groupsQ.rows,
        courses: coursesQ.rows,
        days: daysQ.rows,
        blocks: blocksQ.rows,
      }),
      teacherIds: teachersQ.rows.map((r) => r.planner_teacher_id),
      classGroupIds: groupsQ.rows.map((r) => r.class_group_id),
    }),
    pins: Array.isArray(body.pinnedSessions) ? body.pinnedSessions : [],
    // Drop rules whose teacher/class no longer exists (JSONB-era safety net)
    periodRules: rulesQ.rows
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

const ORACLE_MISMATCH_MESSAGE =
  "The scheduler's answer didn't pass our checks, so it isn't shown. Try again, and tell us if it happens again.";

const NEEDS_CPSAT_MESSAGE = "This timetable needs the new scheduler. It isn't switched on yet.";

// Rules, combined lessons and split lessons only the new scheduler (CP-SAT)
// builds; with it switched off, the old one would only refuse them.
const sendNeedsCpsat = (res) => res.status(422).json({ status: 'failed', code: 'NEEDS_CPSAT', message: NEEDS_CPSAT_MESSAGE });

// Each option gets a title for what it is best at, and how many preferences
// it keeps (services/timetable/options; evaluatePreferences is the authority),
// each missed one in the rule's own words.
function namedOptions(input, candidates) {
  const setup = { template: 'school', rules: (input.rules || []).map((r) => ({ id: r.ruleId, text: r.text })) };
  try {
    const names = nameOptions(candidates, null, { input, setup });
    return candidates.map((c, i) => ({
      ...c,
      title: names[i] ? names[i].title : `Option ${i + 1}`,
      metrics: { ...(c.metrics || {}), preferences: preferencesFor(input, null, setup, c.sessions || []) },
    }));
  } catch (err) {
    logger.error({ err }, 'Naming the schedule options failed');
    return candidates.map((c, i) => ({
      ...c,
      title: `Option ${i + 1}`,
      metrics: { ...(c.metrics || {}), preferences: c.metrics?.preferences || { kept: 0, total: 0, missed: [] } },
    }));
  }
}

// Every CP-SAT candidate must pass the validator. Candidates that don't are
// dropped and logged; if none is left, the request fails with 422.
function sendCheckedServiceAnswer(res, input, result) {
  const { kept, dropped } = screenCandidates(input, result.candidates);
  if (dropped.length === 0) return ok(res, { candidates: namedOptions(input, result.candidates), meta: result.meta });

  const codes = [...new Set(dropped.flatMap((d) => d.codes))].sort();
  logger.error(
    { code: 'SOLVER_ORACLE_MISMATCH', codes, dropped, kept: kept.length },
    'CP-SAT candidates failed the validator and were dropped'
  );
  if (kept.length === 0) {
    return res.status(422).json({
      status: 'failed',
      message: ORACLE_MISMATCH_MESSAGE,
      data: {
        phase: 'internal',
        diagnostics: [{ code: 'SOLVER_ORACLE_MISMATCH', message: ORACLE_MISMATCH_MESSAGE, details: { codes } }],
        partial: null,
        meta: result.meta,
      },
    });
  }
  return ok(res, { candidates: namedOptions(input, kept), meta: { ...result.meta, returned: kept.length } });
}

const generateSchedule = async (req, res) => {
  try {
    const body = req.body || {};
    // "Generate variations": seed the solver's warm start from a saved
    // schedule so candidates arrive in seconds instead of a fresh deep search.
    let baseSessions = null;
    if (body.baseScheduleId) {
      const { rows } = await db.query(q.selectScheduleById, [body.baseScheduleId, req.user.school]);
      if (rows.length === 0) return fail(res, 404, 'Base schedule not found');
      baseSessions = rows[0].sessions;
    }

    const input = await assembleSolverInput(req.user.school, body, req.schoolYear?.schoolYearId || null);
    if (baseSessions) input.baseSessions = baseSessions;
    if (input.days.length === 0) {
      return fail(res, 400, 'Set up day templates (school hours) before generating');
    }
    if (input.teachers.length === 0) {
      return fail(res, 400, 'Add at least one teacher before generating');
    }
    if (input.courses.length === 0) {
      return fail(res, 400, 'Add at least one course requirement before generating');
    }
    if (usesNewFeatures(input) && !process.env.SOLVER_URL) return sendNeedsCpsat(res);

    const result = await runSolverInWorker(input);
    if (result.phase === 'busy') {
      res.set('Retry-After', '60');
      return fail(res, 503, BUSY_MESSAGE);
    }
    if (result.phase === 'unavailable') {
      res.set('Retry-After', '180');
      return fail(res, 503, UNAVAILABLE_MESSAGE);
    }
    if (result.ok && result.engine === 'cpsat') {
      return sendCheckedServiceAnswer(res, input, result);
    }
    if (result.ok) {
      return ok(res, { candidates: namedOptions(input, result.candidates), meta: result.meta });
    }
    if (result.phase === 'input' && (result.diagnostics || []).some((d) => d.code === 'NEEDS_CPSAT')) {
      return sendNeedsCpsat(res);
    }
    if (result.phase === 'input') {
      return fail(res, 400, result.diagnostics[0]?.message || 'Invalid planner configuration');
    }
    // CP-SAT says why, as a small set of restrictions: worded with the
    // planner's names. Fixes need the setup form of the planner (Task 13).
    const explanation = explainFailure(input, result);
    return res.status(422).json({
      status: 'failed',
      message: result.diagnostics[0]?.message || 'No valid schedule exists for these constraints',
      data: {
        phase: result.phase,
        diagnostics: result.diagnostics,
        partial: result.partial,
        meta: result.meta,
        ...(explanation ? { explanation } : {}),
      },
    });
  } catch (error) {
    logger.error({ err: error }, 'Error generating schedules');
    return fail(res, 500, 'Error generating schedules');
  }
};

// { causes, fixes: [] } when CP-SAT ran and named a core that could be
// worded; null otherwise (no explanation, an empty core, or an explain error).
function explainFailure(input, result) {
  if (result.engine !== 'cpsat') return null;
  const core = usableCore(result.explanation);
  if (!core) return null;
  try {
    const causes = describeCore(core, { input, n: naming({ input }) });
    return causes.length ? { causes, fixes: [] } : null;
  } catch (err) {
    logger.warn({ err }, 'Wording why nothing fits failed');
    return null;
  }
}

// POST /check-swap {sessions, a, b}: a hand swap of two lessons, checked
// against the planner as it is now. Same answer as the free generator's:
// { tone: 'ok' | 'warn' | 'error', message, sessions }.
const checkSwap = async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const input = await assembleSolverInput(req.user.school, {}, req.schoolYear?.schoolYearId || null);
    return ok(res, checkSwapInput(input, body.sessions, body.a, body.b, naming({ input })));
  } catch (error) {
    if (error instanceof SwapError) return fail(res, error.status, error.message);
    logger.error({ err: error }, 'Error checking a schedule swap');
    return fail(res, 500, 'Error checking the swap');
  }
};

// ─── Schedule drafts ─────────────────────────────────────────────────────

const listSchedules = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectSchedulesBySchool, [req.user.school, req.schoolYear?.schoolYearId || null]);
    return ok(res, rows.map(mapScheduleSummary));
  } catch (error) {
    return handleError(res, error, 'fetching schedules');
  }
};

const getSchedule = async (req, res) => {
  try {
    const { rows } = await db.query(q.selectScheduleById, [req.params.scheduleId, req.user.school]);
    if (rows.length === 0) return fail(res, 404, 'Schedule not found');
    return ok(res, mapSchedule(rows[0]));
  } catch (error) {
    return handleError(res, error, 'fetching schedule');
  }
};

const createSchedule = async (req, res) => {
  const { name, sessions, diagnostics, configSnapshot } = req.body;
  if (!name || !Array.isArray(sessions) || sessions.length === 0) {
    return fail(res, 400, 'name and a non-empty sessions array are required');
  }
  try {
    const schoolId = await resolveSchoolId(req.user.school);
    const { rows } = await db.query(q.insertSchedule, [
      req.user.school,
      schoolId,
      name,
      JSON.stringify(sessions),
      diagnostics ? JSON.stringify(diagnostics) : null,
      configSnapshot ? JSON.stringify(configSnapshot) : null,
      req.schoolYear.schoolYearId,
    ]);
    return ok(res, mapSchedule(rows[0]), 201);
  } catch (error) {
    return handleError(res, error, 'saving schedule draft');
  }
};

const updateSchedule = async (req, res) => {
  const { scheduleId } = req.params;
  const body = req.body;
  try {
    const { rows: existingRows } = await db.query(q.selectScheduleById, [scheduleId, req.user.school]);
    if (existingRows.length === 0) return fail(res, 404, 'Schedule not found');
    const existing = existingRows[0];
    const sessions = body.sessions !== undefined ? body.sessions : existing.sessions;
    if (!Array.isArray(sessions) || sessions.length === 0) {
      return fail(res, 400, 'sessions must be a non-empty array');
    }
    const diagnostics = body.diagnostics !== undefined ? body.diagnostics : existing.diagnostics;
    const { rows } = await db.query(q.updateSchedule, [
      body.name ?? existing.name,
      JSON.stringify(sessions),
      diagnostics ? JSON.stringify(diagnostics) : null,
      scheduleId,
      req.user.school,
    ]);
    return ok(res, mapSchedule(rows[0]));
  } catch (error) {
    return handleError(res, error, 'updating schedule');
  }
};

// Every class a published lesson is for, and their names: the stored list
// for a combined lesson, else the row's own class.
const lessonClassIds = (row) => (Array.isArray(row.class_group_ids) && row.class_group_ids.length > 1
  ? row.class_group_ids
  : [row.class_group_id].filter(Boolean));
const lessonClassNames = (row) => (Array.isArray(row.class_group_names) && row.class_group_names.length > 1
  ? row.class_group_names
  : [row.class_group_name]);
// "Grade 1 and Grade 2" for a combined lesson, else its class.
const lessonClassesText = (row) => listText(lessonClassNames(row));

// In a class view (selectSchoolSessionsByClass, the share link) a combined
// lesson is one row per class: sessionId is that card's, lessonId the
// lesson's. Elsewhere the two are the same.
const mapMaterializedSession = (row) => ({
  sessionId: String(row.session_id),
  lessonId: String(row.lesson_id ?? row.session_id),
  scheduleId: row.schedule_id,
  classGroupId: row.class_group_id,
  classGroupName: row.class_group_name,
  classGroupIds: lessonClassIds(row),
  classGroupNames: lessonClassNames(row),
  courseName: row.course_name,
  plannerTeacherId: row.planner_teacher_id,
  teacherUserId: row.teacher_user_id,
  teacherName: row.teacher_name,
  roomName: row.room_name,
  dayOfWeek: row.day_of_week,
  startMin: row.start_min,
  endMin: row.end_min,
});

// POST /schedules/:scheduleId/publish — see services/schedulePlanner/publishTx.js.
const publishSchedule = async (req, res) => {
  const client = await db.connect();
  try {
    const row = await publishScheduleTx(client, { scheduleId: req.params.scheduleId, school: req.user.school });
    return ok(res, mapSchedule(row));
  } catch (error) {
    if (error instanceof PublishError) return fail(res, error.status, error.message);
    return handleError(res, error, 'publishing schedule');
  } finally {
    client.release();
  }
};

// ─── Copy with new times ─────────────────────────────────────────────────
// Keep a timetable, change its bell times (daylight saving). The rules live
// in services/scheduleRetime; these handlers load the source and save.

const torontoToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

/** A real calendar day as YYYY-MM-DD (not 2026-02-30). */
const isDay = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

/** Why a go-live date can't be used, or null. null itself means "no date". */
const goLiveDateError = (goLiveOn) => {
  if (goLiveOn === null) return null;
  if (!isDay(goLiveOn)) return 'goLiveOn must be a date like 2026-11-02';
  if (goLiveOn < torontoToday()) return 'Pick a go-live date from today onward';
  return null;
};

async function loadRetimeSource(school, scheduleId) {
  const { rows } = await db.query(q.selectScheduleById, [scheduleId, school]);
  const schedule = rows[0];
  if (!schedule) return null;
  const yearId = schedule.school_year_id;
  const [groupsQ, teachersQ, roomsQ, bellTimes] = await Promise.all([
    db.query(q.selectClassGroupsBySchool, [school, yearId]),
    db.query(q.selectTeachersBySchool, [school, yearId]),
    db.query(q.selectRoomsBySchool, [school, yearId]),
    bellTimesOf(db, schedule),
  ]);
  return {
    schedule,
    source: {
      sessions: schedule.sessions || [],
      classGroups: groupsQ.rows.map((r) => ({ classGroupId: r.class_group_id, name: r.name, sortOrder: r.sort_order })),
      teachers: teachersQ.rows.map((r) => ({
        teacherId: r.planner_teacher_id,
        name: r.display_name,
        allowedDays: r.allowed_days,
        excludedWindows: r.excluded_windows,
      })),
      rooms: roomsQ.rows.map((r) => ({ roomId: r.room_id, name: r.name })),
      fixedBlocks: bellTimes.fixedBlocks,
      dayTemplates: bellTimes.dayTemplates,
    },
  };
}

const GO_LIVE_TAKEN = 'Another schedule is already set to go live this year. Remove its go-live date first.';

// GET /schedules/:scheduleId/retime — the bells and rows to edit.
const getRetimeModel = async (req, res) => {
  try {
    const loaded = await loadRetimeSource(req.user.school, req.params.scheduleId);
    if (!loaded) return fail(res, 404, 'Schedule not found');
    return ok(res, { schedule: mapScheduleSummary(loaded.schedule), ...buildRetimeModel(loaded.source) });
  } catch (error) {
    return handleError(res, error, 'loading bell times');
  }
};

// POST /schedules/:scheduleId/retime — { edits, name, goLiveOn, dryRun }.
// dryRun returns the preview (moves + checks) and writes nothing; otherwise
// the same preview is recomputed here and saved as a new draft.
const retimeSchedule = async (req, res) => {
  const { edits = {}, name, goLiveOn = null, dryRun = false } = req.body || {};
  const dateError = goLiveDateError(goLiveOn);
  if (dateError) return fail(res, 400, dateError);
  if (name !== undefined && (typeof name !== 'string' || name.trim().length > 255)) {
    return fail(res, 400, 'name must be text of 255 characters or fewer');
  }
  try {
    const loaded = await loadRetimeSource(req.user.school, req.params.scheduleId);
    if (!loaded) return fail(res, 404, 'Schedule not found');
    let preview;
    try {
      preview = previewRetime(loaded.source, edits);
    } catch (error) {
      if (error instanceof RetimeInputError) return fail(res, 400, error.message);
      throw error;
    }
    if (dryRun) return ok(res, summarizePreview(preview));

    const schoolId = await resolveSchoolId(req.user.school);
    const { rows } = await db.query(q.insertRetimedSchedule, [
      req.user.school,
      schoolId,
      name?.trim() || `${loaded.schedule.name} (new times)`,
      JSON.stringify(preview.sessions),
      JSON.stringify(preview.bellTimes),
      loaded.schedule.schedule_id,
      goLiveOn,
      loaded.schedule.school_year_id,
    ]);
    return ok(res, { schedule: mapSchedule(rows[0]), preview: summarizePreview(preview) }, 201);
  } catch (error) {
    if (error.code === UNIQUE_VIOLATION) return fail(res, 409, GO_LIVE_TAKEN);
    return handleError(res, error, 'copying schedule with new times');
  }
};

// PUT /schedules/:scheduleId/go-live — { goLiveOn: 'YYYY-MM-DD' | null }.
// Sets, moves, retries (same date again) or removes a draft's go-live date.
const setScheduleGoLive = async (req, res) => {
  const { goLiveOn = null } = req.body || {};
  const dateError = goLiveDateError(goLiveOn);
  if (dateError) return fail(res, 400, dateError);
  try {
    const { rows: existing } = await db.query(q.selectScheduleById, [req.params.scheduleId, req.user.school]);
    if (existing.length === 0) return fail(res, 404, 'Schedule not found');
    if (existing[0].status === 'published') return fail(res, 409, 'This schedule is already live');
    const { rows } = await db.query(q.setScheduleGoLive, [req.params.scheduleId, req.user.school, goLiveOn]);
    if (rows.length === 0) return fail(res, 409, 'This schedule is already live');
    return ok(res, mapScheduleSummary(rows[0]));
  } catch (error) {
    if (error.code === UNIQUE_VIOLATION) return fail(res, 409, GO_LIVE_TAKEN);
    return handleError(res, error, 'setting go-live date');
  }
};


// GET /schedules/:scheduleId/pdf?classGroupId=&teacherId=&view=class|teacher|day&format=pdf|png|docx
// teacherId narrows the teacher view to a single staff member; without it the
// teacher view renders every teacher, one page each. The route keeps its /pdf
// name for existing links; `format` picks PDF (default), PNG or Word.
const getSchedulePdf = async (req, res) => {
  const { scheduleId } = req.params;
  const { classGroupId, teacherId, view, format } = req.query;
  const school = req.user.school;
  try {
    const { rows: scheduleRows } = await db.query(q.selectScheduleById, [scheduleId, school]);
    if (scheduleRows.length === 0) return fail(res, 404, 'Schedule not found');
    const schedule = scheduleRows[0];
    const sessions = schedule.sessions || [];
    if (sessions.length === 0) return fail(res, 400, 'Schedule has no sessions');

    const yearId = req.schoolYear?.schoolYearId || null;
    const [teachersQ, groupsQ, roomsQ, daysQ, schoolQ] = await Promise.all([
      db.query(q.selectTeachersBySchool, [school, yearId]),
      db.query(q.selectClassGroupsBySchool, [school, yearId]),
      db.query(q.selectRoomsBySchool, [school, yearId]),
      db.query(q.selectDayTemplatesBySchool, [school, yearId]),
      db.query('SELECT name FROM schools WHERE school_code = $1', [school]),
    ]);
    // Vertical time window: from day templates when set, else from sessions.
    const allRanges = daysQ.rows.flatMap((r) => r.fillable_ranges || []);
    const rangeStartMin = allRanges.length
      ? Math.min(...allRanges.map((r) => r.startMin))
      : Math.min(...sessions.map((s) => s.startMin));
    const rangeEndMin = allRanges.length
      ? Math.max(...allRanges.map((r) => r.endMin))
      : Math.max(...sessions.map((s) => s.endMin));

    // The pages come from the lessons and these names alone
    // (services/scheduleExport scheduleDoc), the same as the free
    // timetable generator's downloads. Classes keep their grade order for
    // the by-day view; class and teacher pages are sorted by name.
    const args = {
      sessions,
      names: {
        groups: groupsQ.rows.map((r) => ({ id: r.class_group_id, name: r.name })),
        people: teachersQ.rows.map((r) => ({ id: r.planner_teacher_id, name: r.display_name })),
        places: roomsQ.rows.map((r) => ({ id: r.room_id, name: r.name })),
        // A lesson lands on the classes the schedule saved for it
        // (classGroupIds), never on those its course has today: a course
        // combined later doesn't move an older schedule's lessons.
      },
      view: view === 'teacher' || view === 'day' ? view : 'class',
      filter: { classGroupId, teacherId },
      title: schedule.name,
      schoolName: schoolQ.rows[0]?.name || school,
      range: { startMin: rangeStartMin, endMin: rangeEndMin },
    };
    if (format === undefined || format === 'pdf') {
      return sendFile(res, pdfFile(await renderSchedulePdf(args), schedule.name));
    }
    return await sendScheduleExport(res, scheduleDoc(args), format, schedule.name);
  } catch (error) {
    if (error instanceof ScheduleExportError) return fail(res, error.status, error.message);
    return handleError(res, error, 'exporting schedule');
  }
};

// ─── Teacher-facing surfaces ─────────────────────────────────────────────
// Everything below is readable by any verified user, so it reads only the
// published snapshot tables — never the admin-gated planner config.

const mapSnapshotBlock = (row) => ({
  fixedBlockId: row.snapshot_block_id,
  classGroupIds: row.class_group_ids || [],
  label: row.label,
  dayOfWeek: row.day_of_week,
  startMin: row.start_min,
  endMin: row.end_min,
});

/** yyyy-mm-dd in server-local time (school calendar dates are date-only). */
const isoDate = (d) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** ISO weekday, Monday = 1 … Sunday = 7. */
const isoDay = (d) => (d.getDay() === 0 ? 7 : d.getDay());

/** Monday of the week containing `date`. */
const mondayOf = (date) => {
  const d = new Date(date);
  d.setDate(d.getDate() - (isoDay(d) - 1));
  return d;
};

// School-closed events (holidays, PA days) overlapping a date range. Without
// this a teacher sees Monday's timetable on a PA day.
const selectClosures = async (school, yearId, from, to) => {
  const { rows } = await db.query(calendarQ.selectEventsBySchoolAndRange, [
    school, from, to, yearId,
  ]);
  return rows
    .filter((r) => r.is_school_closed)
    .map((r) => ({
      title: r.title,
      category: r.category,
      startDate: isoDate(new Date(r.start_date)),
      endDate: isoDate(new Date(r.end_date || r.start_date)),
    }));
};

/** Every individual closed date across a set of (possibly multi-day) closures. */
const expandClosureDates = (closures) => {
  const dates = new Set();
  for (const c of closures) {
    const cursor = new Date(`${c.startDate}T00:00:00`);
    const end = new Date(`${c.endDate}T00:00:00`);
    while (cursor <= end) {
      dates.add(isoDate(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }
  }
  return dates;
};

/**
 * The published timetable plus the breaks, day bounds and closures needed to
 * render a real day. `mine` narrows sessions to the caller; otherwise every
 * session in the school is returned (admin whole-school view).
 */
const sendPublishedSchedule = async (req, res, { mine }) => {
  try {
    const school = req.user.school;
    const yearId = req.schoolYear?.schoolYearId || null;
    const monday = mondayOf(new Date());
    const sunday = new Date(monday);
    sunday.setDate(sunday.getDate() + 6);

    const [sessionsQ, blocksQ, daysQ, publishedQ, closures] = await Promise.all([
      mine
        ? db.query(q.selectMySessions, [req.user.userId, school, yearId])
        // The class views show a combined lesson on each of its classes.
        : db.query(q.selectSchoolSessionsByClass, [school, yearId]),
      db.query(q.selectMyFixedBlocks, [school, yearId]),
      db.query(q.selectDayTemplatesBySchool, [school, yearId]),
      db.query(q.selectPublishedSchedule, [school, yearId]),
      selectClosures(school, yearId, isoDate(monday), isoDate(sunday)),
    ]);

    const published = publishedQ.rows[0] || null;
    return ok(res, {
      sessions: sessionsQ.rows.map(mapMaterializedSession),
      fixedBlocks: blocksQ.rows.map(mapSnapshotBlock),
      dayTemplates: daysQ.rows.map(mapDayTemplate),
      schedule: published
        ? {
            scheduleId: published.schedule_id,
            name: published.name,
            publishedAt: published.published_at,
            effectiveFrom: published.effective_from,
          }
        : null,
      weekStart: isoDate(monday),
      closures,
    });
  } catch (error) {
    return handleError(res, error, mine ? 'fetching my schedule' : 'fetching school schedule');
  }
};

// GET /my-schedule — the published timetable filtered to the caller.
const getMySchedule = (req, res) => sendPublishedSchedule(req, res, { mine: true });

// GET /school-schedule (admin) — every teacher's sessions in the published timetable.
const getSchoolSchedule = (req, res) => sendPublishedSchedule(req, res, { mine: false });

/** Shared page-builder input for one teacher's week. */
const teacherPdfPage = (sessions) => {
  const days = [...new Set(sessions.map((s) => s.day_of_week))].sort((a, b) => a - b);
  return {
    title: sessions[0].teacher_name,
    columns: days.map((day) => ({
      label: DAY_LABELS[day - 1],
      sessions: sessions
        .filter((s) => s.day_of_week === day)
        .map((s) => ({
          startMin: s.start_min,
          endMin: s.end_min,
          primaryLabel: s.course_name,
          secondaryLabel: lessonClassesText(s),
          roomName: s.room_name,
        })),
    })),
  };
};

// GET /my-schedule/pdf?format=pdf|png|docx — the caller's own week, same template as admin Print.
const getMySchedulePdf = async (req, res) => {
  try {
    const school = req.user.school;
    const yearId = req.schoolYear?.schoolYearId || null;
    const [sessionsQ, daysQ, schoolQ, publishedQ] = await Promise.all([
      db.query(q.selectMySessions, [req.user.userId, school, yearId]),
      db.query(q.selectDayTemplatesBySchool, [school, yearId]),
      db.query('SELECT name FROM schools WHERE school_code = $1', [school]),
      db.query(q.selectPublishedSchedule, [school, yearId]),
    ]);
    const sessions = sessionsQ.rows;
    if (sessions.length === 0) {
      return fail(res, 404, 'You have no sessions in the published schedule');
    }

    const allRanges = daysQ.rows.flatMap((r) => r.fillable_ranges || []);
    const rangeStartMin = allRanges.length
      ? Math.min(...allRanges.map((r) => r.startMin))
      : Math.min(...sessions.map((s) => s.start_min));
    const rangeEndMin = allRanges.length
      ? Math.max(...allRanges.map((r) => r.endMin))
      : Math.max(...sessions.map((s) => s.end_min));

    return await sendScheduleExport(
      res,
      {
        schoolName: schoolQ.rows[0]?.name || school,
        scheduleName: publishedQ.rows[0]?.name || 'Schedule',
        pages: [teacherPdfPage(sessions)],
        rangeStartMin,
        rangeEndMin,
      },
      req.query.format,
      `${sessions[0].teacher_name}_schedule`
    );
  } catch (error) {
    return handleError(res, error, 'exporting my schedule');
  }
};

const ICS_DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

const icsEscape = (v) => String(v || '').replace(/([\;,])/g, '\\$1').replace(/\n/g, '\\n');

/** Floating local date-time (`YYYYMMDDTHHMMSS`) — no timezone, so a period
 *  stays at its wall-clock time in whatever calendar app imports it. */
const icsLocal = (date, minutes) => {
  const pad = (n) => String(n).padStart(2, '0');
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}T${pad(h)}${pad(m)}00`;
};

/** First date on or after `from` that falls on ISO weekday `day`. */
const firstOnOrAfter = (from, day) => {
  const d = new Date(from);
  d.setDate(d.getDate() + ((day - isoDay(d) + 7) % 7));
  return d;
};

// GET /my-schedule/ics — the caller's week as recurring calendar events,
// bounded by the school year and with closed days excluded.
const getMyScheduleIcs = async (req, res) => {
  try {
    const school = req.user.school;
    const yearId = req.schoolYear?.schoolYearId || null;
    const [sessionsQ, publishedQ, pendingQ, yearQ] = await Promise.all([
      db.query(q.selectMySessions, [req.user.userId, school, yearId]),
      db.query(q.selectPublishedSchedule, [school, yearId]),
      db.query(q.selectPendingGoLive, [school, yearId]),
      yearId
        ? db.query(
            'SELECT label, start_date, end_date FROM school_years WHERE school_year_id = $1',
            [yearId]
          )
        : db.query(
            'SELECT label, start_date, end_date FROM school_years WHERE school = $1 AND is_active LIMIT 1',
            [school]
          ),
    ]);
    const sessions = sessionsQ.rows;
    if (sessions.length === 0) {
      return fail(res, 404, 'You have no sessions in the published schedule');
    }
    const year = yearQ.rows[0];
    if (!year) {
      return fail(res, 400, 'No school year is configured, so the recurrence cannot be bounded');
    }

    // Bound the recurrence by when this schedule is live: from the day it went
    // live (winter bell times start mid-year), to the day before a draft is
    // set to replace it.
    const localDay = (ymd) => {
      const [y, m, d] = ymd.split('-').map(Number);
      return new Date(y, m - 1, d);
    };
    const yearStart = new Date(year.start_date);
    const yearEnd = new Date(year.end_date);
    const published = publishedQ.rows[0];
    const liveFrom = published?.replaced_another ? published.effective_from : null;
    if (liveFrom && localDay(liveFrom) > yearStart) yearStart.setTime(localDay(liveFrom).getTime());
    const replacedOn = pendingQ.rows[0]?.go_live_on;
    if (replacedOn) {
      const lastDay = localDay(replacedOn);
      lastDay.setDate(lastDay.getDate() - 1);
      if (lastDay < yearEnd) yearEnd.setTime(lastDay.getTime());
    }
    const closedDates = expandClosureDates(
      await selectClosures(school, yearId, isoDate(yearStart), isoDate(yearEnd))
    );
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//School Mule//Schedule//EN',
      'CALSCALE:GREGORIAN',
      `X-WR-CALNAME:${icsEscape(`My Schedule ${year.label}`)}`,
    ];

    for (const s of sessions) {
      const first = firstOnOrAfter(yearStart, s.day_of_week);
      if (first > yearEnd) continue;

      // One EXDATE per closed day that would otherwise land on this period.
      const exdates = [];
      const cursor = new Date(first);
      while (cursor <= yearEnd) {
        if (closedDates.has(isoDate(cursor))) exdates.push(icsLocal(cursor, s.start_min));
        cursor.setDate(cursor.getDate() + 7);
      }

      lines.push(
        'BEGIN:VEVENT',
        `UID:${s.session_id}@schoolmule`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${icsLocal(first, s.start_min)}`,
        `DTEND:${icsLocal(first, s.end_min)}`,
        `RRULE:FREQ=WEEKLY;BYDAY=${ICS_DAYS[s.day_of_week - 1]};UNTIL=${icsLocal(yearEnd, 1439)}`,
        `SUMMARY:${icsEscape(`${s.course_name} · ${lessonClassesText(s)}`)}`
      );
      if (exdates.length) lines.push(`EXDATE:${exdates.join(',')}`);
      if (s.room_name) lines.push(`LOCATION:${icsEscape(s.room_name)}`);
      lines.push('END:VEVENT');
    }
    lines.push('END:VCALENDAR');

    res.set('Content-Type', 'text/calendar; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="my-schedule.ics"');
    return res.send(`${lines.join('\r\n')}\r\n`);
  } catch (error) {
    return handleError(res, error, 'exporting my schedule calendar');
  }
};

const deleteSchedule = async (req, res) => {
  try {
    const { rows } = await db.query(q.deleteSchedule, [req.params.scheduleId, req.user.school]);
    if (rows.length === 0) return fail(res, 404, 'Schedule not found');
    return ok(res, mapScheduleSummary(rows[0]));
  } catch (error) {
    return handleError(res, error, 'deleting schedule');
  }
};

module.exports = {
  getSettings,
  updateSettings,
  listTeachers,
  createTeacher,
  updateTeacher,
  deleteTeacher,
  listRooms,
  createRoom,
  updateRoom,
  deleteRoom,
  listClassGroups,
  createClassGroup,
  updateClassGroup,
  deleteClassGroup,
  createCourse,
  updateCourse,
  deleteCourse,
  listDayTemplates,
  replaceDayTemplates,
  listFixedBlocks,
  createFixedBlock,
  updateFixedBlock,
  deleteFixedBlock,
  getConfig,
  listPeriodRules,
  createPeriodRule,
  updatePeriodRule,
  deletePeriodRule,
  listRules,
  createRule,
  updateRule,
  deleteRule,
  generateSchedule,
  checkSwap,
  listSchedules,
  getSchedule,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  publishSchedule,
  getRetimeModel,
  retimeSchedule,
  setScheduleGoLive,
  getMySchedule,
  getSchoolSchedule,
  getMySchedulePdf,
  getMyScheduleIcs,
  getSchedulePdf,
  mapMaterializedSession,
};
