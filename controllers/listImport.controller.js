// controllers/listImport.controller.js: /api/list-import
//
// "Bring in your lists": the drop, what was understood, the admin's corrections,
// the check, bringing it in, inviting its people and undoing it. The school is
// always the signed-in admin's own, from their session. A new batch belongs to
// the school year they have selected, and keeps it whatever they select later.
const multer = require('multer');
const logger = require('../logger');
const audit = require('../services/audit/auditLog');
const { bareError } = require('../utils/bareError');
const batches = require('../services/listImport/batches');
const { checkBatch } = require('../services/listImport/check');
const { applyBatch } = require('../services/listImport/apply');
const { sendBatchInvites } = require('../services/listImport/invites');
const { undoBatch } = require('../services/listImport/undo');
const { ImportError, cleanFileName, extensionOf, badType } = require('../services/listImport/readFiles');
const { MAX_FILES, MAX_FILE_BYTES, listImportOn } = require('../services/listImport/rules');

// `file`: the place in the drop of the file it is about, from 0. Its name stays out of the message, which request history keeps.
const refuse = (res, { status, code, message, file }) => res.status(status).json({ status: 'failed', code, message, ...(file === undefined ? {} : { file }) });

/** Where LIST_IMPORT isn't on there is no such tool. Every admin page asks GET / whether there is, so that one says no without an error. */
const requireListImport = (req, res, next) => {
  if (listImportOn()) return next();
  if (req.method === 'GET' && req.path === '/') return res.json({ status: 'success', data: { enabled: false } });
  return refuse(res, { status: 404, code: 'NOT_FOUND', message: 'Not found.' });
};

const answer = (what, fn, status = 200) => async (req, res) => {
  try {
    return res.status(status).json({ status: 'success', data: await fn(req) });
  } catch (err) {
    if (err instanceof ImportError) return refuse(res, err);
    logger.error({ err: bareError(err), school: req.user.school }, `List import: could not ${what}`);
    return refuse(res, { status: 500, code: 'SERVER_ERROR', message: `Could not ${what}. Try again.` });
  }
};

// Which file of the drop is too big has to be noted while it is being read: the ones after it are read as well before multer says so.
const memory = multer.memoryStorage();
const storage = {
  _handleFile(req, file, done) {
    file.stream.once('limit', () => { req.tooBig ??= file.place; });
    memory._handleFile(req, file, done);
  },
  _removeFile: memory._removeFile,
};

const upload = multer({
  storage,
  // busboy flags a file that reaches the limit exactly, so allow one more byte.
  limits: { fileSize: MAX_FILE_BYTES + 1, files: MAX_FILES, fields: 5, fieldSize: 1024 },
  // By name here; readFiles.js then checks that the content agrees.
  fileFilter: (req, file, cb) => {
    file.place = req.filesSeen ?? 0;
    req.filesSeen = file.place + 1;
    return ['csv', 'xlsx'].includes(extensionOf(cleanFileName(file.originalname))) ? cb(null, true) : cb(Object.assign(badType(), { file: file.place }));
  },
}).array('files', MAX_FILES);

const UPLOAD_ERRORS = {
  LIMIT_FILE_SIZE: ['FILE_TOO_BIG', 'Each file has to be 2 MB or smaller.'],
  LIMIT_FILE_COUNT: ['TOO_MANY_FILES', `Bring in up to ${MAX_FILES} files at a time.`],
  LIMIT_UNEXPECTED_FILE: ['TOO_MANY_FILES', `Bring in up to ${MAX_FILES} files at a time.`],
};

/** The drop's files on req.files, every refusal in the API's envelope. */
const receiveFiles = (req, res, next) => upload(req, res, (err) => {
  if (err instanceof ImportError) return refuse(res, err);
  if (err) {
    const [code, message] = UPLOAD_ERRORS[err.code] || ['UNREADABLE_FILE', "We couldn't read this upload. Try again."];
    return refuse(res, { status: 400, code, message, file: err.code === 'LIMIT_FILE_SIZE' ? req.tooBig : undefined });
  }
  if (!req.files || !req.files.length) return refuse(res, { status: 400, code: 'NO_FILES', message: 'Choose a file to bring in.' });
  return next();
});

// GET /
const list = answer('load your imports', async (req) => ({ enabled: true, batches: await batches.listBatches(req.user.school) }));

// POST /batches (after receiveFiles): files, and `expected`, the kind of list they said they were bringing in
const create = answer('read these files', (req) => batches.createBatch({
  school: req.user.school, schoolYearId: req.schoolYear.schoolYearId, userId: req.user.userId, files: req.files, expected: req.body?.expected || undefined,
}), 201);

// GET /batches/:id
const get = answer('load this import', (req) => batches.getBatch(req.user.school, req.params.id));

// PATCH /batches/:id/sheets/:sheetId { kind?, mapping?, valueMaps?, headerRow? }
const updateSheet = answer('save that change', (req) => batches.updateSheet(req.user.school, req.params.id, req.params.sheetId, req.body));

// DELETE /batches/:id
const remove = answer('delete this import', (req) => batches.deleteDraft(req.user.school, req.params.id));

const record = (req, action, summary) => audit.record({ ...audit.actorOf(req), action, entityType: 'list_import', entityId: req.params.id, summary });
const say = ({ students, staff, parents, classes }) => `${students} students, ${staff} staff, ${parents} parents, ${classes} classes`;

// POST /batches/:id/check
const check = answer('check these lists', (req) => checkBatch(req.user.school, req.params.id));

// POST /batches/:id/apply { checkToken }
const apply = answer('bring these lists in', async (req) => {
  const out = await applyBatch({ school: req.user.school, batchId: req.params.id, checkToken: req.body?.checkToken });
  const created = Object.fromEntries(Object.entries(out.counts).map(([kind, n]) => [kind, n.created]));
  await record(req, 'list_import.apply', `Lists brought in: ${say(created)}`);
  return out;
});

// POST /batches/:id/invites { most? }: how many at a time, for a page that shows how far it is
const invite = answer('send the invitations', (req) => sendBatchInvites({ school: req.user.school, batchId: req.params.id, userId: req.user.userId, most: req.body?.most }));

// POST /batches/:id/undo
const undo = answer('undo this import', async (req) => {
  const out = await undoBatch({ school: req.user.school, batchId: req.params.id, userId: req.user.userId });
  if (out.status === 'undone') await record(req, 'list_import.undo', `Import undone: ${say(out.removed)} removed, ${out.kept.length} kept`);
  return out;
});

module.exports = { requireListImport, receiveFiles, list, create, get, updateSheet, remove, check, apply, invite, undo };
