// controllers/studentExport.controller.js: Students → Export.
const logger = require('../logger');
const { can } = require('../services/access/access');
const audit = require('../services/audit/auditLog');
const { MAX_STUDENTS, FORMATS, columnsFor, buildExport } = require('../services/students/exportStudents');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (res, status, message) => res.status(status).json({ status: 'failed', message });
const offered = (req) => columnsFor(req.user.school, (permission) => can(req, permission));

// GET /api/students/export/columns
const getColumns = async (req, res) => {
  try {
    const columns = await offered(req);
    return res.status(200).json({ status: 'success', data: { columns: columns.map(({ key, label, group, usual }) => ({ key, label, group, usual: Boolean(usual) })) } });
  } catch (error) {
    logger.error(error);
    return fail(res, 500, 'The columns couldn’t be loaded');
  }
};

// POST /api/students/export { studentIds, columns: [key], format: 'xlsx' | 'csv' }
const exportStudents = async (req, res) => {
  const { studentIds, columns: keys, format = 'xlsx' } = req.body || {};
  if (!FORMATS.includes(format)) return fail(res, 400, 'Choose Excel or CSV');
  if (!Array.isArray(studentIds) || studentIds.length === 0) return fail(res, 400, 'There are no students to export');
  if (studentIds.length > MAX_STUDENTS) return fail(res, 400, `Export up to ${MAX_STUDENTS} students at a time`);
  if (!studentIds.every((id) => typeof id === 'string' && UUID_RE.test(id))) return fail(res, 400, 'Choose students from the list');
  if (!Array.isArray(keys) || keys.length === 0) return fail(res, 400, 'Choose at least one column');
  try {
    const all = await offered(req);
    const columns = all.filter((c) => keys.includes(c.key));
    if (columns.length !== new Set(keys).size) return fail(res, 400, 'One of these columns is no longer there. Close this and open it again.');
    const ids = [...new Set(studentIds.map((id) => id.toLowerCase()))];
    const file = await buildExport(req.user.school, req.schoolYear?.schoolYearId || null, { studentIds: ids, columns, format });
    if (!file) return fail(res, 409, 'Some of these students are no longer on the list. Refresh and try again.');
    await audit.record({
      ...audit.actorOf(req), action: 'student.export', entityType: 'student',
      summary: `Exported ${ids.length} ${ids.length === 1 ? 'student' : 'students'}`,
      changes: [{ key: 'columns', label: 'Columns', before: null, after: columns.map((c) => c.label).join(', ') }],
    });
    res.setHeader('Content-Type', file.contentType);
    // No name here: the app and the website name the file after the grade and the day.
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(file.body);
  } catch (error) {
    logger.error(error);
    return fail(res, 500, 'The students couldn’t be exported');
  }
};

module.exports = { getColumns, exportStudents };
