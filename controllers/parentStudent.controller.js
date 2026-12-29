const db = require("../config/database");
const parentStudentQueries = require("../queries/parentStudent.queries");
const logger = require("../logger");
const { withPhotoUrls } = require("../services/profile/photos");

// Link rows belong to a school; a staff member may only touch their own.
// Answer 404 (not 403) so ids cannot be probed across tenants.
const NOT_FOUND = (id) => ({ status: "failed", message: `Parent-student relation with id ${id} not found` });
const linkInSchool = async (id, school) => {
  const { rows } = await db.query(
    "SELECT parent_student_link_id, parent_id, school FROM parent_students WHERE parent_student_link_id = $1",
    [id],
  );
  return rows.length > 0 && rows[0].school === school ? rows[0] : null;
};

// GET /parent-students?school=X - Get all parent-student relations by school
const getAllParentStudents = async (req, res) => {
  try {
    const requestedSchool = req.user.school;

    const { rows } = await db.query(parentStudentQueries.selectParentStudentsBySchool, [requestedSchool]);

    logger.info(`All parent-student relations fetched successfully for school: ${requestedSchool}`);
    return res.status(200).json({
      status: "success",
      data: rows.map(ps => ({
        parentStudentLinkId: ps.parent_student_link_id,
        studentId: ps.student_id,
        parentId: ps.parent_id,
        parentName: ps.parent_name,
        parentEmail: ps.parent_email,
        parentNumber: ps.parent_number,
        relation: ps.relation,
        school: ps.school,
        createdAt: ps.created_at,
        student: {
          name: ps.student_name,
          grade: ps.student_grade
        },
        parentUser: ps.parent_id ? {
          firstName: ps.parent_first_name,
          lastName: ps.parent_last_name,
          email: ps.parent_user_email
        } : null
      }))
    });
  } catch (error) {
    logger.error("Error fetching parent-student relations:", error);
    return res.status(500).json({
      status: "failed",
      message: "Error fetching parent-student relations",
    });
  }
};

// GET /parent-students/:id - Get parent-student relation by ID
const getParentStudentById = async (req, res) => {
  try {
    const { id } = req.params;
    const { rows } = await db.query(parentStudentQueries.selectParentStudentById, [id]);

    if (rows.length === 0 || rows[0].school !== req.user.school) {
      return res.status(404).json(NOT_FOUND(id));
    }

    const ps = rows[0];
    logger.info(`Parent-student relation fetched successfully: ${id}`);
    return res.status(200).json({
      status: "success",
      data: {
        parentStudentLinkId: ps.parent_student_link_id,
        studentId: ps.student_id,
        parentId: ps.parent_id,
        parentName: ps.parent_name,
        parentEmail: ps.parent_email,
        parentNumber: ps.parent_number,
        relation: ps.relation,
        school: ps.school,
        createdAt: ps.created_at,
        student: {
          name: ps.student_name,
          grade: ps.student_grade
        },
        parentUser: ps.parent_id ? {
          firstName: ps.parent_first_name,
          lastName: ps.parent_last_name,
          email: ps.parent_user_email
        } : null
      }
    });
  } catch (error) {
    logger.error("Error fetching parent-student relation:", error);
    return res.status(500).json({
      status: "failed",
      message: "Error fetching parent-student relation",
    });
  }
};

// GET /parent-students/student/:studentId - Get all parent relations for a student
const getParentsByStudentId = async (req, res) => {
  try {
    const { studentId } = req.params;
    const { rows: all } = await db.query(parentStudentQueries.selectParentsByStudentId, [studentId]);
    // Only the caller's school's links (another school's student reads as none).
    const rows = all.filter((ps) => String(ps.school) === String(req.user.school));

    logger.info(`Parent relations fetched successfully for student: ${studentId}`);
    return res.status(200).json({
      status: "success",
      data: rows.map(ps => ({
        parentStudentLinkId: ps.parent_student_link_id,
        studentId: ps.student_id,
        parentId: ps.parent_id,
        parentName: ps.parent_name,
        parentEmail: ps.parent_email,
        parentNumber: ps.parent_number,
        relation: ps.relation,
        school: ps.school,
        createdAt: ps.created_at,
        parentUser: ps.parent_id ? {
          firstName: ps.parent_first_name,
          lastName: ps.parent_last_name,
          email: ps.parent_user_email
        } : null
      }))
    });
  } catch (error) {
    logger.error("Error fetching parent relations for student:", error);
    return res.status(500).json({
      status: "failed",
      message: "Error fetching parent relations for student",
    });
  }
};

// GET /parent-students/parent/:parentId - Get all student relations for a parent
const getStudentsByParentId = async (req, res) => {
  try {
    const { parentId } = req.params;
    const { rows: all } = await db.query(parentStudentQueries.selectStudentsByParentId, [
      parentId,
      req.schoolYear?.schoolYearId ?? null,
    ]);
    // Only the caller's school's links, each child's photo signed (while the school allows student photos).
    const rows = await withPhotoUrls(
      all.filter((ps) => String(ps.school) === String(req.user.school)), req.user.school, { role: "STUDENT" },
    );

    logger.info(`Student relations fetched successfully for parent: ${parentId}`);
    return res.status(200).json({
      status: "success",
      data: rows.map(ps => ({
        parentStudentLinkId: ps.parent_student_link_id,
        studentId: ps.student_id,
        parentId: ps.parent_id,
        parentName: ps.parent_name,
        parentEmail: ps.parent_email,
        parentNumber: ps.parent_number,
        relation: ps.relation,
        school: ps.school,
        createdAt: ps.created_at,
        student: {
          name: ps.student_name,
          grade: ps.student_grade,
          oen: ps.student_oen,
          avatar: ps.student_avatar ?? null,
          photoUrl: ps.photo_url,
          homeroomTeacherId: ps.homeroom_teacher_id,
          homeroomTeacher: ps.homeroom_teacher_first_name && ps.homeroom_teacher_last_name ? {
            firstName: ps.homeroom_teacher_first_name,
            lastName: ps.homeroom_teacher_last_name
          } : null
        }
      }))
    });
  } catch (error) {
    logger.error("Error fetching student relations for parent:", error);
    return res.status(500).json({
      status: "failed",
      message: "Error fetching student relations for parent",
    });
  }
};

// A student login is never anyone's parent or guardian (final review M1): its
// inbox would get a sibling's summaries, alerts and announcements.
const STUDENT_AS_PARENT = { status: 400, message: "A student account can't be a parent or guardian" };
const NO_SUCH_PARENT = { status: 404, message: "Student or parent not found" };
const STAFF_NOT_JOINED = { status: 400, message: "This person hasn't set up their staff account yet. You can link them once they have." };

/**
 * Why a link may not point at this account, or null. A parent of the caller's
 * school may be linked, and so may staff who have joined (a teacher or an
 * admin can have a child at the school). A staff invite nobody has taken up
 * may not. `unchanged`: the row already points there, so its phone number or
 * relation can still be corrected.
 */
const linkTargetProblem = async (userId, school, { unchanged = false } = {}) => {
  const { rows: [account] } = await db.query(parentStudentQueries.selectLinkTarget, [userId]);
  const here = account && account.school === String(school);
  if (here && account.role === "STUDENT") return STUDENT_AS_PARENT;
  if (unchanged) return null;
  if (!here) return NO_SUCH_PARENT;
  return account.role !== "PARENT" && account.invite_pending ? STAFF_NOT_JOINED : null;
};
const refuseLink = (res, { status, message }) => res.status(status).json({ status: "failed", message });

// POST /parent-students - Create new parent-student relation
const createParentStudent = async (req, res) => {
  try {
    const {
      studentId,
      parentId,
      parentName,
      parentEmail,
      parentNumber,
      relation
    } = req.body;
    const school = req.user.school;

    // Validate required fields
    if (!studentId || !relation) {
      return res.status(400).json({
        status: "failed",
        message: "Missing required fields: studentId and relation are required",
      });
    }

    // The student, and the parent account if any, must be the caller's school's.
    const { rows: [owners] } = await db.query(
      `SELECT (SELECT school::text FROM students WHERE student_id = $1) AS student_school,
              (SELECT school::text FROM users WHERE user_id = $2) AS parent_school`,
      [studentId, parentId || null],
    );
    if (!owners || owners.student_school !== String(school) || (parentId && owners.parent_school !== String(school))) {
      return refuseLink(res, NO_SUCH_PARENT);
    }

    // Check if relation already exists (if parentId is provided)
    if (parentId) {
      const problem = await linkTargetProblem(parentId, school);
      if (problem) return refuseLink(res, problem);
      const { rows: existingRows } = await db.query(parentStudentQueries.checkExistingRelation, [studentId, parentId]);
      if (existingRows.length > 0) {
        return res.status(409).json({
          status: "failed",
          message: "Parent-student relation already exists",
        });
      }
    }

    const values = [
      studentId,
      parentId || null,
      parentName || null,
      parentEmail || null,
      parentNumber || null,
      relation,
      school
    ];

    const { rows } = await db.query(parentStudentQueries.createParentStudent, values);
    const ps = rows[0];
    await db.query(parentStudentQueries.forgetGuardianRemoval, [studentId, parentId || null, parentEmail || null]);

    logger.info(`Parent-student relation created successfully: ${ps.parent_student_link_id}`);
    return res.status(201).json({
      status: "success",
      data: {
        parentStudentLinkId: ps.parent_student_link_id,
        studentId: ps.student_id,
        parentId: ps.parent_id,
        parentName: ps.parent_name,
        parentEmail: ps.parent_email,
        parentNumber: ps.parent_number,
        relation: ps.relation,
        school: ps.school,
        createdAt: ps.created_at
      }
    });
  } catch (error) {
    logger.error("Error creating parent-student relation:", error);
    return res.status(500).json({
      status: "failed",
      message: "Error creating parent-student relation",
    });
  }
};

// PATCH /parent-students/:id - Update parent-student relation
const updateParentStudent = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      parentId,
      parentName,
      parentEmail,
      parentNumber,
      relation
    } = req.body;

    const link = await linkInSchool(id, req.user.school);
    if (!link) return res.status(404).json(NOT_FOUND(id));

    // Prevent duplicating an existing parent-student link (excluding this row)
    if (parentId) {
      const problem = await linkTargetProblem(parentId, req.user.school, { unchanged: parentId === link.parent_id });
      if (problem) return refuseLink(res, problem);
      const { rows: existingRows } = await db.query(
        parentStudentQueries.checkExistingRelationExcludingLink,
        [parentId, id]
      );
      if (existingRows.length > 0) {
        return res.status(409).json({
          status: "failed",
          message: "Parent-student relation already exists",
        });
      }
    }

    const values = [
      parentId || null,
      parentName || null,
      parentEmail || null,
      parentNumber || null,
      relation,
      id
    ];

    await db.query(parentStudentQueries.rememberGuardianRemoval, [id, req.user.userId, parentId || null, parentEmail || null]);
    const { rows, rowCount } = await db.query(parentStudentQueries.updateParentStudent, values);

    if (rowCount === 0) {
      return res.status(404).json({
        status: "failed",
        message: `Parent-student relation with id ${id} not found`,
      });
    }

    const ps = rows[0];
    await db.query(parentStudentQueries.forgetGuardianRemoval, [ps.student_id, parentId || null, parentEmail || null]);
    logger.info(`Parent-student relation updated successfully: ${id}`);
    return res.status(200).json({
      status: "success",
      data: {
        parentStudentLinkId: ps.parent_student_link_id,
        studentId: ps.student_id,
        parentId: ps.parent_id,
        parentName: ps.parent_name,
        parentEmail: ps.parent_email,
        parentNumber: ps.parent_number,
        relation: ps.relation,
        school: ps.school,
        createdAt: ps.created_at
      }
    });
  } catch (error) {
    logger.error("Error updating parent-student relation:", error);
    return res.status(500).json({
      status: "failed",
      message: "Error updating parent-student relation",
    });
  }
};

// DELETE /parent-students/:id - Delete parent-student relation
const deleteParentStudent = async (req, res) => {
  try {
    const { id } = req.params;
    if (!(await linkInSchool(id, req.user.school))) {
      return res.status(404).json(NOT_FOUND(id));
    }
    await db.query(parentStudentQueries.rememberGuardianRemoval, [id, req.user.userId, null, null]);
    const result = await db.query(parentStudentQueries.deleteParentStudent, [id]);

    if (result.rowCount === 0) {
      return res.status(404).json({
        status: "failed",
        message: `Parent-student relation with id ${id} not found`,
      });
    }

    logger.info(`Parent-student relation deleted successfully: ${id}`);
    return res.status(200).json({
      status: "success",
      message: "Parent-student relation deleted successfully",
    });
  } catch (error) {
    logger.error("Error deleting parent-student relation:", error);
    return res.status(500).json({
      status: "failed",
      message: "Error deleting parent-student relation",
    });
  }
};

module.exports = {
  getAllParentStudents,
  getParentStudentById,
  getParentsByStudentId,
  getStudentsByParentId,
  createParentStudent,
  updateParentStudent,
  deleteParentStudent,
};