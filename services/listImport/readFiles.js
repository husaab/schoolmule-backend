// services/listImport/readFiles.js
//
// An uploaded .csv or .xlsx as rows of text, exactly as the school typed them.
// rows[i] is row i + 1 of the sheet (blank rows are kept as []), so a problem
// can be reported by the row number the admin sees in their own file.
//
// Not services/classroom/emailImport.js's parseSpreadsheet: that one lets
// ExcelJS guess at the types in a CSV, which drops the first zero of an OEN and
// turns a birth date into "Sun May 01 2016 00:00:00 GMT-0400".

const ExcelJS = require('exceljs');
const { cleanWorkbook, WorkbookError } = require('../spreadsheets/workbook');
const { inTurn, IsolatedError } = require('../spreadsheets/isolated');
const { describeSheet, otherHeadingRows } = require('./headings');
const { clip } = require('./profile');
const { MAX_SHEETS, MAX_ROWS, MAX_COLUMNS, MAX_FILLED_CELLS, MAX_CELL_CHARS, MAX_SHEET_CHARS } = require('./rules');

const MAX_ROW_NUMBER = MAX_ROWS * 20; // blank rows and titles included
const TITLE_ROWS = 20; // above the headings

class ImportError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const refuse = (code, message) => new ImportError(400, code, message);
// Never the file's name: it may be a child's, and request history keeps these sentences (middleware/observeRequest.js).
// Which file it was is on the error, as its place in the drop.
const badType = () => refuse('BAD_FILE_TYPE', "This file isn't a list we can read. Save it as .xlsx or .csv and try again.");
const unreadable = () => refuse('UNREADABLE_FILE', "We couldn't read this file. Save it as .xlsx or .csv and try again.");
const empty = () => refuse('EMPTY_FILE', 'This file is empty.');
const tooBig = () => refuse('FILE_TOO_BIG', 'This file holds more than we can read. Copy the list on its own into a new file and try again.');
const tooManyRows = () => refuse('TOO_MANY_ROWS', `This file has more than ${MAX_ROWS.toLocaleString('en-CA')} rows. Split it and bring in each part.`);

/** The last part of a path, without control characters. Multer hands an accented name over as latin1. */
function cleanFileName(raw) {
  let name = String(raw ?? '');
  // eslint-disable-next-line no-control-regex
  if (/[\x80-\xff]/.test(name) && !/[^\x00-\xff]/.test(name)) {
    const utf8 = Buffer.from(name, 'latin1').toString('utf8');
    if (!utf8.includes('\ufffd')) name = utf8;
  }
  name = name.split(/[\\/]/).pop().replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  // A long one is cut before its ending, which says what kind of file it is.
  const ending = /\.[a-z0-9]{1,8}$/i.exec(name)?.[0] ?? '';
  return name.length > 150 ? clip(name, 150 - ending.length) + ending : name || 'file';
}

const extensionOf = (name) => (/\.([a-z0-9]+)$/i.exec(name)?.[1] || '').toLowerCase();

/** A cell's text as it is kept: no control characters (Postgres refuses some), trimmed, not endless. */
const tidy = (text) => clip(String(text).toWellFormed().replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '').trim(), MAX_CELL_CHARS);

/** Rows by their place in the sheet -> rows[] with [] for the blank ones, or null when all are. */
function finish(placed) {
  const rows = [];
  let chars = 0;
  let filled = 0;
  let held = 0;
  for (const [number, cells] of placed) {
    if (number > MAX_ROW_NUMBER) throw tooManyRows();
    const row = cells.slice(0, MAX_COLUMNS).map(tidy);
    while (row.length && row[row.length - 1] === '') row.pop();
    if (!row.length) continue;
    held += 1;
    if (held > MAX_ROWS + TITLE_ROWS) throw tooManyRows(); // before anything looks at them
    for (const cell of row) if (cell) { filled += 1; chars += cell.length; }
    if (chars > MAX_SHEET_CHARS || filled > MAX_FILLED_CELLS) throw tooBig();
    while (rows.length < number - 1) rows.push([]);
    rows.push(row);
  }
  return rows.length ? rows : null;
}

// ── CSV ───

/** UTF-8, UTF-16 with its mark, or the Windows encoding Excel still writes. null when it isn't text. */
function decode(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  if (buffer.includes(0) || /^(?:PK\u0003\u0004|%PDF-|\{\\rtf|\xd0\xcf\x11\xe0)/.test(buffer.toString('latin1', 0, 8))) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('windows-1252').decode(buffer);
  }
}

/** The separator found most in the first lines, outside quotes. A comma unless another clearly is. */
function delimiterOf(text) {
  const head = text.slice(0, 5000).replace(/"[^"]*"/g, '');
  const count = (ch) => head.split(ch).length - 1;
  return [',', ';', '\t'].reduce((best, ch) => (count(ch) > count(best) ? ch : best));
}

/**
 * CSV text -> [[row number, cells]] for the rows that hold something. Written
 * out here because ExcelJS makes an object of every row and cell: 2 MB of bare
 * line breaks took it 600 MB. This keeps nothing it won't use and stops at the
 * first row too many. A quote only opens a cell at its start, as in Excel.
 */
function parseCsv(text, delimiter) {
  const placed = [];
  let row = [];
  let number = 1;
  let at = 0;
  const endRow = () => {
    if (row.some((cell) => cell.trim() !== '')) {
      if (number > MAX_ROW_NUMBER || placed.length >= MAX_ROW_NUMBER) throw tooManyRows();
      placed.push([number, row]);
    }
    row = [];
    number += 1;
  };
  const endCell = (cell) => { if (row.length < MAX_COLUMNS) row.push(cell); };

  while (at < text.length) {
    let cell = '';
    if (text[at] === '"') {
      at += 1;
      for (;;) {
        const close = text.indexOf('"', at);
        if (close < 0) throw unreadable(); // a quote nobody closed: the rest of the file would be one cell
        cell += text.slice(at, close);
        at = close + 1;
        if (text[at] !== '"') break;
        cell += '"'; // "" inside quotes is one "
        at += 1;
      }
    }
    const from = at;
    while (at < text.length && text[at] !== delimiter && text[at] !== '\n' && text[at] !== '\r') at += 1;
    cell += text.slice(from, at);
    endCell(/^="([^"]*)"?$/.exec(cell)?.[1] ?? cell); // how an export keeps a first zero: ="0123"

    if (text[at] === delimiter) {
      at += 1;
      if (at === text.length) endCell('');
      continue;
    }
    if (text[at] === '\r' && text[at + 1] === '\n') at += 1;
    at += 1;
    endRow();
  }
  if (row.length) endRow();
  return placed;
}

async function readCsv(buffer, name) {
  const text = decode(buffer);
  if (text === null) throw unreadable();
  const rows = finish(parseCsv(text, delimiterOf(text)));
  return rows ? [{ fileName: name, sheetName: null, rows }] : [];
}

// ── Workbooks ───

const two = (n) => String(n).padStart(2, '0');

/** A cell's value as the person sees it. ExcelJS keeps a date's day in UTC. */
function valueText(value, format) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return /^0{2,}$/.test(format || '') ? String(value).padStart(format.length, '0') : String(value);
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    if (value.getUTCFullYear() < 1901) return `${two(value.getUTCHours())}:${two(value.getUTCMinutes())}`; // a time of day
    return `${value.getUTCFullYear()}-${two(value.getUTCMonth() + 1)}-${two(value.getUTCDate())}`;
  }
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value.richText)) return value.richText.map((run) => run.text ?? '').join('');
  if ('text' in value) return valueText(value.text);
  return 'result' in value ? valueText(value.result, format) : ''; // a formula; an error (#N/A) has nothing to say
}

/** A title merged across is said once, in its first cell; a value merged down belongs to each row it covers. */
function cellText(cell) {
  const { master } = cell;
  if (master !== cell && (master.row === cell.row || master.col !== cell.col)) return '';
  return valueText(master.value, master.numFmt);
}

async function readWorkbook(buffer, name) {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(await cleanWorkbook(buffer, { maxColumns: MAX_COLUMNS }));
  } catch (err) {
    throw err instanceof WorkbookError && err.reason === 'TOO_BIG' ? tooBig() : unreadable();
  }
  const sheets = [];
  for (const sheet of workbook.worksheets) {
    if (sheets.length === MAX_SHEETS) break;
    if (sheet.state && sheet.state !== 'visible') continue;
    const placed = [];
    sheet.eachRow({ includeEmpty: false }, (row, number) => {
      const cells = [];
      for (let c = 1; c <= Math.min(row.cellCount, MAX_COLUMNS); c += 1) cells.push(cellText(row.getCell(c)));
      placed.push([number, cells]);
    });
    const rows = finish(placed);
    if (rows) sheets.push({ fileName: name, sheetName: tidy(sheet.name), rows });
  }
  return sheets;
}

/**
 * Reads the file here and now. Only for the child process (readAndDescribe) and
 * for files we made ourselves: see readUploads.
 * @param {{ buffer: Buffer, fileName: string }} file  the name decides the format and the content has to agree
 * @returns {Promise<Array<{ fileName: string, sheetName: string|null, rows: string[][] }>>} one or more sheets
 * @throws {ImportError}
 */
async function readFile({ buffer, fileName }) {
  const name = cleanFileName(fileName);
  const read = { csv: readCsv, xlsx: readWorkbook }[extensionOf(name)];
  if (!read) throw badType();
  if (!buffer || !buffer.length) throw empty();
  const sheets = await read(buffer, name);
  if (!sheets.length) throw empty();
  return sheets;
}

/**
 * What the child process does with a file (spreadsheets/child.js): its sheets,
 * each with everything the server needs to know about it already worked out.
 */
async function readAndDescribe(file) {
  return (await readFile(file)).map((sheet) => {
    const described = describeSheet(sheet.rows);
    if (described.rowCount > MAX_ROWS) throw tooManyRows();
    return { ...sheet, described, others: otherHeadingRows(sheet.rows, described.headerRow) };
  });
}

/** What went wrong, in words for the person who dropped it. */
function refusalOf(err) {
  if (!(err instanceof IsolatedError)) return err;
  if (err.refusal) return new ImportError(err.refusal.status, err.refusal.code, err.refusal.message);
  if (err.reason === 'BUSY') return new ImportError(503, 'BUSY', "We're reading other lists right now. Try again in a minute.");
  return err.reason === 'UNREADABLE' ? unreadable() : tooBig();
}

/**
 * All the files of one drop, each read in a process of its own: whatever is in
 * them, the server goes on. Either every file is read or the drop is refused,
 * and it is refused as busy before the first one is opened.
 * @param {Array<{ buffer: Buffer, fileName: string }>} files
 * @returns {Promise<Array<{ fileName, sheetName, rows, described, others }>>}
 * @throws {ImportError}  with `file`, the place in the drop of the one it is about (from 0)
 */
async function readUploads(files, limits) {
  try {
    return await inTurn('list', async (read) => {
      const sheets = [];
      for (const [place, { buffer, fileName }] of files.entries()) {
        try { sheets.push(...await read({ buffer, fileName: cleanFileName(fileName) }, limits)); } catch (err) { throw Object.assign(refusalOf(err), { file: place }); }
      }
      return sheets;
    });
  } catch (err) {
    throw refusalOf(err);
  }
}

module.exports = { ImportError, readFile, readAndDescribe, readUploads, cleanFileName, extensionOf, badType, tooManyRows };
