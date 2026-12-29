// services/students/insertStudent.js
//
// The one way a student's row is made from a set of details: by hand (POST
// /api/students) and from a school's own list (services/listImport/apply.js).
// The caller has checked them.

const studentQueries = require('../../queries/student.queries');
const { emptyCustomFields } = require('../customFields/values');

/** @param {object} client the pool, or a transaction's client. -> the students row */
async function insertStudent(client, {
  name, homeroomTeacherId, grade, oen, school, schoolYearId, mother = {}, father = {}, emergencyContact,
  dateOfBirth, address, healthCardNumber, medicalNotes, studentEmail = null, gender = null, customFields = emptyCustomFields(),
}) {
  const { rows } = await client.query(studentQueries.createStudent, [
    name,
    homeroomTeacherId || null,
    grade,
    oen,
    school,
    mother.name || null,
    mother.email || null,
    mother.phone || null,
    father.name || null,
    father.email || null,
    father.phone || null,
    emergencyContact,
    schoolYearId,
    dateOfBirth || null,
    address || null,
    healthCardNumber || null,
    medicalNotes || null,
    studentEmail,
    gender,
    JSON.stringify(customFields),
  ]);
  return rows[0];
}

module.exports = { insertStudent };
