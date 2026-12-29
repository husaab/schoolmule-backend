// services/spreadsheets/workbook.js
//
// An uploaded .xlsx made safe for ExcelJS to open. An .xlsx is a zip of XML,
// and a few kilobytes of it can ask for gigabytes: a part that unfolds a
// thousandfold, one merged range over the whole sheet, a dropdown or a named
// range on a million rows (ExcelJS makes an object of every cell in a range).
//
// So nothing uploaded reaches ExcelJS as it came. JSZip, which ExcelJS itself
// unzips with, says what is in the file; the few parts a list needs are
// unfolded within a budget, rid of everything that isn't cells, and packed
// again; ExcelJS opens that. Run it in the child process (isolated.js): what
// this misses may then cost the child, never the server.

const zlib = require('zlib');
const JSZip = require('jszip');

const MAX_UNZIPPED_BYTES = 25 * 1024 * 1024; // all the parts we unfold, together
const MAX_TAGS = 800_000; // in all of them: each becomes an object while it is read
const MAX_MERGES = 5000;
const MAX_MERGED_CELLS = 200_000;

class WorkbookError extends Error {
  /** @param {'UNREADABLE'|'TOO_BIG'} reason */
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
const unreadable = () => new WorkbookError('UNREADABLE');
const tooBig = () => new WorkbookError('TOO_BIG');

const NEEDED = /^(?:_rels\/\.rels|xl\/workbook\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/sharedStrings\.xml|xl\/styles\.xml|xl\/worksheets\/sheet\d+\.xml)$/;
const SHEET = /^xl\/worksheets\//;

/**
 * The end record has to be the last thing in the file and point at a directory
 * that ends exactly where it starts. Anything else (zip64, bytes in between or
 * in front, a second directory) is how one zip is two different files to two
 * readers, and no spreadsheet program writes a list that way.
 */
function assertPlainZip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from('PK\u0005\u0006', 'latin1'));
  if (buffer.length < 22 || buffer.toString('latin1', 0, 4) !== 'PK\u0003\u0004' || end < 0 || end + 22 > buffer.length) throw unreadable();
  const [disk, startDisk, here, entries, comment] = [4, 6, 8, 10, 20].map((at) => buffer.readUInt16LE(end + at));
  const [size, offset] = [12, 16].map((at) => buffer.readUInt32LE(end + at));
  if (disk || startDisk || here !== entries || entries === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw unreadable();
  if (offset + size !== end || end + 22 + comment !== buffer.length) throw unreadable();
  return entries;
}

/** A part's content, unfolded no further than `budget`. Its own statement of its size is not believed. */
function unfold(entry, budget) {
  const packed = entry._data?.compressedContent;
  const method = entry._data?.compression?.magic;
  if (!packed || typeof method !== 'string') throw unreadable();
  if (method === '\x00\x00') {
    if (packed.length > budget) throw tooBig();
    return Buffer.from(packed);
  }
  if (method !== '\x08\x00') throw unreadable();
  try {
    return zlib.inflateRawSync(packed, { maxOutputLength: Math.max(1, budget) });
  } catch (err) {
    throw err.code === 'ERR_BUFFER_TOO_LARGE' ? tooBig() : unreadable();
  }
}

const countTags = (part) => { let n = 0; for (let i = part.indexOf(0x3c); i >= 0; i = part.indexOf(0x3c, i + 1)) n += 1; return n; };

const columnNumber = (letters) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const columnLetters = (n) => (n > 26 ? columnLetters(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));

/** The merged ranges of a sheet, cut to the rows and columns that are read. */
function merges(xml, { maxColumns }) {
  let lastRow = 0;
  for (const [, r] of xml.matchAll(/<row\b[^>]*?\br\s*=\s*["'](\d{1,7})["']/g)) lastRow = Math.max(lastRow, Number(r));
  const out = [];
  let cells = 0;
  for (const [, ref] of xml.matchAll(/<(?:\w+:)?mergeCell\b[^>]*?\bref\s*=\s*["']([^"']*)["']/g)) {
    const range = /^\$?([A-Z]{1,3})\$?(\d{1,7}):\$?([A-Z]{1,3})\$?(\d{1,7})$/.exec(ref);
    if (!range) throw unreadable();
    const [left, right] = [columnNumber(range[1]), Math.min(columnNumber(range[3]), maxColumns)];
    const [top, bottom] = [Number(range[2]), Math.min(Number(range[4]), lastRow)];
    if (left > right || top > bottom || (left === right && top === bottom)) continue;
    cells += (right - left + 1) * (bottom - top + 1);
    out.push(`${columnLetters(left)}${top}:${columnLetters(right)}${bottom}`);
    if (out.length > MAX_MERGES || cells > MAX_MERGED_CELLS) throw tooBig();
  }
  return out;
}

const ROOT = /<(?:\w+:)?worksheet\b[^>]*>/;
const NAMES = /<(\w+:)?definedNames\b[\s\S]*?(?:<\/\1definedNames\s*>|$)/g;

/** A sheet's cells and its merges, and nothing else: no dropdowns, colour rules, links or drawings. */
function cellsOnly(xml, limits) {
  const root = ROOT.exec(xml)?.[0];
  if (!root) throw unreadable();
  const data = /<sheetData\b[^>]*?(?:\/>|>[\s\S]*?<\/sheetData\s*>)/.exec(xml)?.[0] || '<sheetData/>';
  const merged = merges(xml, limits);
  return `${root}${data}${merged.length ? `<mergeCells>${merged.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>` : ''}</worksheet>`;
}

/**
 * @param {Buffer} buffer the .xlsx as uploaded
 * @param {{ maxColumns?: number }} [limits]
 * @returns {Promise<Buffer>} an .xlsx of the same cells, safe to open
 * @throws {WorkbookError}
 */
async function cleanWorkbook(buffer, { maxColumns = 100 } = {}) {
  const entries = assertPlainZip(buffer);
  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw unreadable();
  }
  const files = Object.values(zip.files).filter((entry) => !entry.dir);
  if (files.length > entries) throw unreadable();

  const clean = new JSZip();
  let budget = MAX_UNZIPPED_BYTES;
  let tags = 0;
  for (const entry of files) {
    const name = entry.name.replace(/^\/+/, '');
    if (!NEEDED.test(name)) continue;
    const part = unfold(entry, budget);
    budget -= part.length;
    tags += countTags(part);
    if (budget <= 0 || tags > MAX_TAGS) throw tooBig();
    let xml = part.toString('utf8');
    if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) throw unreadable();
    if (name === 'xl/workbook.xml') xml = xml.replace(NAMES, '');
    if (SHEET.test(name)) xml = cellsOnly(xml, { maxColumns });
    clean.file(name, xml);
  }
  if (!clean.file('xl/workbook.xml')) throw unreadable();
  return clean.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
}

module.exports = { WorkbookError, cleanWorkbook };
