const db = require("../config/database");
const studentQueries = require("../queries/student.queries");
const studentAccountQueries = require("../queries/studentAccount.queries");
const { checkStudentEmails } = require("../services/classroom/emailProblems");
const { getSettings } = require("../services/classroom/classroomSettings");
const { insertStudent } = require("../services/students/insertStudent");
const { assertGrade, SecondaryError } = require("../services/secondary/settings");
const logger = require("../logger");
const { can } = require("../services/access/access");
const { isTeachingStaffOfSchool } = require("../services/access/teaching");
const { withPhotoUrls } = require("../services/profile/photos");
const { loadLiveFields, fieldsById } = require("../services/customFields/fields");
const { normalizeCustomFieldsInput, readCustomFields, emptyCustomFields } = require("../services/customFields/values");

// Student rows with photo_url: the photo on the student's login, while the school has student photos on.
const withStudentPhotos = (rows, school) => withPhotoUrls(rows, school, { role: "STUDENT" });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The student's own address (students.student_email): trimmed and lowercased,
// '' and null both mean "none". { error } when it is not an address.
const parseStudentEmail = (raw) => {
  if (raw === null || raw === undefined) return { value: null };
  if (typeof raw !== "string") return { error: "Enter a valid student email address" };
  const value = raw.trim().toLowerCase();
  if (value === "") return { value: null };
  if (!EMAIL_RE.test(value)) return { error: "Enter a valid student email address" };
  return { value };
};

// The student's own address is where their SchoolMule invite goes, so it is
// part of student accounts: only someone who manages users (RBAC `users`, D13)
// may set it, and only for a student of their own school. (Others can still
// edit the rest of the student form.)
const STUDENT_EMAIL_ADMIN_ONLY =
  "Only people who manage student accounts can set a student's email. Use Admin Panel → Student accounts.";
const managesStudentAccounts = (req) => can(req, "users");
const carriesStudentEmail = (body) =>
  Boolean(body) && Object.prototype.hasOwnProperty.call(body, "studentEmail") && body.studentEmail !== undefined;

// The student's own address leaves the server only for those who manage
// student accounts (final review M6): many roles read /api/students, and the
// address is where the student's SchoolMule invite goes.
const hideStudentEmail = (req) => (student) => {
  if (managesStudentAccounts(req) || !student) return student;
  const { studentEmail, ...rest } = student;
  return rest;
};

// A student as a staff member sees it. The student's own address is for those
// who manage student accounts, and the school's custom fields are for those
// who work with student records (`students`): /api/students is also read by
// attendance, forms, messaging and other areas that only need the roster.
// Parents and students never come through here (requireStaff on the routes).
const toStaffView = (req) => (row) => {
  const student = hideStudentEmail(req)(toCamel(row));
  if (can(req, "students")) student.customFields = readCustomFields(row.custom_fields);
  return student;
};

// The `customFields` of a create/update body, checked against the school's
// fields: { provided: false } when the body carries none (so an older client
// changes nothing), else { provided: true, patch } or { error }.
const readCustomFieldsBody = async (req) => {
  const input = req.body ? req.body.customFields : undefined;
  if (input === undefined || input === null) return { provided: false, patch: null };
  const fields = await loadLiveFields(db, req.user.school);
  const checked = normalizeCustomFieldsInput(input, fieldsById(fields));
  if (checked.error) return { error: checked.error };
  return { provided: true, patch: checked.patch };
};

const GENDERS = ['male', 'female'];
// A gender from a request body: { provided: false } when the field is absent,
// so a form that doesn't send it keeps the stored value; null/'' clears it.
const readGender = (body) => {
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'gender')) return { provided: false, value: null };
  const value = body.gender;
  if (value === null || value === '') return { provided: true, value: null };
  if (!GENDERS.includes(value)) return { error: 'Gender must be male, female or not set' };
  return { provided: true, value };
};

// Convert database row to camelCase
const toCamel = (s) => ({
  studentId: s.student_id,
  name: s.name,
  homeroomTeacherId: s.homeroom_teacher_id,
  // Only the school's list carries the name.
  ...(s.homeroom_teacher_name === undefined ? {} : { homeroomTeacherName: s.homeroom_teacher_name }),
  school: s.school,
  grade: s.grade,
  oen: s.oen,
  studentEmail: s.student_email ?? null,
  // The student's own pick, else the one a teacher set ({style, skin, bg}; null = neutral)
  avatar: s.avatar ?? null,
  // Signed URL of the photo on the student's login (null while the school has student photos off)
  photoUrl: s.photo_url ?? null,
  mother: {
    name: s.mother_name,
    email: s.mother_email,
    phone: s.mother_number,
  },
  father: {
    name: s.father_name,
    email: s.father_email,
    phone: s.father_number,
  },
  emergencyContact: s.emergency_contact,
  dateOfBirth: s.date_of_birth,
  address: s.address,
  healthCardNumber: s.health_card_number,
  medicalNotes: s.medical_notes,
  gender: s.gender ?? null,
  // Set when this student was created (or enriched) by importing a
  // registration form submission; null for manually-entered students.
  sourceSubmissionId: s.source_submission_id ?? null,
  createdAt: s.created_at,
  lastModifiedAt: s.last_modified_at,
  isArchived: s.is_archived,
  archivedAt: s.archived_at,
  archivedBy: s.archived_by,
});

const getAllStudents = async (req, res) => {
  try {
    const requestedSchool = req.user.school;
    const schoolYearId = req.schoolYear?.schoolYearId || null;
    const { rows } = await db.query(studentQueries.selectStudentsBySchool, [requestedSchool, schoolYearId]);

    logger.info("All students fetched successfully");
    return res.status(200).json({
      status: "success",
      data: (await withStudentPhotos(rows, requestedSchool)).map(toStaffView(req))
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error fetching students" });
  }
};

const getStudentById = async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await db.query(studentQueries.selectStudentInSchool, [id, req.user.school]);

    if (rows.length === 0) {
      return res.status(404).json({ status: "failed", message: `Student with id ${id} not found` });
    }

    const [student] = await withStudentPhotos(rows, req.user.school);
    return res.status(200).json({
      status: "success",
      data: toStaffView(req)(student)
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error fetching student" });
  }
};

// A homeroom teacher is teaching staff of the student's school (a teacher,
// or an admin with "Also teaches" on): the people the homeroom picker lists.
const BAD_HOMEROOM = { status: "failed", message: "Choose a homeroom teacher from your school's teachers" };

/** A grade the school doesn't have: says which setting turns it on. */
const gradeRefused = (res, error) => res.status(error.status).json({ status: "failed", code: error.code, message: error.message });

const createStudent = async (req, res) => {
  const {
    name,
    homeroomTeacherId,
    grade,
    oen,
    mother = {},
    father = {},
    emergencyContact,
    dateOfBirth,
    address,
    healthCardNumber,
    medicalNotes,
    studentEmail
    } = req.body;
  const school = req.user.school;
  const schoolYearId = req.schoolYear?.schoolYearId || null;

  // Basic required-field check
  if (!name || grade == null || !school) {
    return res.status(400).json({
      status: "failed",
      message: "Missing required fields: name, grade, school"
    });
  }
  if (carriesStudentEmail(req.body) && !managesStudentAccounts(req)) {
    return res.status(403).json({ status: "failed", message: STUDENT_EMAIL_ADMIN_ONLY });
  }
  const email = parseStudentEmail(studentEmail);
  if (email.error) {
    return res.status(400).json({ status: "failed", message: email.error });
  }
  const gender = readGender(req.body);
  if (gender.error) {
    return res.status(400).json({ status: "failed", message: gender.error });
  }

  try {
    await assertGrade(school, grade);
    if (homeroomTeacherId && !(await isTeachingStaffOfSchool(homeroomTeacherId, school))) {
      return res.status(400).json(BAD_HOMEROOM);
    }
    const custom = await readCustomFieldsBody(req);
    if (custom.error) {
      return res.status(400).json({ status: "failed", message: custom.error });
    }
    // A new student starts from nothing, so a cleared (null) value is simply left out.
    const customFields = emptyCustomFields();
    if (custom.provided) {
      for (const [fieldId, value] of Object.entries(custom.patch.values || {})) {
        if (value !== null) customFields.values[fieldId] = value;
      }
      customFields.notes = custom.patch.notes || [];
    }

    const student = await insertStudent(db, {
      name, homeroomTeacherId, grade, oen, school, schoolYearId, mother, father, emergencyContact,
      dateOfBirth, address, healthCardNumber, medicalNotes, studentEmail: email.value, gender: gender.value, customFields,
    });

    logger.info(`Student created with id ${student.student_id}`);
    return res.status(201).json({
      status: "success",
      data: toStaffView(req)(student)
    });
  } catch (error) {
    if (error instanceof SecondaryError) return gradeRefused(res, error);
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error creating student" });
  }
};

const updateStudent = async (req, res) => {
  const { id } = req.params;
  // pull in everything; missing → null for COALESCE in your SQL
  const {
    name,
    grade,
    oen,
    homeroomTeacherId,
    mother = {},
    father = {},
    emergencyContact,
    dateOfBirth,
    address,
    healthCardNumber,
    medicalNotes,
  } = req.body;

  // studentEmail is only touched when the body carries it, so older callers
  // that never send it keep the stored address.
  const carriesEmail = carriesStudentEmail(req.body);
  if (carriesEmail && !managesStudentAccounts(req)) {
    return res.status(403).json({ status: "failed", message: STUDENT_EMAIL_ADMIN_ONLY });
  }
  const email = carriesEmail ? parseStudentEmail(req.body.studentEmail) : { value: null };
  if (email.error) {
    return res.status(400).json({ status: "failed", message: email.error });
  }
  const gender = readGender(req.body);
  if (gender.error) {
    return res.status(400).json({ status: "failed", message: gender.error });
  }

  let custom;
  try {
    await assertGrade(req.user.school, grade);
    custom = await readCustomFieldsBody(req);
  } catch (error) {
    if (error instanceof SecondaryError) return gradeRefused(res, error);
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error updating student" });
  }
  if (custom.error) {
    return res.status(400).json({ status: "failed", message: custom.error });
  }

  const vals = [
    name ?? null,
    homeroomTeacherId || null,
    grade ?? null,
    oen ?? null,
    req.user.school,
    mother.name ?? null,
    mother.email ?? null,
    mother.phone ?? null,
    father.name ?? null,
    father.email ?? null,
    father.phone ?? null,
    emergencyContact ?? null,
    id,
    dateOfBirth ?? null,
    address ?? null,
    healthCardNumber ?? null,
    medicalNotes ?? null,
    carriesEmail,
    email.value,
    gender.provided,
    gender.value,
    custom.provided ? JSON.stringify(custom.patch) : null,
    // Only a body that carries it changes it; null or '' takes the homeroom away.
    homeroomTeacherId !== undefined,
  ];

  try {
    // Checked only when it changes, so an edit never trips over a homeroom
    // teacher who was set before (and has since, say, been archived).
    if (homeroomTeacherId) {
      const { rows: [current] } = await db.query(studentQueries.selectHomeroomTeacherId, [id, req.user.school]);
      if (current && current.homeroom_teacher_id !== homeroomTeacherId
          && !(await isTeachingStaffOfSchool(homeroomTeacherId, req.user.school))) {
        return res.status(400).json(BAD_HOMEROOM);
      }
    }
    if (carriesEmail) {
      // Only a student of the admin's own school.
      const { rows: found } = await db.query(studentAccountQueries.selectStudentWithLogin, [id, req.user.school]);
      if (found.length === 0) {
        return res.status(404).json({ status: "failed", message: `Student with id ${id} not found` });
      }
      // A student with a SchoolMule login signs in with that address, so it is
      // changed on Student accounts (which updates both and revokes open
      // invite links) rather than here.
      const login = found[0];
      if (login.user_id && String(login.email || "").toLowerCase() !== (email.value ?? "")) {
        return res.status(409).json({
          status: "failed",
          message: "This student has a SchoolMule account. Change the email on Admin Panel → Student accounts.",
        });
      }
      // The same rule as Student accounts: never another account's, a parent's or another student's address.
      if (email.value && !login.user_id) {
        const settings = await getSettings(req.user.school);
        const checked = await checkStudentEmails({
          school: req.user.school, domains: settings.studentEmailDomains, items: [{ studentId: id, email: email.value }],
        });
        const problem = (checked.get(0)?.problems || []).find((p) => p.blocking);
        if (problem) return res.status(409).json({ status: "failed", code: problem.code.toUpperCase(), message: problem.message });
      }
    }

    const { rows, rowCount } = await db.query(studentQueries.updateStudentById, vals);

    if (rowCount === 0) {
      return res.status(404).json({ status: "failed", message: `Student with id ${id} not found` });
    }

    logger.info(`Student ${id} updated`);
    return res.status(200).json({
      status: "success",
      data: toStaffView(req)(rows[0])
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error updating student" });
  }
};

// PUT /students/homeroom { studentIds, homeroomTeacherId } — the same homeroom
// teacher for many students, or none (null). Replaces the one they have.
const MAX_HOMEROOM_STUDENTS = 1000;
const setHomeroom = async (req, res) => {
  const { studentIds, homeroomTeacherId } = req.body || {};
  const bad = (message) => res.status(400).json({ status: "failed", message });
  if (!Array.isArray(studentIds) || studentIds.length === 0) return bad("Choose at least one student");
  if (studentIds.length > MAX_HOMEROOM_STUDENTS) return bad(`Choose up to ${MAX_HOMEROOM_STUDENTS} students at a time`);
  if (!studentIds.every((id) => typeof id === "string" && UUID_RE.test(id))) return bad("Choose students from the list");
  // Left out is a mistake, not "no homeroom".
  if (homeroomTeacherId === undefined) return bad("Choose a homeroom teacher");
  const { school } = req.user;
  const ids = [...new Set(studentIds.map((id) => id.toLowerCase()))];
  try {
    if (homeroomTeacherId !== null && !(await isTeachingStaffOfSchool(homeroomTeacherId, school))) {
      return res.status(400).json(BAD_HOMEROOM);
    }
    const { rows: [result] } = await db.query(studentQueries.setHomeroomForStudents, [
      ids, homeroomTeacherId, school, req.schoolYear?.schoolYearId || null,
    ]);
    if (result.found !== ids.length) {
      return res.status(409).json({
        status: "failed",
        message: "Some of these students are no longer on the list. Nobody was changed. Refresh and try again.",
      });
    }
    logger.info({ changed: result.changed, by: req.user.userId }, "Homeroom set for students");
    return res.status(200).json({ status: "success", data: { changed: result.changed } });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error assigning the homeroom" });
  }
};

// Delete is soft: the student disappears everywhere, including the Archived
// tab, but every record is kept and Recently deleted can restore them.
// Nothing erases a student for good.
const deleteStudent = async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.query(studentQueries.softDeleteStudent, [id, req.user.school, req.user.userId]);
    if (result.rowCount === 0) {
      return res.status(404).json({ status: "failed", message: `Student with id ${id} not found` });
    }

    logger.info({ studentId: id, by: req.user.userId }, 'Student deleted (kept, restorable)');
    return res.status(200).json({ status: "success", message: "Student deleted successfully" });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error deleting student" });
  }
};

// Get archived students
const getArchivedStudents = async (req, res) => {
  try {
    const requestedSchool = req.user.school;
    const schoolYearId = req.schoolYear?.schoolYearId || null;

    const { rows } = await db.query(studentQueries.selectArchivedStudentsBySchool, [requestedSchool, schoolYearId]);
    
    logger.info("Archived students fetched successfully");
    return res.status(200).json({
      status: "success",
      data: (await withStudentPhotos(rows, requestedSchool)).map(toStaffView(req))
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error fetching archived students" });
  }
};

// Recently deleted: this year's deleted students, newest first.
const getDeletedStudents = async (req, res) => {
  try {
    const school = req.user.school;
    const schoolYearId = req.schoolYear?.schoolYearId || null;
    const { rows } = await db.query(studentQueries.selectDeletedStudentsBySchool, [school, schoolYearId]);
    const withPhotos = await withStudentPhotos(rows, school);
    return res.status(200).json({
      status: "success",
      data: withPhotos.map((s) => ({
        studentId: s.student_id,
        name: s.name,
        grade: s.grade,
        oen: s.oen,
        homeroomTeacherId: s.homeroom_teacher_id,
        wasArchived: s.archived_at != null,
        deletedAt: s.deleted_at,
        deletedBy: s.deleted_by,
        deletedByName: s.deleted_by_name || null,
        avatar: s.avatar,
        photoUrl: s.photo_url ?? null,
      })),
    });
  } catch (error) {
    logger.error({ err: error }, "Error fetching deleted students");
    return res.status(500).json({ status: "failed", message: "Error fetching deleted students" });
  }
};

// Restore a deleted student: back to the active list, or to Archived if
// they had been archived before.
const restoreStudent = async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await db.query(studentQueries.restoreStudent, [id, req.user.school]);
    if (rows.length === 0) {
      return res.status(404).json({ status: "failed", message: "This student isn't in Recently deleted" });
    }
    logger.info({ studentId: id, by: req.user.userId }, 'Student restored');
    return res.status(200).json({
      status: "success",
      message: rows[0].is_archived ? `${rows[0].name} is back in Archived` : `${rows[0].name} is back`,
      data: { studentId: rows[0].student_id, isArchived: rows[0].is_archived },
    });
  } catch (error) {
    logger.error({ err: error }, "Error restoring student");
    return res.status(500).json({ status: "failed", message: "Error restoring student" });
  }
};

// Archive a student
const archiveStudent = async (req, res) => {
  try {
    const { id } = req.params;
    const { userId, school } = req.user;

    // A student of the caller's school only.
    const checkResult = await db.query(studentQueries.selectStudentInSchool, [id, school]);
    if (checkResult.rows.length === 0) {
      return res.status(404).json({ 
        status: "failed", 
        message: `Student with id ${id} not found` 
      });
    }
    
    if (checkResult.rows[0].is_archived) {
      return res.status(400).json({ 
        status: "failed", 
        message: "Student is already archived" 
      });
    }
    
    // Archive the student
    const { rows } = await db.query(studentQueries.archiveStudent, [id, userId, school]);
    
    logger.info(`Student ${id} archived by user ${userId}`);
    return res.status(200).json({
      status: "success",
      message: "Student archived successfully",
      data: toStaffView(req)(rows[0])
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error archiving student" });
  }
};

// Unarchive a student
const unarchiveStudent = async (req, res) => {
  try {
    const { id } = req.params;

    // A student of the caller's school only.
    const checkResult = await db.query(studentQueries.selectStudentInSchool, [id, req.user.school]);
    if (checkResult.rows.length === 0) {
      return res.status(404).json({ 
        status: "failed", 
        message: `Student with id ${id} not found` 
      });
    }
    
    if (!checkResult.rows[0].is_archived) {
      return res.status(400).json({ 
        status: "failed", 
        message: "Student is not archived" 
      });
    }
    
    // Unarchive the student
    const { rows } = await db.query(studentQueries.unarchiveStudent, [id, req.user.school]);
    
    logger.info(`Student ${id} unarchived`);
    return res.status(200).json({
      status: "success",
      message: "Student unarchived successfully",
      data: toStaffView(req)(rows[0])
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error unarchiving student" });
  }
};

// Get all students including archived (with filter)
const getAllStudentsWithArchived = async (req, res) => {
  try {
    const requestedSchool = req.user.school;
    const schoolYearId = req.schoolYear?.schoolYearId || null;

    const { rows } = await db.query(studentQueries.selectAllStudentsWithArchived, [requestedSchool, schoolYearId]);
    
    logger.info("All students (including archived) fetched successfully");
    return res.status(200).json({
      status: "success",
      data: (await withStudentPhotos(rows, requestedSchool)).map(toStaffView(req))
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: "failed", message: "Error fetching students" });
  }
};

module.exports = {
  getAllStudents,
  getStudentById,
  createStudent,
  updateStudent,
  setHomeroom,
  deleteStudent,
  getDeletedStudents,
  restoreStudent,
  getArchivedStudents,
  archiveStudent,
  unarchiveStudent,
  getAllStudentsWithArchived,
  // Shared with studentOverview.controller so the profile's student shape matches.
  toCamel
};