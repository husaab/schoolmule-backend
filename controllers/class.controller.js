// controllers/class.controller.js

const db = require("../config/database");
const classQueries = require("../queries/class.queries");
const statsExclusionQueries = require("../queries/classStatsExclusions.queries");
const commentBankQueries = require("../queries/commentBank.queries");
const bulkQueries = require("../queries/bulk.queries");
const studentQueries = require("../queries/student.queries");
const logger = require("../logger");
const { v4: uuidv4 } = require("uuid");
const { identityOf, optionsOf } = require("../services/classroom/classView");
const { copyAttachments, copyQuizContent } = require("../services/classroom/classworkItems");
const { removeObjects } = require("../utils/attachmentUpload");
const { canAny } = require("../services/access/access");
const { withPhotoUrls } = require("../services/profile/photos");
// Only teaching staff (a teacher, or an admin with "Also teaches" on) can be
// given a class to lead or co-teach: the class guard proves the caller may
// change the class, and this proves the person named teaches at its school.
const { isTeachingStaffOfSchool } = require("../services/access/teaching");
const { insertClass, enrollGrade } = require("../services/classes/insertClass");
const { assertGrade, SecondaryError } = require("../services/secondary/settings");
const { courseForClass, readSpan, linkCourse, changeCourse, followTerm, assertMayMoveTo } = require("../services/secondary/classCourse");
const { applyRecipe, answeredRule } = require("../services/secondary/recipe");

// RBAC. Class lists (names, grades, teachers) show the whole school to every
// area that works across classes; anyone else sees the classes they teach.
// What is inside a class (gradebook, roster) is guarded per class in
// routes/class.routes.js. Managing classes they don't teach (or giving a
// class to another teacher) is classes.manage, or classes.all.
const CLASS_LIST_KEYS = [
  "classes.all", "classes.manage", "attendance.classes", "report_cards", "students",
  "users", "messages.all", "announcements.school", "scheduling",
];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === "string" && UUID_RE.test(value);
const TEACHER_NOT_FOUND = { status: "failed", message: "Teacher not found" };

const seesAllClasses = (req) => canAny(req, ...CLASS_LIST_KEYS);
const managesClasses = (req) => canAny(req, "classes.manage", "classes.all");
const teaches = (userId, c, atMap) =>
  c.teacher_id === userId || (atMap[c.class_id] || []).some((t) => t.teacherId === userId);
const visibleClasses = (req, rows, atMap) => rows
  .filter((c) => String(c.school) === String(req.user.school))
  .filter((c) => seesAllClasses(req) || teaches(req.user.userId, c, atMap));
const NOT_YOURS = {
  status: "failed",
  message: "Only someone who manages classes can give a class to another teacher",
};

// ── Shared helper: fetch additional teachers for a single class ──
const fetchAdditionalTeachers = async (classId) => {
  const { rows } = await db.query(
    classQueries.selectAdditionalTeachersByClassId,
    [classId]
  );
  return rows.map((t) => ({
    teacherId: t.teacher_id,
    fullName:  `${t.first_name} ${t.last_name}`,
    email:     t.email,
    addedAt:   t.created_at,
  }));
};

// ── Shared helper: batch-fetch additional teachers for multiple classes ──
const batchFetchAdditionalTeachers = async (classIds) => {
  if (classIds.length === 0) return {};
  const { rows } = await db.query(
    classQueries.selectAdditionalTeachersByClassIds,
    [classIds]
  );
  const map = {};
  for (const t of rows) {
    if (!map[t.class_id]) map[t.class_id] = [];
    map[t.class_id].push({
      teacherId: t.teacher_id,
      fullName:  `${t.first_name} ${t.last_name}`,
      email:     t.email,
      addedAt:   t.created_at,
    });
  }
  return map;
};

// ── Shared helper: map a class row to camelCase response ──
const mapClassRow = (c, additionalTeachers = []) => ({
  classId:        c.class_id,
  school:         c.school,
  grade:          c.grade,
  subject:        c.subject,
  teacherName:    c.teacher_name,
  teacherId:      c.teacher_id,
  termId:         c.term_id,
  termName:       c.term_name,
  createdAt:      c.created_at,
  lastModifiedAt: c.last_modified_at,
  additionalTeachers,
  identity:       identityOf(c),
  options:        optionsOf(c),
  archivedAt:     c.archived_at ?? null,
  course:         c.course ?? null,
});

//
// 1) GET /classes?school={school}
//    → List all classes for a given school
//
const getAllClasses = async (req, res) => {
  const requestedSchool = req.user.school;
  const schoolYearId = req.schoolYear?.schoolYearId || null;

  try {
    const { rows } = await db.query(
      classQueries.selectClassesBySchool,
      [requestedSchool, schoolYearId]
    );

    const classIds = rows.map((c) => c.class_id);
    const atMap = await batchFetchAdditionalTeachers(classIds);

    logger.info(`All classes fetched successfully for school="${requestedSchool}"`);
    return res.status(200).json({
      status: "success",
      data: visibleClasses(req, rows, atMap).map((c) => mapClassRow(c, atMap[c.class_id] || [])),
    });
  } catch (error) {
    logger.error(error);
    return res
      .status(500)
      .json({ status: "failed", message: "Error fetching classes" });
  }
};

//
// 2) GET /classes/:id
//    → Fetch one class by ID
//
const getClassById = async (req, res) => {
  const { id } = req.params;

  // Validate UUID format
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(id)) {
    return res
      .status(400)
      .json({ status: "error", message: `Invalid class ID format` });
  }

  try {
    const { rows } = await db.query(classQueries.selectClassById, [id]);
    if (rows.length === 0) {
      return res
        .status(404)
        .json({ status: "failed", message: `Class with id ${id} not found` });
    }

    const c = rows[0];
    const additionalTeachers = await fetchAdditionalTeachers(id);
    return res.status(200).json({
      status: "success",
      data: mapClassRow(c, additionalTeachers),
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error fetching class" });
  }
};

//
// 3) GET /classes/grade/:grade?school={school}
//    → List all classes by grade within a school
//
const getClassesByGrade = async (req, res) => {
  const { grade } = req.params;
  const requestedSchool = req.user.school;
  const schoolYearId = req.schoolYear?.schoolYearId || null;

  if (!grade) {
    return res.status(400).json({
      status: "failed",
      message: "Missing required path parameter: grade",
    });
  }

  try {
    const gradeInt = parseInt(grade, 10);
    const { rows } = await db.query(
      classQueries.selectClassesByGrade,
      [requestedSchool, gradeInt, schoolYearId]
    );

    const classIds = rows.map((c) => c.class_id);
    const atMap = await batchFetchAdditionalTeachers(classIds);

    logger.info(
      `Classes fetched successfully for school="${requestedSchool}", grade=${gradeInt}`
    );
    return res.status(200).json({
      status: "success",
      data: visibleClasses(req, rows, atMap).map((c) => mapClassRow(c, atMap[c.class_id] || [])),
    });
  } catch (error) {
    logger.error(error);
    return res
      .status(500)
      .json({ status: "failed", message: "Error fetching classes by grade" });
  }
};

//
// 4) GET /classes/teacher/:teacherName
//    → List all classes for a given teacher name
//
const getClassesByTeacher = async (req, res) => {
  const { teacherName } = req.params;
  if (!teacherName) {
    return res.status(400).json({
      status: "failed",
      message: "Missing required path parameter: teacherName",
    });
  }

  const schoolYearId = req.schoolYear?.schoolYearId || null;

  try {
    const { rows } = await db.query(
      classQueries.selectClassesByTeacher,
      [teacherName, schoolYearId]
    );

    const classIds = rows.map((c) => c.class_id);
    const atMap = await batchFetchAdditionalTeachers(classIds);

    logger.info(`Classes fetched successfully for teacherName="${teacherName}"`);
    return res.status(200).json({
      status: "success",
      data: visibleClasses(req, rows, atMap).map((c) => mapClassRow(c, atMap[c.class_id] || [])),
    });
  } catch (error) {
    logger.error(error);
    return res
      .status(500)
      .json({ status: "failed", message: "Error fetching classes by teacher" });
  }
};

/** A grade the school doesn't have: says which setting turns it on. */
const refusedGrade = async (school, grade, res) => {
  try {
    await assertGrade(school, grade);
    return false;
  } catch (error) {
    if (!(error instanceof SecondaryError)) throw error;
    res.status(error.status).json({ status: "failed", code: error.code, message: error.message });
    return true;
  }
};

//
// 5) POST /classes
//    → Create a new class
//
const createClass = async (req, res) => {
  const { subject, teacherName, teacherId, termId, termName, courseId = null } = req.body;
  const school = req.user.school;
  const schoolYearId = req.schoolYear?.schoolYearId || null;
  // Default true: enrollment is additive and idempotent, so callers that omit
  // the flag get the class ready-to-use. A high school course is chosen by
  // each student, so its class starts empty unless asked otherwise.
  const autoEnroll = courseId ? req.body.autoEnroll === true : req.body.autoEnroll !== false;
  let { grade } = req.body;
  let course = null;
  let courseSpan = null;
  if (courseId) {
    try {
      course = await courseForClass(db, school, courseId);
      courseSpan = readSpan(req.body.courseSpan);
    } catch (error) {
      if (answeredRule(res, error)) return undefined;
      throw error;
    }
    grade = course.grade;
  }

  // Validate required fields
  if (!school || grade == null || !subject || !teacherName || !teacherId || !termId || !termName) {
    return res.status(400).json({
      status: "failed",
      message:
        "Missing required fields: school, grade, subject, teacherName, teacherId, termId, termName"
    });
  }

  // Anyone on staff may create a class they lead themselves.
  if (teacherId !== req.user.userId && !managesClasses(req)) {
    return res.status(403).json(NOT_YOURS);
  }
  // Giving it to someone else: they must be teaching staff of this school.
  if (teacherId !== req.user.userId && !(await isTeachingStaffOfSchool(teacherId, school))) {
    return res.status(404).json(TEACHER_NOT_FOUND);
  }

  if (await refusedGrade(school, grade, res)) return undefined;

  const client = await db.connect();

  try {
    await client.query("BEGIN");

    let newClass = await insertClass(client, { school, grade, subject, teacherName, teacherId, termId, termName, schoolYearId });
    if (course) {
      await linkCourse(client, newClass.class_id, course, courseSpan);
      ({ rows: [newClass] } = await client.query(classQueries.selectClassNow, [newClass.class_id]));
    }

    // Enroll every active student of the class's grade/school/year. The class
    // is brand-new, so no conflicts are possible and rowCount is the exact count.
    let enrolledCount = 0;
    if (autoEnroll) {
      enrolledCount = await enrollGrade(client, newClass, schoolYearId);
    }

    await client.query("COMMIT");

    logger.info(
      `Class created with id ${newClass.class_id}` +
      (autoEnroll ? ` (auto-enrolled ${enrolledCount} students)` : "")
    );
    return res.status(201).json({
      status: "success",
      data: {
        classId:      newClass.class_id,
        school:       newClass.school,
        grade:        newClass.grade,
        subject:      newClass.subject,
        teacherName:  newClass.teacher_name,
        teacherId:    newClass.teacher_id,
        termId:       newClass.term_id,
        termName:     newClass.term_name,
        createdAt:    newClass.created_at,
        lastModifiedAt: newClass.last_modified_at,
        course:       newClass.course ?? null,
        autoEnrolled: autoEnroll,
        enrolledCount
      }
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (answeredRule(res, error)) return undefined;
    logger.error(error);
    return res
      .status(500)
      .json({ status: "failed", message: "Error creating class" });
  } finally {
    client.release();
  }
};

//
// 6) PATCH /classes/:id
//    → Update class metadata
//
const updateClass = async (req, res) => {
  const { id } = req.params;
  // A class never moves school: any `school` in the body is ignored.
  const school = null;
  const {
    grade           = null,
    subject         = null,
    teacherName     = null,
    teacherId       = null,
    termId          = null,
    termName        = null,
    courseId,
    courseSpan
  } = req.body;
  const movesCourse = courseId !== undefined || courseSpan !== undefined;

  // requireClassOwnership set req.class; handing the class to someone else
  // is classes.manage.
  if (teacherId && req.class && teacherId !== req.class.teacherId && !managesClasses(req)) {
    return res.status(403).json(NOT_YOURS);
  }
  // The new lead must be teaching staff of the class's school.
  if (teacherId && req.class && teacherId !== req.class.teacherId && !(await isTeachingStaffOfSchool(teacherId, req.class.school))) {
    return res.status(404).json(TEACHER_NOT_FOUND);
  }

  if (await refusedGrade(req.class?.school ?? req.user.school, grade, res)) return undefined;

  // Build the parameter array in the same order as `updateClassById`
  // (i.e. $1=school, $2=grade, $3=subject, $4=teacher_name, $5=teacher_id, $6=term_id, $7=term_name, $8=class_id)
  const vals = [
    school,
    grade,
    subject,
    teacherName,
    teacherId,
    termId,
    termName,
    id
  ];

  // Giving the class another course touches its gradebook too: all or nothing.
  const client = movesCourse ? await db.connect() : db;
  try {
    if (movesCourse) {
      await client.query("BEGIN");
      // The course decides the grade, so it goes first and the grade sent with it is left out.
      await changeCourse(client, id, { courseId, courseSpan });
      if (courseId) vals[1] = null;
    }
    if (termId) await assertMayMoveTo(client, id, termId);
    const { rows, rowCount } = await client.query(
      classQueries.updateClassById,
      vals
    );
    let c = rows[0];
    if (c?.course_id) {
      // One that runs all year stays in the term that is on, whatever term was sent.
      if (c.course_span === "full_year") await followTerm(client, id);
      ({ rows: [c] } = await client.query(classQueries.selectClassNow, [id]));
    }
    if (movesCourse) await client.query("COMMIT");
    if (rowCount === 0) {
      return res
        .status(404)
        .json({ status: "failed", message: `Class with id ${id} not found` });
    }

    logger.info(`Class ${id} updated`);
    return res.status(200).json({
      status: "success",
      data: {
        classId:      c.class_id,
        school:       c.school,
        grade:        c.grade,
        subject:      c.subject,
        teacherName:  c.teacher_name, 
        teacherId:    c.teacher_id,
        termId:       c.term_id,
        termName:     c.term_name,
        createdAt:    c.created_at,
        lastModifiedAt: c.last_modified_at,
        course:       c.course ?? null
      }
    });
  } catch (error) {
    if (movesCourse) await client.query("ROLLBACK").catch(() => {});
    if (answeredRule(res, error)) return undefined;
    logger.error(error);
    return res
      .status(500)
      .json({ status: "failed", message: "Error updating class" });
  } finally {
    if (movesCourse) client.release();
  }
};


//
// 7) DELETE /classes/:id
//    → Delete a class
//
const deleteClass = async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.query(classQueries.deleteClassById, [id]);
    if (result.rowCount === 0) {
      return res
        .status(404)
        .json({ status: "failed", message: `Class with id ${id} not found` });
    }

    logger.info(`Class ${id} deleted`);
    return res.status(200).json({ status: "success", message: "Class deleted successfully" });
  } catch (error) {
    if (answeredRule(res, error)) return undefined;
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error deleting class" });
  }
};

//
// 8) GET /classes/:classId/students
//    → List all students in a class
//
const getStudentsInClass = async (req, res) => {
  const { classId } = req.params;
  try {
    const { rows } = await db.query(classQueries.selectStudentsInClass, [classId]);
    logger.info(`Fetched ${rows.length} students for class ${classId}`);
    const students = await withPhotoUrls(rows, req.user.school, { role: "STUDENT" });
    return res.status(200).json({
      status: "success",
      data: students.map((s) => ({
        studentId:         s.student_id,
        name:              s.name,
        // The student's displayed avatar and, while the school allows it, their photo.
        avatar:            s.avatar ?? null,
        photoUrl:          s.photo_url,
        school:            s.school,
        grade:             s.grade,
        oen:               s.oen,
        gender:            s.gender ?? null,
        mother: {
          name:  s.mother_name,
          email: s.mother_email,
          phone: s.mother_number,
        },
        father: {
          name:  s.father_name,
          email: s.father_email,
          phone: s.father_number,
        },
        emergencyContact:  s.emergency_contact,
        createdAt:         s.created_at,
        lastModifiedAt:    s.last_modified_at,
      })),
    });
  } catch (error) {
    logger.error(error);
    return res
      .status(500)
      .json({ status: "failed", message: "Error fetching students for class" });
  }
};

//
// 9) GET /classes/:classId/assessments
//    → List all assessments for a class
//
const getAssessmentsByClass = async (req, res) => {
  const { classId } = req.params;
  try {
    const { rows } = await db.query(classQueries.selectAssessmentsByClass, [classId]);
    logger.info(`Fetched ${rows.length} assessments for class ${classId}`);
    return res.status(200).json({
      status: "success",
      data: rows.map((a) => ({
        assessmentId:       a.assessment_id,
        classId:            a.class_id,
        name:               a.name,
        weightPercent:      parseFloat(a.weight_percent),
        createdAt:          a.created_at,
        lastModifiedAt:     a.last_modified_at,
        parentAssessmentId: a.parent_assessment_id || null,
        isParent:           a.is_parent === true,
        sortOrder:          a.sort_order,
        maxScore:           a.max_score,
        weightPoints:       a.weight_points,
        date:               a.date || null,
        // Parents and students see an assessment's marks only once it is published.
        isPublished:        a.is_published === true,
        // The part of a high school course's mark this category is.
        ...(a.course_part && { coursePart: a.course_part })
      })),
    });
  } catch (error) {
    logger.error(error);
    return res
      .status(500)
      .json({ status: "failed", message: "Error fetching assessments for class" });
  }
};

const addStudentToClass = async (req, res) => {
  const { classId } = req.params;
  const { studentId } = req.body;

  // Validate both IDs are provided
  if (!classId || !studentId) {
    return res.status(400).json({
      status: "failed",
      message: "Missing required fields: classId and studentId",
    });
  }

  try {
    // A class only takes students of its own school and school year. The
    // class guard has already proved the caller may change this class.
    const { rows: [fit] } = isUuid(studentId)
      ? await db.query(classQueries.selectEnrollmentFit, [classId, studentId])
      : { rows: [] };
    if (!fit || !fit.student_id || !fit.same_school) {
      return res.status(404).json({ status: "failed", message: "Student not found" });
    }
    if (!fit.same_year) {
      return res.status(400).json({
        status: "failed",
        code: "STUDENT_OTHER_YEAR",
        message: "This student belongs to a different school year than the class",
      });
    }

    const { rows } = await db.query(
      classQueries.createClassStudentRelation,
      [classId, studentId]
    );

    logger.info(`Student ${studentId} enrolled in class ${classId}`);
    return res.status(201).json({
      status: "success",
      data: {
        classId:   rows[0].class_id,
        studentId: rows[0].student_id,
      },
    });
  } catch (error) {
    logger.error(error);
    // Unique‐constraint violation (e.g., already enrolled) will come here with code “23505”
    if (error.code === "23505") {
      return res.status(409).json({
        status: "failed",
        message: `Student ${studentId} is already enrolled in class ${classId}`,
      });
    }
    return res
      .status(500)
      .json({ status: "failed", message: "Error enrolling student in class" });
  }
};

const removeStudentFromClass = async (req, res) => {
  const { classId, studentId } = req.params;

  if (!classId || !studentId) {
    return res.status(400).json({
      status: "failed",
      message: "Missing required path parameters: classId and studentId",
    });
  }

  try {
    const result = await db.query(
      classQueries.deleteClassStudentRelation,
      [classId, studentId]
    );

    if (result.rowCount === 0) {
      // Nothing was deleted → relationship didn’t exist
      return res.status(404).json({
        status: "failed",
        message: `No enrollment found for student ${studentId} in class ${classId}`,
      });
    }

    logger.info(`Student ${studentId} removed from class ${classId}`);
    return res.status(200).json({
      status: "success",
      message: `Student ${studentId} unenrolled from class ${classId}`,
    });
  } catch (error) {
    logger.error(error);
    return res
      .status(500)
      .json({ status: "failed", message: "Error removing student from class" });
  }
};

//
// 12) POST /classes/:classId/students/bulk
//     → Bulk‐enroll students, either “all in grade” or a given list
//
// controllers/class.controller.js

const bulkEnrollStudentsToClass = async (req, res) => {
  const { classId } = req.params;
  const { enrollAllInGrade, studentIds } = req.body;
  const schoolYearId = req.schoolYear?.schoolYearId || null;

  if (!classId) {
    return res
      .status(400)
      .json({ status: "failed", message: "Missing classId" });
  }

  try {
    // If enrollAllInGrade = true, insert every student in that class’s grade
    if (enrollAllInGrade) {
      // 1) Fetch this class’s grade
      const { rows: classRows } = await db.query(
        classQueries.selectClassById,
        [classId]
      );
      if (classRows.length === 0) {
        return res.status(404).json({
          status: "failed",
          message: `Class ${classId} not found`,
        });
      }
      const classGrade = classRows[0].grade;
      const classSchool = classRows[0].school;

      // 2) Insert all students in that grade
      await db.query(bulkQueries.enrollAllInGrade, [classId, classGrade, classSchool, schoolYearId]);

      // 3) To figure out exactly which IDs were inserted, fetch all student_ids in that grade
      const { rows: studentRows } = await db.query(
        studentQueries.selectStudentsByGrade,
        [classSchool, schoolYearId, classGrade]
      );
      const gradeStudentIds = studentRows.map((r) => r.student_id);

      // 4) Now run “selectEnrolledSpecificStudents” to return every student_id among those
      const { rows: insertedRows } = await db.query(
        bulkQueries.selectEnrolledSpecificStudents,
        [classId, gradeStudentIds]
      );
      const newlyInsertedIds = insertedRows.map((r) => r.student_id);

      return res.status(201).json({
        status: "success",
        data: newlyInsertedIds.map((sid) => ({ classId, studentId: sid })),
      });
    }

    // Otherwise, we expect a (non­empty) array of studentIds
    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      return res.status(400).json({
        status: "failed",
        message:
          "Must supply non­empty studentIds array when enrollAllInGrade=false",
      });
    }

    // Every student must be one of the class's school and school year, or
    // nobody is enrolled: a partial enrolment would hide the bad ids.
    const wanted = [...new Set(studentIds.map((id) => String(id).toLowerCase()))];
    const { rows: enrollable } = await db.query(
      bulkQueries.selectEnrollableStudents,
      [classId, wanted.filter(isUuid)]
    );
    const allowed = new Set(enrollable.map((r) => String(r.student_id).toLowerCase()));
    const invalid = wanted.filter((id) => !allowed.has(id));
    if (invalid.length > 0) {
      return res.status(400).json({
        status: "failed",
        message: `${invalid.length} student(s) can't be enrolled in this class`,
        invalid,
      });
    }

    // 5) Insert only the provided list
    // Here we pass a real `uuid[]` for $2; pg will automatically cast the JS array → uuid[].
    await db.query(bulkQueries.enrollSpecificStudents, [classId, studentIds]);

    // 6) Return exactly which studentIds were newly added
    const { rows: insertedRows2 } = await db.query(
      bulkQueries.selectEnrolledSpecificStudents,
      [classId, studentIds]
    );
    const newlyInsertedIds2 = insertedRows2.map((r) => r.student_id);

    return res.status(201).json({
      status: "success",
      data: newlyInsertedIds2.map((sid) => ({ classId, studentId: sid })),
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({
      status: "failed",
      message: "Error during bulk enrollment",
    });
  }
};

const bulkUnenrollStudentsFromClass = async (req, res) => {
  const { classId } = req.params;
  if (!classId) {
    return res.status(400).json({
      status: "failed",
      message: "Missing classId",
    });
  }

  try {
    // Delete every row in `class_students` where class_id = $1
    const result = await db.query(
      bulkQueries.unenrollAllFromClass,
      [classId]
    );

    logger.info(
      `Unenrolled all students from class ${classId} (deleted ${result.rowCount} rows)`
    );
    return res.status(200).json({
      status: "success",
      message: "All students unenrolled from class",
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({
      status: "failed",
      message: "Error unenrolling all students",
    });
  }
};

const getClassesByTeacherId = async (req, res) => {
  const { teacherId } = req.params
  if (!teacherId) {
    return res.status(400).json({
      status: "failed",
      message: "Missing required path parameter: teacherId"
    })
  }

  const schoolYearId = req.schoolYear?.schoolYearId || null;

  if (teacherId !== req.user.userId && !seesAllClasses(req)) {
    return res.status(403).json({ status: "failed", message: "You can only list your own classes" });
  }

  try {
    // Run the new query
    const { rows } = await db.query(
      classQueries.selectClassesByTeacherId,
      [teacherId, schoolYearId]
    )

    const classIds = rows.map((c) => c.class_id);
    const atMap = await batchFetchAdditionalTeachers(classIds);

    logger.info(`Classes fetched successfully for teacher_id="${teacherId}"`)
    return res.status(200).json({
      status: "success",
      data: visibleClasses(req, rows, atMap).map((c) => mapClassRow(c, atMap[c.class_id] || []))
    })
  } catch (error) {
    logger.error(error)
    return res
      .status(500)
      .json({ status: "failed", message: "Error fetching classes by teacherId" })
  }
}

//
// POST /classes/:sourceClassId/duplicate
//    → Duplicate a class with its assessments and student enrollments (no scores)
//
const duplicateClass = async (req, res) => {
  const { sourceClassId } = req.params;
  const { grade, subject, teacherName, teacherId, termId, termName } = req.body;

  // Validate UUID format
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(sourceClassId)) {
    return res
      .status(400)
      .json({ status: "error", message: "Invalid source class ID format" });
  }

  // Validate required body fields
  if (grade == null || !subject || !teacherName || !teacherId || !termId || !termName) {
    return res.status(400).json({
      status: "failed",
      message: "Missing required fields: grade, subject, teacherName, teacherId, termId, termName",
    });
  }
  if (teacherId !== req.user.userId && !managesClasses(req)) {
    return res.status(403).json(NOT_YOURS);
  }
  if (teacherId !== req.user.userId && !(await isTeachingStaffOfSchool(teacherId, req.user.school))) {
    return res.status(404).json(TEACHER_NOT_FOUND);
  }
  if (await refusedGrade(req.user.school, grade, res)) return undefined;

  const client = await db.connect();
  // Storage objects copied for classwork attachments; removed if the copy rolls back.
  const copiedFiles = [];

  try {
    await client.query("BEGIN");

    // 1) Fetch source class
    const { rows: sourceRows } = await client.query(
      classQueries.selectClassById,
      [sourceClassId]
    );
    if (sourceRows.length === 0) {
      await client.query("ROLLBACK");
      return res
        .status(404)
        .json({ status: "failed", message: `Source class ${sourceClassId} not found` });
    }
    const sourceClass = sourceRows[0];

    // 2) Insert new class using source's school and school year
    //    (the duplicate belongs to the same year as the source class,
    //    not necessarily the caller's currently-selected year)
    const { rows: newClassRows } = await client.query(classQueries.createClass, [
      sourceClass.school,
      grade,
      subject,
      teacherName,
      teacherId,
      termId,
      termName,
      sourceClass.school_year_id,
    ]);
    const newClass = newClassRows[0];

    // A copy in the same grade teaches the same high school course. In another
    // grade it can't, and the course's categories become ordinary ones.
    const course = sourceClass.course && String(grade) === String(sourceClass.grade) ? sourceClass.course : null;
    if (course) {
      await client.query("UPDATE classes SET course_id = $2, course_span = $3 WHERE class_id = $1", [newClass.class_id, course.courseId, course.span]);
    }

    // 2b) Carry over the source's banner, icon, color and class options
    await client.query(classQueries.duplicateCopyIdentity, [newClass.class_id, sourceClassId]);
    // ...and its standard progress comments
    await client.query(commentBankQueries.copyCommentBank, [newClass.class_id, sourceClassId, req.user.userId]);

    // 3) Fetch all assessments for source class (parents first)
    const { rows: sourceAssessments } = await client.query(
      classQueries.duplicateSelectAssessments,
      [sourceClassId]
    );

    // 4) Copy assessments in two passes: parents/standalone first, then children
    const idMap = {}; // oldId → newId
    let assessmentsCopied = 0;

    // Pass 1: parents and standalone (no parent_assessment_id)
    for (const a of sourceAssessments) {
      if (a.parent_assessment_id) continue;
      const newId = uuidv4();
      idMap[a.assessment_id] = newId;
      await client.query(classQueries.duplicateInsertAssessment, [
        newId,
        newClass.class_id,
        a.name,
        a.weight_percent,
        null, // parent_assessment_id
        a.is_parent,
        a.sort_order,
        a.max_score,
        a.weight_points,
        course ? a.course_part : null,
      ]);
      assessmentsCopied++;
    }

    // Pass 2: children (have parent_assessment_id)
    for (const a of sourceAssessments) {
      if (!a.parent_assessment_id) continue;
      const newId = uuidv4();
      idMap[a.assessment_id] = newId;
      const newParentId = idMap[a.parent_assessment_id] || null;
      await client.query(classQueries.duplicateInsertAssessment, [
        newId,
        newClass.class_id,
        a.name,
        a.weight_percent,
        newParentId,
        a.is_parent,
        a.sort_order,
        a.max_score,
        a.weight_points,
        course ? a.course_part : null,
      ]);
      assessmentsCopied++;
    }

    // The course's recipe may have changed since the source class was made.
    if (course) {
      const { rows: [k] } = await client.query("SELECT code, recipe FROM courses WHERE course_id = $1", [course.courseId]);
      await applyRecipe(client, newClass.class_id, k.recipe, { code: k.code });
    }

    // 4b) Classwork: topics first (ids mapped), then each live item.
    //     Assignments, quizzes and materials come over as drafts: a linked
    //     one reshapes the row the insert trigger gave its copied column, one
    //     with no column is inserted. A plain gradebook assessment keeps that
    //     trigger row posted (final ruling I2). Files are copied in storage
    //     (best effort; a failed copy is skipped).
    const { rows: sourceTopics } = await client.query(classQueries.duplicateSelectTopics, [sourceClassId]);
    const topicMap = {};
    for (const t of sourceTopics) {
      const { rows } = await client.query(classQueries.duplicateInsertTopic, [newClass.class_id, t.name, t.sort_order]);
      topicMap[t.topic_id] = rows[0].topic_id;
    }
    const { rows: sourceItems } = await client.query(classQueries.duplicateSelectItems, [sourceClassId]);
    const copiedBy = req.user?.userId ?? null;
    let classworkCopied = 0;
    for (const item of sourceItems) {
      const topicId = item.topic_id ? topicMap[item.topic_id] ?? null : null;
      let newItemId = null;
      if (item.assessment_id && item.kind === 'assessment') {
        const newAssessmentId = idMap[item.assessment_id];
        if (!newAssessmentId) continue;
        const { rows } = await client.query(classQueries.duplicateShapeAssessmentItem, [
          newAssessmentId, item.instructions, topicId, item.show_early, item.sort_order,
        ]);
        newItemId = rows[0]?.item_id ?? null;
      } else if (item.assessment_id) {
        const newAssessmentId = idMap[item.assessment_id];
        if (!newAssessmentId) continue;
        const { rows } = await client.query(classQueries.duplicateConvertLinkedItem, [
          newAssessmentId, item.kind, item.instructions, topicId, item.submission_mode,
          item.email_students, item.remind_students, item.show_early, item.sort_order, copiedBy,
        ]);
        newItemId = rows[0]?.item_id ?? null;
      } else if (item.kind !== 'assessment') {
        const { rows } = await client.query(classQueries.duplicateInsertItem, [
          newClass.class_id, item.kind, item.title, item.instructions, topicId, item.submission_mode,
          item.email_students, item.remind_students, item.show_early, item.sort_order, copiedBy,
        ]);
        newItemId = rows[0].item_id;
      }
      if (!newItemId) continue;
      classworkCopied++;
      await copyAttachments(client, {
        fromItemId: item.item_id, toItemId: newItemId, school: sourceClass.school, userId: copiedBy, copied: copiedFiles,
      });
      // A quiz comes with its questions and settings, never its students' work (T23).
      if (item.kind === 'quiz') {
        await copyQuizContent(client, { fromItemId: item.item_id, toItemId: newItemId, school: sourceClass.school, copied: copiedFiles });
      }
    }

    // 5) Copy student enrollments. Another class of the same course has other
    //    students: nobody takes a course twice at once.
    const { rows: sourceStudents } = course ? { rows: [] } : await client.query(
      classQueries.duplicateSelectStudents,
      [sourceClassId]
    );
    const studentIds = sourceStudents.map((s) => s.student_id);
    let studentsCopied = 0;

    if (studentIds.length > 0) {
      await client.query(classQueries.duplicateEnrollStudents, [
        newClass.class_id,
        studentIds,
      ]);
      studentsCopied = studentIds.length;
      // Students left out of the whole class's statistics stay left out.
      await client.query(statsExclusionQueries.copyWholeClassToClass, [sourceClassId, newClass.class_id]);
    }

    // 6) Copy additional teacher assignments
    const { rows: sourceTeachers } = await client.query(
      classQueries.duplicateSelectClassTeachers,
      [sourceClassId]
    );
    const additionalTeacherIds = sourceTeachers.map((t) => t.teacher_id);
    if (additionalTeacherIds.length > 0) {
      await client.query(classQueries.duplicateInsertClassTeachers, [
        newClass.class_id,
        additionalTeacherIds,
      ]);
    }

    await client.query("COMMIT");

    logger.info(
      `Class ${sourceClassId} duplicated → ${newClass.class_id} (${assessmentsCopied} assessments, ${classworkCopied} classwork items, ${studentsCopied} students)`
    );

    return res.status(201).json({
      status: "success",
      data: {
        classId:        newClass.class_id,
        school:         newClass.school,
        grade:          newClass.grade,
        subject:        newClass.subject,
        teacherName:    newClass.teacher_name,
        teacherId:      newClass.teacher_id,
        termId:         newClass.term_id,
        termName:       newClass.term_name,
        createdAt:      newClass.created_at,
        lastModifiedAt: newClass.last_modified_at,
        assessmentsCopied,
        classworkCopied,
        studentsCopied,
      },
    });
  } catch (error) {
    await client.query("ROLLBACK");
    await removeObjects(copiedFiles);
    if (answeredRule(res, error)) return undefined;
    logger.error(error);
    return res
      .status(500)
      .json({ status: "failed", message: "Error duplicating class" });
  } finally {
    client.release();
  }
};

//
// POST /classes/:classId/teachers
//    → Add an additional teacher to a class
//
const addTeacherToClass = async (req, res) => {
  const { classId } = req.params;
  const { teacherId } = req.body;

  if (!classId || !teacherId) {
    return res.status(400).json({
      status: "failed",
      message: "Missing required fields: classId and teacherId",
    });
  }

  try {
    // Guard: prevent adding the primary teacher as an additional teacher
    const { rows: classRows } = await db.query(classQueries.selectClassById, [classId]);
    if (classRows.length === 0) {
      return res.status(404).json({ status: "failed", message: "Class not found" });
    }
    if (classRows[0].teacher_id === teacherId) {
      return res.status(409).json({
        status: "failed",
        message: "This teacher is already the primary teacher for this class",
      });
    }
    // A co-teacher is teaching staff of the class's school.
    if (!(await isTeachingStaffOfSchool(teacherId, classRows[0].school))) {
      return res.status(404).json(TEACHER_NOT_FOUND);
    }

    const { rows } = await db.query(classQueries.insertClassTeacher, [classId, teacherId]);

    if (rows.length === 0) {
      return res.status(409).json({
        status: "failed",
        message: "Teacher is already assigned to this class",
      });
    }

    logger.info(`Teacher ${teacherId} added to class ${classId}`);
    return res.status(201).json({
      status: "success",
      data: {
        classId:   rows[0].class_id,
        teacherId: rows[0].teacher_id,
        addedAt:   rows[0].created_at,
      },
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({
      status: "failed",
      message: "Error adding teacher to class",
    });
  }
};

//
// DELETE /classes/:classId/teachers/:teacherId
//    → Remove an additional teacher from a class
//
const removeTeacherFromClass = async (req, res) => {
  const { classId, teacherId } = req.params;

  if (!classId || !teacherId) {
    return res.status(400).json({
      status: "failed",
      message: "Missing required path parameters: classId and teacherId",
    });
  }

  try {
    const result = await db.query(classQueries.deleteClassTeacher, [classId, teacherId]);

    if (result.rowCount === 0) {
      return res.status(404).json({
        status: "failed",
        message: "No assignment found for this teacher in this class",
      });
    }

    logger.info(`Teacher ${teacherId} removed from class ${classId}`);
    return res.status(200).json({
      status: "success",
      message: "Teacher removed from class",
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({
      status: "failed",
      message: "Error removing teacher from class",
    });
  }
};

module.exports = {
  getAllClasses,
  getClassById,
  getClassesByGrade,
  getClassesByTeacher,
  createClass,
  updateClass,
  deleteClass,
  getStudentsInClass,
  getAssessmentsByClass,
  addStudentToClass,
  removeStudentFromClass,
  bulkEnrollStudentsToClass,
  bulkUnenrollStudentsFromClass,
  getClassesByTeacherId,
  duplicateClass,
  addTeacherToClass,
  removeTeacherFromClass,
};
