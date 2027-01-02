// services/classes/insertClass.js
//
// The one way a class is made: by hand (POST /api/classes) and from a school's
// own list (services/listImport/apply.js). The caller has checked the teacher
// and the term, and has a transaction open.

const classQueries = require('../../queries/class.queries');
const bulkQueries = require('../../queries/bulk.queries');

/** -> the classes row */
async function insertClass(client, { school, grade, subject, teacherName, teacherId, termId, termName, schoolYearId }) {
  const { rows } = await client.query(classQueries.createClass, [school, grade, subject, teacherName, teacherId, termId, termName, schoolYearId]);
  return rows[0];
}

/** Everyone in the class's grade, school and year joins it. -> how many did */
async function enrollGrade(client, cls, schoolYearId) {
  const { rowCount } = await client.query(bulkQueries.enrollAllInGrade, [cls.class_id, cls.grade, cls.school, schoolYearId]);
  return rowCount;
}

module.exports = { insertClass, enrollGrade };
