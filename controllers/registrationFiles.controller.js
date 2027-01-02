// Files on forms.
//
// Families (no sign-in): reserve a place for one file of one question, send
// the file straight to Storage, then say it is done. Each file has a secret
// only that browser holds. Staff: a short link to one file, or all of a
// response's files as a zip, behind the form's own access rule.

const crypto = require('crypto');
const { Readable } = require('stream');
const archiver = require('archiver');
const db = require('../config/database');
const logger = require('../logger');
const publicQueries = require('../queries/registrationPublic.queries');
const { openSchoolBySlug } = require('../services/schools/publicSchool');
const q = require('../queries/formFiles.queries');
const fileStore = require('../services/forms/fileStore');
const cleanup = require('../services/forms/cleanup');
const { readFileName, contentsMatch } = require('../services/forms/fileTypes');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Unsent bytes one network may hold in a day: far past a school's open evening, short of filling our storage. */
const unsentLimit = () => (Number(process.env.FORM_UPLOAD_UNSENT_MB) || 2048) * 1024 * 1024;

const hashSecret = (secret) => crypto.createHash('sha256').update(String(secret ?? '')).digest('hex');
const megabytes = (bytes) => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
const fail = (res, status, message, code) => res.status(status).json({ status: 'failed', ...(code ? { code } : {}), message });

/** The published form at this address, or null. */
async function publishedForm({ schoolSlug, formSlug }) {
  const school = await openSchoolBySlug(schoolSlug);
  if (!school) return null;
  const { rows: [form] } = await db.query(publicQueries.selectPublishedForm, [school.school_code, formSlug]);
  return form || null;
}

/** POST /registration/public/:schoolSlug/:formSlug/uploads { fieldId, fileName, sizeBytes, mimeType } */
const reserveUpload = async (req, res) => {
  try {
    const form = await publishedForm(req.params);
    if (!form) return fail(res, 404, 'Form not found or not accepting submissions');
    const { fieldId, fileName, sizeBytes, mimeType } = req.body || {};
    const field = form.fields.find((f) => f.fieldId === fieldId && f.fieldType === 'file');
    if (!field) return fail(res, 400, 'This form has no place for that file. Refresh the page and try again.');

    const read = readFileName(fileName, mimeType);
    if (read.error) return fail(res, 400, read.error, 'FILE_TYPE');
    const size = Number(sizeBytes);
    if (!Number.isSafeInteger(size) || size <= 0) return fail(res, 400, 'This file is empty.', 'FILE_EMPTY');
    const max = fileStore.maxBytes();
    if (size > max) return fail(res, 413, `This file is ${megabytes(size)}. The largest file this form takes is ${megabytes(max)}.`, 'FILE_TOO_LARGE');

    const { rows: [unsent] } = await db.query(q.sumUnsent, [req.ip || null]);
    if (Number(unsent.bytes) + size > unsentLimit()) {
      logger.warn({ formId: form.form_id }, 'Form files: a network reached its daily limit of unsent uploads');
      return fail(res, 429, 'Too many uploads from this network. Please try again later.', 'BUSY');
    }

    const fileId = crypto.randomUUID();
    const secret = crypto.randomBytes(24).toString('base64url');
    const path = `${form.school}/${form.form_id}/${fileId}.${read.ext}`;
    const link = await fileStore.uploadLink(path);
    await db.query(q.insertFile, [
      fileId, form.school, form.form_id, field.fieldId, field.label, read.name, read.mime, size, path, hashSecret(secret), req.ip || null,
    ]);
    return res.status(201).json({
      status: 'success',
      data: { fileId, secret, fileName: read.name, upload: { ...link, contentType: read.mime } },
    });
  } catch (error) {
    logger.error({ err: error }, 'Form files: could not start an upload');
    return fail(res, 500, 'The upload couldn’t start. Please try again.');
  }
};

/** The caller's own unsent file on this form, or null. */
async function ownUnsent(req) {
  const form = await publishedForm(req.params);
  if (!form || !UUID_RE.test(req.params.fileId)) return null;
  const { rows: [file] } = await db.query(q.selectUnsent, [req.params.fileId, form.form_id, hashSecret(req.body?.secret)]);
  return file || null;
}

/** POST …/uploads/:fileId/complete { secret }: checks what actually arrived. */
const completeUpload = async (req, res) => {
  try {
    const file = await ownUnsent(req);
    if (!file) return fail(res, 404, 'That upload is gone. Add the file again.', 'FILE_GONE');
    if (file.status === 'pending') {
      const stored = await fileStore.inspect(file.storage_path);
      if (!stored) return fail(res, 409, 'The file didn’t arrive. Please try again.', 'FILE_NOT_ARRIVED');
      const ext = file.storage_path.split('.').pop();
      const tooLarge = stored.size > fileStore.maxBytes();
      if (!(stored.size > 0) || tooLarge || !contentsMatch(ext, stored.head)) {
        await db.query(q.deleteUnsent, [file.file_id, file.form_id, file.secret_hash]);
        await cleanup.drainSoon();
        return fail(res, 400, tooLarge ? 'This file is too large.' : 'This file can’t be opened as what its name says it is. Check it, then add it again.', 'FILE_CONTENTS');
      }
      await db.query(q.markUploaded, [file.file_id, stored.size]);
    }
    return res.status(200).json({ status: 'success', data: { fileId: file.file_id } });
  } catch (error) {
    logger.error({ err: error, fileId: req.params.fileId }, 'Form files: could not check an upload');
    return fail(res, 500, 'The upload couldn’t be checked. Please try again.');
  }
};

/** POST …/uploads/:fileId/remove { secret }: the family took a file off before sending. */
const removeUpload = async (req, res) => {
  try {
    const file = await ownUnsent(req);
    if (file) {
      await db.query(q.deleteUnsent, [file.file_id, file.form_id, file.secret_hash]);
      await cleanup.drainSoon();
    }
    return res.status(200).json({ status: 'success' });
  } catch (error) {
    logger.error({ err: error, fileId: req.params.fileId }, 'Form files: could not remove an upload');
    return fail(res, 500, 'The file couldn’t be removed.');
  }
};

// ─── Staff ───────────────────────────────────────────────────────────

/** GET /registration/submissions/:submissionId/files/:fileId: a link that works for five minutes. */
const getFileLink = async (req, res) => {
  try {
    const { submissionId, fileId } = req.params;
    if (!UUID_RE.test(fileId)) return fail(res, 404, 'File not found');
    const { rows: [file] } = await db.query(q.selectSubmissionFile, [submissionId, fileId, req.user.school]);
    if (!file) return fail(res, 404, 'File not found');
    const url = await fileStore.readLink(file.storage_path);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      status: 'success',
      data: { url, fileName: file.file_name, mimeType: file.content_type, expiresInSeconds: fileStore.LINK_SECONDS },
    });
  } catch (error) {
    logger.error({ err: error, fileId: req.params.fileId }, 'Form files: could not open a file');
    return fail(res, 500, 'The file couldn’t be opened. Please try again.');
  }
};

const folderName = (label) => label.replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '').slice(0, 80) || 'Files';

/** Names in the zip: a folder per question, and "scan (2).pdf" when a name repeats. */
function zipNames(files) {
  const used = new Set();
  return files.map((f) => {
    const dot = f.file_name.lastIndexOf('.');
    const base = f.file_name.slice(0, dot).replace(/[\\/]/g, ' ');
    const ext = f.file_name.slice(dot);
    let name = `${folderName(f.field_label)}/${base}${ext}`;
    for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${folderName(f.field_label)}/${base} (${n})${ext}`;
    used.add(name.toLowerCase());
    return name;
  });
}

/** GET /registration/submissions/:submissionId/files.zip: streamed one file at a time, never held in memory. */
const downloadAllFiles = async (req, res) => {
  const { submissionId } = req.params;
  let archive = null;
  try {
    const { rows: files } = await db.query(q.selectSubmissionFiles, [submissionId, req.user.school]);
    if (files.length === 0) return fail(res, 404, 'This response has no files');
    const names = zipNames(files);
    // The first file is opened before the headers go, so a storage problem is still a plain error.
    let next = await fileStore.openStream(files[0].storage_path);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="form-files.zip"');
    res.setHeader('Cache-Control', 'no-store');
    archive = archiver('zip', { store: true });
    let closed = false;
    let current = null;
    res.on('close', () => { closed = true; archive.abort(); current?.destroy(); });
    const failed = new Promise((_, reject) => { archive.on('error', reject); });
    failed.catch(() => {});
    archive.pipe(res);
    for (let i = 0; i < files.length && !closed; i += 1) {
      const stream = Readable.fromWeb(next ?? await fileStore.openStream(files[i].storage_path));
      next = null;
      current = stream;
      const added = new Promise((resolve, reject) => {
        archive.once('entry', resolve);
        stream.once('error', reject);
        res.once('close', resolve);
      });
      archive.append(stream, { name: names[i] });
      await Promise.race([added, failed]);
    }
    if (!closed) await archive.finalize();
    return undefined;
  } catch (error) {
    logger.error({ err: error, submissionId }, 'Form files: could not zip a response’s files');
    if (!res.headersSent) return fail(res, 500, 'The files couldn’t be downloaded. Please try again.');
    // Cut the download short so it shows as failed, not as a zip with files missing.
    res.destroy();
    return undefined;
  }
};

module.exports = { reserveUpload, completeUpload, removeUpload, getFileLink, downloadAllFiles, hashSecret, zipNames };
