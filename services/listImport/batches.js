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
const { MAX_OPEN_DRAFTS, MAX_DROP_ROWS, DROP_HELD_MINUTES, KINDS, BATCHES_LISTED, KEEP_ROWS_DAYS } = require('./rules');
const { ImportError, readUploads } = require('./readFiles');
const { describeGently, dataRows } = require('./headings');
const { FIELDS, fieldOf } = require('./fields');
const { remapSheet, nameColumn, nameOrderOf, IMPORTED_KINDS, NAME_ORDERS } = require('./mapper');
const { flat } = require('./profile');
const { ALLOWED } = require('./values');
const { ENCODING_UNSURE } = require('./plan');
const { understand } = require('./understand');

const SAMPLE_ROWS = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = () => new ImportError(404, 'NOT_FOUND', "We can't find that import.");
const notADraft = () => new ImportError(409, 'NOT_A_DRAFT', 'This import is already done, so it can no longer be changed.');
const expired = () => new ImportError(409, 'EXPIRED', `Lists are kept for ${KEEP_ROWS_DAYS} days. Drop the file in again.`);
const bad = (code, message) => new ImportError(400, code, message);

// ── Reading a batch ───

const BATCH = `b.batch_id, b.school::text AS school, b.school_year_id, b.created_by, b.status, b.summary, b.created_at, b.checked_as, b.checked_columns, b.applied_at, b.undone_at, COALESCE(b.busy_until > NOW(), FALSE) AS busy`;
// Without its rows, which may be megabytes: asking whether they are there doesn't read them.
const SHEET = `s.sheet_id, s.file_name, s.sheet_name, s.kind, s.kind_source, s.header_row, s.skipped_above, s.columns, s.mapping, s.value_maps, s.name_order, s.row_count, s.text_unsure, s.ai, s.rows IS NULL AS cleared`;
/** The first rows under the headings, for the admin's screen. */
const sampleOf = ({ rows, headerRow }) => dataRows(rows, headerRow).slice(0, SAMPLE_ROWS);

const toBatch = (row) => ({
  batchId: row.batch_id, school: row.school, schoolYearId: row.school_year_id, createdBy: row.created_by,
  status: row.status, summary: row.summary, createdAt: row.created_at, checkedAs: row.checked_as, checkedColumns: row.checked_columns, appliedAt: row.applied_at, undoneAt: row.undone_at, busy: row.busy,
});
const toSheet = (row) => ({
  sheetId: row.sheet_id, fileName: row.file_name, sheetName: row.sheet_name, kind: row.kind, kindSource: row.kind_source,
  headerRow: row.header_row, skippedAbove: row.skipped_above, columns: row.columns, mapping: row.mapping, valueMaps: row.value_maps, nameOrder: row.name_order, rowCount: row.row_count, textUnsure: row.text_unsure, ai: row.ai, cleared: row.cleared,
});

/** @param {{ lock?: boolean|'NOWAIT' }} [how]  hold it for the rest of the transaction; NOWAIT: or fail at once (55P03) when somebody has it */
async function batchRow(client, school, batchId, { lock = false } = {}) {
  if (!UUID_RE.test(String(batchId))) throw notFound();
  const { rows: [row] } = await client.query(
    `SELECT ${BATCH} FROM import_batches b WHERE b.batch_id = $1 AND b.school::text = $2 AND b.status <> 'reading'${lock ? ` FOR UPDATE${lock === 'NOWAIT' ? ' NOWAIT' : ''}` : ''}`, [batchId, school]);
  if (!row) throw notFound();
  return toBatch(row);
}

/**
 * A batch with everything on its sheets, and the rows of those that are brought in.
 * @returns {Promise<{ batchId, school, schoolYearId, createdBy, status, summary, createdAt, checkedAs, checkedColumns, appliedAt, undoneAt, busy, sheets: Array<{
 *   sheetId, fileName, sheetName, kind, kindSource, headerRow, skippedAbove, rowCount, columns, mapping, valueMaps, nameOrder, textUnsure, ai, cleared, rows?: string[][] }> }>}
 *   `cleared`: the rows are gone. `lock` holds the batch for the rest of `client`'s transaction.
 * @throws {ImportError} 404 NOT_FOUND, another school's batch included
 */
async function loadBatch(school, batchId, { client = db, lock = false } = {}) {
  const batch = await batchRow(client, school, batchId, { lock });
  const { rows } = await client.query(`SELECT ${SHEET} FROM import_sheets s WHERE s.batch_id = $1 ORDER BY s.position`, [batchId]);
  const sheets = [];
  for (const row of rows) { // one full sheet at a time: each is read on its own, with other requests in between
    const wanted = IMPORTED_KINDS.includes(row.kind) && !row.cleared;
    const { rows: [held] } = wanted ? await client.query('SELECT rows FROM import_sheets WHERE sheet_id = $1', [row.sheet_id]) : { rows: [{}] };
    sheets.push({ ...toSheet(row), ...held });
  }
  return { ...batch, sheets };
}

/** A sheet as the admin sees it. */
const sheetView = (sheet, sample) => ({
  sheetId: sheet.sheetId, fileName: sheet.fileName, sheetName: sheet.sheetName, kind: sheet.kind, kindSource: sheet.kindSource,
  headerRow: sheet.headerRow, skippedAbove: sheet.skippedAbove, rowCount: sheet.rowCount,
  columns: sheet.columns.map(({ index, heading, type, filled, distinct, confidence }) => ({
    index, heading, type, filled, distinct, mappedTo: sheet.mapping[index] ?? null, confidence: confidence ?? null,
  })),
  valueMaps: sheet.valueMaps,
  nameOrder: sheet.nameOrder,
  sampleRows: sample,
  notes: sheet.textUnsure ? [{ code: 'ENCODING_UNSURE', message: ENCODING_UNSURE }] : [],
  fields: FIELDS[sheet.kind],
});

/** Accounts this batch made, staff first, that nobody has invited yet and that have never been used. $1 batch_id, $2 school */
const selectUninvited = `
  SELECT u.user_id, u.email, u.first_name, u.last_name, u.school, u.role
    FROM import_records r JOIN users u ON u.user_id = r.entity_id
   WHERE r.batch_id = $1 AND r.entity = 'user' AND r.invited_at IS NULL
     AND u.school::text = $2 AND u.password = '!' AND u.last_login_at IS NULL AND NOT u.is_archived
     AND NOT EXISTS (SELECT 1 FROM password_reset_tokens t WHERE t.user_id = u.user_id)
   ORDER BY u.role::text = 'PARENT', u.last_name, u.first_name, u.user_id`;
const uninvitedPeople = async (school, batchId, client = db) => (await client.query(selectUninvited, [batchId, school])).rows;

/** GET /batches/:id */
async function getBatch(school, batchId) {
  const batch = await batchRow(db, school, batchId);
  const { undone = null, ...summary } = batch.summary;
  const [{ rows }, { rows: [year] }, uninvited] = await Promise.all([
    db.query(`SELECT ${SHEET}, s.sample FROM import_sheets s WHERE s.batch_id = $1 ORDER BY s.position`, [batchId]),
    db.query('SELECT school_year_id AS id, label FROM school_years WHERE school_year_id = $1', [batch.schoolYearId]),
    batch.status === 'applied' ? uninvitedPeople(school, batchId) : [],
  ]);
  return {
    batchId: batch.batchId, status: batch.status, createdAt: batch.createdAt, appliedAt: batch.appliedAt, undoneAt: batch.undoneAt,
    schoolYear: year, summary,
    ...(batch.appliedAt ? { invitesPending: uninvited.length } : {}),
    ...(undone ? { undone } : {}),
    sheets: rows.map((row) => sheetView(toSheet(row), row.sample)),
  };
}

/** GET /: the latest imports of the school, without the lists of rows and people each keeps. */
async function listBatches(school) {
  const { rows } = await db.query(
    `SELECT b.batch_id, b.status, b.created_at, b.applied_at, b.undone_at, (b.summary #- '{leftOut,problems}' #- '{undone,kept}') - '{makeSure,withoutValue}'::text[] AS summary
       FROM import_batches b WHERE b.school::text = $1 AND b.status <> 'reading' ORDER BY b.created_at DESC, b.batch_id LIMIT ${BATCHES_LISTED}`, [school]);
  return rows.map(toBatch).map(({ batchId, status, createdAt, appliedAt, undoneAt, summary }) => ({ batchId, status, createdAt, appliedAt, undoneAt, summary }));
}

// ── Making one ───

/** What a draft holds, for the list of imports: { files: ['a.csv'], rows: { students: 24, staff: 0, parents: 0, classes: 0 } } */
const draftSummary = (sheets) => ({
  files: [...new Set(sheets.map((s) => s.fileName))],
  rows: Object.fromEntries(IMPORTED_KINDS.map((kind) => [kind, sheets.filter((s) => s.kind === kind).reduce((n, s) => n + s.rowCount, 0)])),
});

/** A list that is brought in is read row by row, and again when it comes in: a drop has room for so many of each kind. */
function assertRoomForRows(sheets) {
  for (const [kind, most] of Object.entries(MAX_DROP_ROWS)) {
    const rows = sheets.filter((s) => s.kind === kind).reduce((n, s) => n + s.rowCount, 0);
    if (rows > most) throw bad('TOO_MANY_ROWS', `These lists have ${rows.toLocaleString('en-CA')} rows of ${kind}. Bring in up to ${most.toLocaleString('en-CA')} at a time.`);
  }
}

/** Lists are families' details: a school keeps only a few it hasn't finished with. */
async function assertRoomForDraft(school) {
  const { rows: [{ open }] } = await db.query("SELECT count(*)::int AS open FROM import_batches WHERE school::text = $1 AND status = 'draft'", [school]);
  if (open >= MAX_OPEN_DRAFTS) {
    throw new ImportError(409, 'TOO_MANY_DRAFTS', `You have ${open} imports you haven't finished. Finish the oldest one or throw it away, then bring in more.`);
  }
}
/** One at a time for a school, until the caller's transaction ends. */
const lockImports = (client, school) => client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`list-import:${school}`]);

// A school has one drop at a time, so that it can't hold up every other
// school's. Its place is the import itself, marked 'reading': there can be one
// (import_batches_reading_idx), and one that nobody is reading any more is taken
// over under a new id, so whoever had it can't finish. $1 school, $2 school_year_id, $3 created_by
const takePlace = `
  INSERT INTO import_batches (school, school_year_id, created_by, status, busy_until)
  VALUES ($1, $2, $3, 'reading', NOW() + make_interval(mins => ${DROP_HELD_MINUTES}))
  ON CONFLICT (school) WHERE status = 'reading' DO UPDATE
    SET batch_id = gen_random_uuid(), school_year_id = EXCLUDED.school_year_id, created_by = EXCLUDED.created_by, created_at = NOW(), busy_until = EXCLUDED.busy_until
    WHERE import_batches.busy_until <= NOW()
  RETURNING batch_id`;
const letGo = "DELETE FROM import_batches WHERE batch_id = $1 AND status = 'reading'";
const keepAsDraft = "UPDATE import_batches SET status = 'draft', busy_until = NULL, summary = $2 WHERE batch_id = $1 AND status = 'reading'";
const inProgress = () => new ImportError(409, 'DROP_IN_PROGRESS', 'Your school is bringing in other files right now. Wait until they are read, then try again.');

/**
 * POST /batches: read the files, work out every sheet, keep a draft.
 * One file that can't be read refuses the whole drop, and says which.
 * @param {{ school: string, schoolYearId: string, userId: string, files: Array<{ buffer: Buffer, originalname: string }>, expected?: string }} drop
 *   expected: the kind of list they said they were bringing in
 */
async function createBatch({ school, schoolYearId, userId, files, expected }) {
  if (expected !== undefined && !IMPORTED_KINDS.includes(expected)) throw bad('BAD_KIND', 'Choose Students, Staff, Parents or Classes.');
  const { rows: [place] } = await db.query(takePlace, [school, schoolYearId, userId]);
  if (!place) throw inProgress();
  const batchId = place.batch_id;
  try {
    await assertRoomForDraft(school); // nobody else at the school can add one meanwhile
    const sheets = await readUploads(files.map((file) => ({ buffer: file.buffer, fileName: file.originalname })));
    const understood = await understand(sheets, { school, userId }, expected);
    assertRoomForRows(understood);
    await inTransaction(async (client) => {
      const { rowCount: ours } = await client.query(keepAsDraft, [batchId, JSON.stringify(draftSummary(understood))]);
      if (!ours) throw inProgress(); // it took so long that another drop has the place
      for (const [position, s] of understood.entries()) {
        await client.query(
          `INSERT INTO import_sheets (batch_id, position, file_name, sheet_name, kind, kind_source, header_row, skipped_above, columns, mapping, value_maps, name_order, rows, row_count, ai, sample, text_unsure)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
          [batchId, position, s.fileName, s.sheetName, s.kind, s.kindSource, s.headerRow, s.skippedAbove, JSON.stringify(s.columns), JSON.stringify(s.mapping),
            JSON.stringify(s.valueMaps), s.nameOrder, JSON.stringify(s.rows), s.rowCount, JSON.stringify(s.ai), JSON.stringify(sampleOf(s)), Boolean(s.textUnsure)]);
      }
    });
  } catch (err) {
    // If even this fails, the place is free again when its time is up.
    await db.query(letGo, [batchId]).catch(() => {});
    throw err;
  }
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

/** A sheet with the admin's changes put on it. `sheet` has its rows. */
async function changeSheet(sheet, { kind, headerRow, mapping, valueMaps, nameOrder }) {
  if ([kind, headerRow, mapping, valueMaps, nameOrder].every((change) => change === undefined)) throw bad('NOTHING_TO_CHANGE', 'Say what to change.');
  if (kind !== undefined && !KINDS.includes(kind)) throw bad('BAD_KIND', 'Choose Students, Staff, Parents, Classes or Skip.');
  if (headerRow !== undefined && !(Number.isInteger(headerRow) && headerRow >= 0 && headerRow <= sheet.rows.length)) throw bad('BAD_HEADING_ROW', "That row isn't on this sheet.");

  const next = { ...sheet };
  if (headerRow !== undefined && headerRow !== sheet.headerRow) {
    const had = new Map(sheet.columns.map((c) => [c.index, c.confidence ?? null]));
    const described = await describeGently(sheet.rows, headerRow);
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

  // What was said about one column of names says nothing about another.
  if (next.kind !== 'skip' && (next.headerRow !== sheet.headerRow || nameColumn(next) !== nameColumn(sheet) || !next.nameOrder)) next.nameOrder = nameOrderOf(next, next.columns);
  if (nameOrder !== undefined) {
    if (!NAME_ORDERS.includes(nameOrder) || !next.nameOrder) throw bad('BAD_NAME_ORDER', 'Say how the names are written, on a list of students or staff with the whole name in one column.');
    next.nameOrder = nameOrder;
  }
  return next;
}

/** PATCH /batches/:id/sheets/:sheetId. Only that sheet is loaded with its rows. */
async function updateSheet(school, batchId, sheetId, changes) {
  await inTransaction(async (client) => {
    const batch = await batchRow(client, school, batchId, { lock: true });
    if (!UUID_RE.test(String(sheetId))) throw notFound();
    const { rows: [row] } = await client.query(`SELECT ${SHEET}, s.rows FROM import_sheets s WHERE s.batch_id = $1 AND s.sheet_id = $2`, [batchId, sheetId]);
    if (!row) throw notFound();
    if (batch.status !== 'draft') throw notADraft();
    if (!row.rows) throw expired();

    const next = await changeSheet({ ...toSheet(row), rows: row.rows }, isObject(changes) ? changes : {});
    await client.query(
      `UPDATE import_sheets SET kind = $2, kind_source = $3, header_row = $4, columns = $5, mapping = $6, value_maps = $7, row_count = $8, skipped_above = $9, name_order = $10, sample = $11 WHERE sheet_id = $1`,
      [sheetId, next.kind, next.kindSource, next.headerRow, JSON.stringify(next.columns), JSON.stringify(next.mapping), JSON.stringify(next.valueMaps), next.rowCount, next.skippedAbove, next.nameOrder, JSON.stringify(sampleOf(next))]);
    const { rows: all } = await client.query('SELECT file_name, kind, row_count FROM import_sheets WHERE batch_id = $1 ORDER BY position', [batchId]);
    const sheets = all.map((s) => ({ fileName: s.file_name, kind: s.kind, rowCount: s.row_count }));
    assertRoomForRows(sheets);
    await client.query('UPDATE import_batches SET summary = summary || $2, checked_as = NULL, checked_at = NULL WHERE batch_id = $1', [batchId, JSON.stringify(draftSummary(sheets))]);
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

const CLEAR_AT_ONCE = 100;
/** "Our kids 2026.xlsx" -> "list.xlsx": what kind of file it was. */
const plainFile = (name) => (/\.csv$/i.test(name) ? 'list.csv' : 'list.xlsx');

/** What stays of a column once the rows go: which one it was, and how it was filled. Its heading may name someone. */
const plainColumn = ({ index, type, filled, distinct, confidence }) => ({ index, heading: null, type, filled, distinct, confidence });

/**
 * Lists hold families' details, so they aren't kept: after KEEP_ROWS_DAYS an
 * import loses its rows and every text taken from its files, and a draft nobody
 * finished goes altogether.
 */
async function clearOldRows() {
  const old = `created_at < NOW() - make_interval(days => ${KEEP_ROWS_DAYS})`;
  const { rowCount: drafts } = await db.query(`DELETE FROM import_batches WHERE status IN ('draft', 'reading') AND ${old}`);
  let sheets = 0;
  for (;;) {
    const { rows } = await db.query(
      `SELECT sheet_id, file_name, columns FROM import_sheets
        WHERE rows IS NOT NULL AND batch_id IN (SELECT batch_id FROM import_batches WHERE ${old}) LIMIT ${CLEAR_AT_ONCE}`);
    for (const row of rows) {
      // The tab, the headings and the values an admin matched may all name someone.
      await db.query("UPDATE import_sheets SET rows = NULL, sample = '[]', file_name = $2, sheet_name = NULL, columns = $3, value_maps = '{}' WHERE sheet_id = $1",
        [row.sheet_id, plainFile(row.file_name), JSON.stringify(row.columns.map(plainColumn))]);
    }
    sheets += rows.length;
    if (rows.length < CLEAR_AT_ONCE) break;
  }
  await db.query(
    `UPDATE import_batches b SET summary = jsonb_set(b.summary, '{files}', COALESCE((SELECT jsonb_agg(DISTINCT s.file_name) FROM import_sheets s WHERE s.batch_id = b.batch_id), '[]'))
      WHERE ${old} AND b.summary ? 'files' AND NOT b.summary->'files' <@ '["list.csv", "list.xlsx"]'`);
  // What it left out, what there is to make sure of and what an undo kept name people as well.
  await db.query(`UPDATE import_batches SET summary = (summary #- '{leftOut,problems}') - '{makeSure,withoutValue}'::text[] WHERE ${old} AND (summary #> '{leftOut,problems}' IS NOT NULL OR summary ?| '{makeSure,withoutValue}')`);
  await db.query(`UPDATE import_batches SET summary = summary #- '{undone,kept}' WHERE undone_at < NOW() - make_interval(days => ${KEEP_ROWS_DAYS}) AND summary #> '{undone,kept}' IS NOT NULL`);
  return { drafts: drafts || 0, sheets };
}

module.exports = { createBatch, listBatches, getBatch, loadBatch, batchRow, uninvitedPeople, updateSheet, deleteDraft, clearOldRows, lockImports, notADraft, expired };
