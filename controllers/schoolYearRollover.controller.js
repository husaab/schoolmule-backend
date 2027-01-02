const db = require('../config/database');
const logger = require('../logger');
const rolloverQueries = require('../queries/schoolYearRollover.queries');
const schoolYearQueries = require('../queries/schoolYear.queries');
const commentBankQueries = require('../queries/commentBank.queries');
const { readCustomFields } = require('../services/customFields/values');

const { GRADE_CODES, nextGrade } = require('../utils/gradeRank');
const secondary = require('../services/secondary/settings');
const { applyRecipe } = require('../services/secondary/recipe');

const previewRollover = async (req, res, next) => {
  try {
    let sourceYearId = req.query.sourceYearId || null;
    if (!sourceYearId) {
      const active = await db.query(schoolYearQueries.selectActiveYearBySchool, [req.user.school]);
      sourceYearId = active.rows[0]?.school_year_id;
    }
    if (!sourceYearId) {
      return res.status(400).json({ status: 'failed', message: 'No source year to roll over from' });
    }
    const yearRow = await db.query(schoolYearQueries.selectYearById, [sourceYearId]);
    if (yearRow.rows.length === 0 || yearRow.rows[0].school !== req.user.school) {
      return res.status(404).json({ status: 'failed', message: 'Source year not found' });
    }

    const students = await db.query(rolloverQueries.selectSourceStudents, [req.user.school, sourceYearId]);
    const classes = await db.query(rolloverQueries.selectSourceClasses, [req.user.school, sourceYearId]);
    const terms = await db.query(
      'SELECT name, start_date, end_date, high_school FROM terms WHERE school_year_id = $1 ORDER BY start_date', [sourceYearId]);

    // A student in the school's top grade graduates: Grade 8, unless it has
    // high school grades.
    const settings = await secondary.settingsOf(req.user.school);
    const topGrade = secondary.topGradeOf(settings);

    const plusYear = (d) => {
      const dt = new Date(d);
      dt.setFullYear(dt.getFullYear() + 1);
      return dt.toISOString().slice(0, 10);
    };

    return res.status(200).json({
      status: 'success',
      data: {
        sourceYear: { schoolYearId: yearRow.rows[0].school_year_id, label: yearRow.rows[0].label },
        students: students.rows.map((s) => ({
          studentId: s.student_id,
          name: s.name,
          grade: s.grade,
          proposedGrade: nextGrade(s.grade, topGrade),
          isGraduating: GRADE_CODES.includes(s.grade) && nextGrade(s.grade, topGrade) === null,
        })),
        grades: secondary.gradesOf(settings),
        classes: classes.rows.map((c) => ({
          classId: c.class_id, grade: c.grade, subject: c.subject,
          teacherName: c.teacher_name, termName: c.term_name,
        })),
        terms: terms.rows.map((t) => ({
          name: t.name, startDate: t.start_date, endDate: t.end_date,
          proposedStartDate: plusYear(t.start_date), proposedEndDate: plusYear(t.end_date), highSchool: t.high_school,
        })),
      },
    });
  } catch (error) { next(error); }
};

const executeRollover = async (req, res, next) => {
  const client = await db.connect();
  try {
    const targetYearId = req.params.id;
    const { students = { mode: 'skip' }, classes = { mode: 'skip' }, terms = [],
            copyPlanner = false, copyCalendar = false } = req.body;

    const target = await client.query(schoolYearQueries.selectYearById, [targetYearId]);
    if (target.rows.length === 0 || target.rows[0].school !== req.user.school) {
      return res.status(404).json({ status: 'failed', message: 'Target year not found' });
    }
    const targetYear = target.rows[0];
    const sourceYearId = targetYear.created_from_year_id;
    if (!sourceYearId && (students.mode === 'rollover' || classes.mode === 'duplicate' || copyPlanner || copyCalendar)) {
      return res.status(400).json({ status: 'failed', message: 'This year has no source year to copy from' });
    }

    await client.query('BEGIN');
    const summary = {
      termsCreated: 0, studentsRolled: 0, studentsGraduated: 0,
      classesCreated: 0, plannerCopied: false, calendarEventsCopied: 0,
    };

    // 1. Terms — needed first so duplicated classes can attach by term name.
    const termIdByName = {};
    const { rows: sourceTerms } = sourceYearId
      ? await client.query('SELECT name FROM terms WHERE school_year_id = $1 AND high_school', [sourceYearId]) : { rows: [] };
    const ofHighSchool = (t) => t.highSchool ?? sourceTerms.some((s) => s.name === t.name);
    for (const t of terms) {
      const { rows } = await client.query(rolloverQueries.insertTermForYear, [
        req.user.school, targetYear.school_id, t.name, t.startDate, t.endDate,
        targetYear.label, targetYearId, ofHighSchool(t),
      ]);
      termIdByName[rows[0].name] = rows[0].term_id;
      summary.termsCreated += 1;
    }

    // 2. Students.
    if (students.mode === 'rollover') {
      const exclude = new Set(students.excludeStudentIds || []);
      const overrides = students.gradeOverrides || {};
      const settings = await secondary.settingsOf(req.user.school, client);
      const topGrade = secondary.topGradeOf(settings);
      const grades = secondary.gradesOf(settings);
      const unknown = Object.values(overrides).find((g) => g && !grades.includes(String(g)));
      if (unknown) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'failed', message: secondary.gradeProblem(settings, unknown) || `"${unknown}" isn't one of your school's grades.`,
        });
      }
      const already = await client.query(rolloverQueries.selectAlreadyRolled, [targetYearId]);
      const alreadyRolled = new Set(already.rows.map((r) => r.previous_student_id));
      const source = await client.query(rolloverQueries.selectSourceStudents, [req.user.school, sourceYearId]);
      const homerooms = await client.query(rolloverQueries.selectSourceHomeroomByGrade, [req.user.school, sourceYearId]);
      const homeroomByGrade = Object.fromEntries(homerooms.rows.map((r) => [r.grade, r.homeroom_teacher_id]));

      for (const s of source.rows) {
        if (exclude.has(s.student_id) || alreadyRolled.has(s.student_id)) continue;
        const override = overrides[s.student_id];
        const newGrade = override || nextGrade(s.grade, topGrade);
        if (newGrade === null) { summary.studentsGraduated += 1; continue; }
        const inserted = await client.query(rolloverQueries.insertRolledStudent, [
          s.name, homeroomByGrade[newGrade] ?? null, newGrade, s.oen, req.user.school,
          s.mother_name, s.mother_email, s.mother_number,
          s.father_name, s.father_email, s.father_number, s.emergency_contact,
          targetYearId, s.student_id, s.student_email,
          s.avatar == null ? null : JSON.stringify(s.avatar),
          s.gender ?? null,
          // Custom fields are facts about the child, so they follow them into
          // the new year (the school's field list is not per year).
          JSON.stringify(readCustomFields(s.custom_fields)),
        ]);
        await client.query(rolloverQueries.copyParentLinks, [inserted.rows[0].student_id, s.student_id]);
        await client.query(rolloverQueries.copyGuardianRemovals, [inserted.rows[0].student_id, s.student_id]);
        await client.query(rolloverQueries.copyStudentAccountLink, [
          inserted.rows[0].student_id, s.student_id, targetYearId, req.user.userId,
        ]);
        summary.studentsRolled += 1;
      }
    }

    // 3. Classes — duplicated with empty rosters and no assessments.
    if (classes.mode === 'duplicate') {
      const exclude = new Set(classes.excludeClassIds || []);
      const byStart = [...terms].sort((a, b) => String(a.startDate).localeCompare(String(b.startDate)));
      const firstTermName = (byStart.find(ofHighSchool) ?? byStart[0])?.name ?? null;
      const source = await client.query(rolloverQueries.selectSourceClasses, [req.user.school, sourceYearId]);
      for (const c of source.rows) {
        if (exclude.has(c.class_id)) continue;
        // A course that runs all year starts the new one in its first term.
        const wanted = c.course_span === 'full_year' ? firstTermName : c.term_name;
        const termId = wanted && termIdByName[wanted] ? termIdByName[wanted] : null;
        const termName = termId ? wanted : null;
        const { rows } = await client.query(rolloverQueries.insertRolledClass, [
          req.user.school, c.grade, c.subject, c.teacher_name, c.teacher_id,
          termId, termName, targetYearId,
          c.banner_key, c.banner_path, c.icon_key, c.color,
          c.accept_late, c.email_new_posts, c.show_class_average,
          c.on_report_card ?? true, c.report_teacher_name ?? null,
          c.progress_comments_only ?? false, c.progress_goals ?? null,
          c.course_id ?? null, c.course_span ?? null,
        ]);
        if (c.course_id) {
          const { rows: [k] } = await client.query('SELECT code, recipe FROM courses WHERE course_id = $1', [c.course_id]);
          await applyRecipe(client, rows[0].class_id, k.recipe, { code: k.code });
        }
        await client.query(rolloverQueries.copyClassTeachers, [rows[0].class_id, c.class_id]);
        await client.query(commentBankQueries.copyCommentBank, [rows[0].class_id, c.class_id, req.user.userId]);
        summary.classesCreated += 1;
      }
    }

    // 4. Planner config (not generated schedules, not courses).
    if (copyPlanner) {
      await client.query(rolloverQueries.copyPlannerSettings, [req.user.school, targetYearId, sourceYearId]);
      await client.query(rolloverQueries.copyPlannerTeachers, [req.user.school, targetYearId, sourceYearId]);
      await client.query(rolloverQueries.copyPlannerRooms, [req.user.school, targetYearId, sourceYearId]);
      await client.query(rolloverQueries.copyPlannerDayTemplates, [req.user.school, targetYearId, sourceYearId]);

      // class groups need an id map so fixed blocks can be remapped
      const groups = await client.query(rolloverQueries.selectPlannerClassGroups, [req.user.school, sourceYearId]);
      const groupIdMap = {};
      for (const g of groups.rows) {
        const { rows } = await client.query(rolloverQueries.insertPlannerClassGroup, [
          g.school, g.school_id, g.name, g.grade, g.sort_order, targetYearId,
        ]);
        groupIdMap[g.class_group_id] = rows[0].class_group_id;
      }
      const blocks = await client.query(rolloverQueries.selectPlannerFixedBlocks, [req.user.school, sourceYearId]);
      for (const b of blocks.rows) {
        const remapped = Array.isArray(b.class_group_ids)
          ? b.class_group_ids.map((id) => groupIdMap[id]).filter(Boolean)
          : b.class_group_ids;
        await client.query(rolloverQueries.insertPlannerFixedBlock, [
          b.school, b.school_id, b.label, b.day_of_week, b.start_min, b.end_min,
          JSON.stringify(remapped), targetYearId,
        ]);
      }
      summary.plannerCopied = true;
    }

    // 5. Calendar events, shifted +1 year.
    if (copyCalendar) {
      const { rowCount } = await client.query(rolloverQueries.copyCalendarEvents,
        [req.user.school, targetYearId, sourceYearId]);
      summary.calendarEventsCopied = rowCount;
    }

    await client.query('COMMIT');
    return res.status(200).json({ status: 'success', data: summary });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error({ err: error }, 'Rollover failed, rolled back');
    next(error);
  } finally {
    client.release();
  }
};

module.exports = { previewRollover, executeRollover };
