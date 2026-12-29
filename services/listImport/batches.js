// services/listImport/batches.js
//
// Drafts of "Bring in your lists": making one from uploaded files, showing it,
// and the admin's corrections. Nothing here touches a student, an account or a
// class. Every function takes the caller's own school; another school's batch is
// "not found".
//
// loadBatch() is what checking, applying and undoing start from: it returns
// the sheets with all their rows.

const db = require('../../config/database');
const { inTransaction } = require('../../utils/transaction');
const { MAX_ROWS, KINDS, BATCHES_LISTED, KEEP_ROWS_DAYS } = require('./rules');
const { ImportError, readFile, tooManyRows } = require('./readFiles');
const { describeSheet, findHeadingRow, dataRows } = require('./headings');
const { FIELDS, fieldOf } = require('./fields');
const { remapSheet, IMPORTED_KINDS } = require('./mapper');
const { flat } = require('./profile');
const { ALLOWED } = require('./values');
const { understand } = require('./understand');

const SAMPLE_ROWS = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = () => new ImportError(404, 'NOT_FOUND', "We can't find that import.");
const notADraft = () => new ImportError(409, 'NOT_A_DRAFT', 'This import is already done, so it can no longer be changed.');
const bad = (code, message) => new ImportError(400, code, message);

// ── Reading a batch ───

const BATCH = `b.batch_id, b.school::text AS school, b.school_year_id, b.created_by, b.status, b.summary, b.created_at, b.applied_at, b.undone_at`;
const SHEET = `s.sheet_id, s.file_name, s.sheet_name, s.kind, s.kind_source, s.header_row, s.columns, s.mapping, s.value_maps, s.row_count, s.ai`;
// The first rows that hold something, without fetching everyone's details to show five.
const SAMPLE = `(SELECT COALESCE(jsonb_agg(t.r ORDER BY t.n), '[]') FROM (
    SELECT e.r, e.n FROM jsonb_array_elements(s.rows) WITH ORDINALITY AS e(r, n)
     WHERE e.n > s.header_row AND jsonb_array_length(e.r) > 0 ORDER BY e.n LIMIT ${SAMPLE_ROWS}) t) AS sample`;

const toBatch = (row) => ({
  batchId: row.batch_id, school: row.school, schoolYearId: row.school_year_id, createdBy: row.created_by,
  status: row.status, summary: row.summary, createdAt: row.created_at, appliedAt: row.applied_at, undoneAt: row.undone_at,
});
const toSheet = (row) => ({
  sheetId: row.sheet_id, fileName: row.file_name, sheetName: row.sheet_name, kind: row.kind, kindSource: row.kind_source,
  headerRow: row.header_row, columns: row.columns, mapping: row.mapping, valueMaps: row.value_maps, rowCount: row.row_count, ai: row.ai,
});

async function batchRow(client, school, batchId, { lock = false } = {}) {
  if (!UUID_RE.test(String(batchId))) throw notFound();
  const { rows: [row] } = await client.query(
    `SELECT ${BATCH} FROM import_batches b WHERE b.batch_id = $1 AND b.school::text = $2${lock ? ' FOR UPDATE' : ''}`, [batchId, school]);
  if (!row) throw notFound();
  return toBatch(row);
}

/**
 * A batch with everything on its sheets, the rows included.
 * @returns {Promise<{ batchId, school, schoolYearId, createdBy, status, summary, createdAt, appliedAt, undoneAt, sheets: Array<{
 *   sheetId, fileName, sheetName, kind, kindSource, headerRow, rowCount, columns, mapping, valueMaps, ai, rows: string[][]|null }> }>}
 *   `rows` is null once they were cleared. `lock` holds the batch for the rest of `client`'s transaction.
 * @throws {ImportError} 404 NOT_FOUND, another school's batch included
 */
async function loadBatch(school, batchId, { client = db, lock = false } = {}) {
  const batch = await batchRow(client, school, batchId, { lock });
  const { rows } = await client.query(`SELECT ${SHEET}, s.rows FROM import_sheets s WHERE s.batch_id = $1 ORDER BY s.position`, [batchId]);
  return { ...batch, sheets: rows.map((row) => ({ ...toSheet(row), rows: row.rows })) };
}

/** A sheet as the admin sees it. */
const sheetView = (sheet, sample) => ({
  sheetId: sheet.sheetId, fileName: sheet.fileName, sheetName: sheet.sheetName, kind: sheet.kind, kindSource: sheet.kindSource,
  headerRow: sheet.headerRow, rowCount: sheet.rowCount,
  columns: sheet.columns.map(({ index, heading, type, filled, distinct, confidence }) => ({
    index, heading, type, filled, distinct, mappedTo: sheet.mapping[index] ?? null, confidence: confidence ?? null,
  })),
  valueMaps: sheet.valueMaps,
  sampleRows: sample,
  fields: FIELDS[sheet.kind],
});

/** GET /batches/:id */
async function getBatch(school, batchId) {
  const { batchId: id, status, summary, createdAt, appliedAt, undoneAt } = await batchRow(db, school, batchId);
  const { rows } = await db.query(`SELECT ${SHEET}, ${SAMPLE} FROM import_sheets s WHERE s.batch_id = $1 ORDER BY s.position`, [id]);
  return { batchId: id, status, createdAt, appliedAt, undoneAt, summary, sheets: rows.map((row) => sheetView(toSheet(row), row.sample)) };
}

/** GET /: the latest imports of the school. */
async function listBatches(school) {
  const { rows } = await db.query(
    `SELECT ${BATCH} FROM import_batches b WHERE b.school::text = $1 ORDER BY b.created_at DESC, b.batch_id LIMIT ${BATCHES_LISTED}`, [school]);
  return rows.map(toBatch).map(({ batchId, status, createdAt, appliedAt, undoneAt, summary }) => ({ batchId, status, createdAt, appliedAt, undoneAt, summary }));
}

// ── Making one ───

/** What a draft holds, for the list of imports: { files: ['a.csv'], rows: { students: 24, staff: 0, classes: 0 } } */
const draftSummary = (sheets) => ({
  files: [...new Set(sheets.map((s) => s.fileName))],
  rows: Object.fromEntries(IMPORTED_KINDS.map((kind) => [kind, sheets.filter((s) => s.kind === kind).reduce((n, s) => n + s.rowCount, 0)])),
});

/**
 * POST /batches: read the files, work out every sheet, keep a draft.
 * One file that can't be read refuses the whole drop, and says which.
 * @param {{ school: string, schoolYearId: string, userId: string, files: Array<{ buffer: Buffer, originalname: string }> }} drop
 */
async function createBatch({ school, schoolYearId, userId, files }) {
  const sheets = [];
  for (const file of files) sheets.push(...await readFile({ buffer: file.buffer, fileName: file.originalname })); // one at a time: a workbook takes memory to open
  for (const { fileName, rows } of sheets) if (dataRows(rows, findHeadingRow(rows)).length > MAX_ROWS) throw tooManyRows(fileName);

  const understood = await understand(sheets, { school, userId });
  const batchId = await inTransaction(async (client) => {
    const { rows: [batch] } = await client.query(
      'INSERT INTO import_batches (school, school_year_id, created_by, summary) VALUES ($1, $2, $3, $4) RETURNING batch_id',
      [school, schoolYearId, userId, JSON.stringify(draftSummary(understood))]);
    for (const [position, s] of understood.entries()) {
      await client.query(
        `INSERT INTO import_sheets (batch_id, position, file_name, sheet_name, kind, kind_source, header_row, columns, mapping, value_maps, rows, row_count, ai)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [batch.batch_id, position, s.fileName, s.sheetName, s.kind, s.kindSource, s.headerRow, JSON.stringify(s.columns), JSON.stringify(s.mapping),
          JSON.stringify(s.valueMaps), JSON.stringify(s.rows), s.rowCount, JSON.stringify(s.ai)]);
    }
    return batch.batch_id;
  });
  return getBatch(school, batchId);
}

// ── The admin's corrections ───

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The mapping after the admin's changes: columns they don't mention stay as they are, null unmaps one. */
function withMapping(kind, columns, current, changes) {
  if (!isObject(changes)) throw bad('BAD_MAPPING', 'Send which column goes to which field.');
  const known = new Set(columns.map((c) => String(c.index)));
  const mapping = { ...current };
  for (const [index, field] of Object.entries(changes)) {
    if (!known.has(index)) throw bad('BAD_MAPPING', "That column isn't on this sheet.");
    if (field === null) delete mapping[index];
    else if (typeof field === 'string' && fieldOf(kind, field)) mapping[index] = field;
    else throw bad('BAD_MAPPING', "That isn't something this kind of list can fill in.");
  }
  const seen = new Set();
  for (const field of Object.values(mapping)) {
    const { label, joins } = fieldOf(kind, field);
    if (seen.has(field) && !joins) throw bad('FIELD_TWICE', `Two columns can't both go to "${label}".`);
    seen.add(field);
  }
  return mapping;
}

/** The value maps after the admin's changes, for values that are on the sheet. */
function withValues(current, changes) {
  if (!isObject(changes)) throw bad('BAD_VALUES', 'Send what each value means.');
  const maps = Object.fromEntries(Object.entries(current).map(([name, map]) => [name, new Map(Object.entries(map))]));
  for (const [name, map] of Object.entries(changes)) {
    if (!isObject(map) || !Object.prototype.hasOwnProperty.call(maps, name)) throw bad('BAD_VALUES', 'No column of this sheet goes to that field.');
    for (const [text, value] of Object.entries(map)) {
      if (!maps[name].has(flat(text)) || (value !== null && !ALLOWED[name].includes(value))) throw bad('BAD_VALUES', "That value can't be used here.");
      maps[name].set(flat(text), value);
    }
  }
  return Object.fromEntries(Object.entries(maps).map(([name, map]) => [name, Object.fromEntries(map)]));
}

/** A sheet with the admin's changes put on it. Pure; `sheet` has its rows. */
function changeSheet(sheet, { kind, headerRow, mapping, valueMaps }) {
  if ([kind, headerRow, mapping, valueMaps].every((change) => change === undefined)) throw bad('NOTHING_TO_CHANGE', 'Say what to change.');
  if (kind !== undefined && !KINDS.includes(kind)) throw bad('BAD_KIND', 'Choose Students, Staff, Classes or Skip.');
  if (headerRow !== undefined && !(Number.isInteger(headerRow) && headerRow >= 0 && headerRow <= sheet.rows.length)) throw bad('BAD_HEADING_ROW', "That row isn't on this sheet.");

  const next = { ...sheet };
  if (headerRow !== undefined && headerRow !== sheet.headerRow) {
    const had = new Map(sheet.columns.map((c) => [c.index, c.confidence ?? null]));
    const described = describeSheet(sheet.rows, headerRow);
    Object.assign(next, described, { columns: described.columns.map((c) => ({ ...c, confidence: had.get(c.index) ?? null })) });
    const there = new Set(next.columns.map((c) => String(c.index)));
    next.mapping = Object.fromEntries(Object.entries(next.mapping).filter(([index]) => there.has(index)));
  }

  const kindChanged = kind !== undefined && kind !== sheet.kind;
  if (kindChanged) Object.assign(next, { kind, kindSource: 'admin' });
  // Skip leaves the mapping where it is, so choosing the same kind again brings it back.
  const fields = Object.values(next.mapping);
  const mapsThisKind = fields.length > 0 && fields.every((field) => fieldOf(next.kind, field));
  const again = (kindChanged && next.kind !== 'skip' && !(sheet.kind === 'skip' && mapsThisKind)) || (headerRow !== undefined && !fields.length);
  if (again) Object.assign(next, remapSheet({ kind: next.kind, rows: next.rows, headerRow: next.headerRow, previous: next.valueMaps }, next.columns));

  if (mapping !== undefined) {
    if (!FIELDS[next.kind].length) throw bad('BAD_MAPPING', 'Say what this list is first.');
    next.mapping = withMapping(next.kind, next.columns, next.mapping, mapping);
    next.columns = next.columns.map((c) => (String(c.index) in mapping ? { ...c, confidence: mapping[c.index] === null ? null : 1 } : c));
  }
  if (next.kind !== 'skip') next.valueMaps = remapSheet({ rows: next.rows, headerRow: next.headerRow, mapping: next.mapping, previous: next.valueMaps }, next.columns).valueMaps;
  if (valueMaps !== undefined) next.valueMaps = withValues(next.valueMaps, valueMaps);
  return next;
}

/** PATCH /batches/:id/sheets/:sheetId */
async function updateSheet(school, batchId, sheetId, changes) {
  await inTransaction(async (client) => {
    const batch = await loadBatch(school, batchId, { client, lock: true });
    const sheet = batch.sheets.find((s) => s.sheetId === String(sheetId).toLowerCase());
    if (!sheet) throw notFound();
    if (batch.status !== 'draft') throw notADraft();
    if (!sheet.rows) throw new ImportError(409, 'EXPIRED', `Lists are kept for ${KEEP_ROWS_DAYS} days. Drop the file in again.`);

    const next = changeSheet(sheet, isObject(changes) ? changes : {});
    await client.query(
      `UPDATE import_sheets SET kind = $2, kind_source = $3, header_row = $4, columns = $5, mapping = $6, value_maps = $7, row_count = $8 WHERE sheet_id = $1`,
      [sheet.sheetId, next.kind, next.kindSource, next.headerRow, JSON.stringify(next.columns), JSON.stringify(next.mapping), JSON.stringify(next.valueMaps), next.rowCount]);
    await client.query('UPDATE import_batches SET summary = $2 WHERE batch_id = $1',
      [batchId, JSON.stringify(draftSummary(batch.sheets.map((s) => (s === sheet ? next : s))))]);
  });
  return getBatch(school, batchId);
}

/** DELETE /batches/:id: only a draft; an applied one is undone instead. */
async function deleteDraft(school, batchId) {
  await inTransaction(async (client) => {
    const batch = await batchRow(client, school, batchId, { lock: true });
    if (batch.status !== 'draft') throw notADraft();
    await client.query('DELETE FROM import_batches WHERE batch_id = $1', [batchId]);
  });
  return { batchId };
}

/**
 * Lists hold families' details, so they aren't kept: after KEEP_ROWS_DAYS an
 * import loses its rows, and a draft nobody finished goes altogether.
 */
async function clearOldRows() {
  const old = `created_at < NOW() - make_interval(days => ${KEEP_ROWS_DAYS})`;
  const drafts = await db.query(`DELETE FROM import_batches WHERE status = 'draft' AND ${old}`);
  const sheets = await db.query(`UPDATE import_sheets SET rows = NULL WHERE rows IS NOT NULL AND batch_id IN (SELECT batch_id FROM import_batches WHERE ${old})`);
  return { drafts: drafts.rowCount || 0, sheets: sheets.rowCount || 0 };
}

module.exports = { createBatch, listBatches, getBatch, loadBatch, updateSheet, deleteDraft, clearOldRows, changeSheet };
