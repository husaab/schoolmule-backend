// services/spreadsheets/workbook.js
//
// An uploaded .xlsx made safe for ExcelJS to open. An .xlsx is a zip of XML,
// and a few kilobytes of it can ask for gigabytes: a part that unfolds a
// thousandfold, one merged range over the whole sheet, a dropdown or a named
// range on a million rows (ExcelJS makes an object of every cell in a range).
//
// So nothing uploaded reaches ExcelJS as it came. JSZip, which ExcelJS itself
// unzips with, says what is in the file; the few parts a list needs are
// unfolded within a budget and written out again tag by tag, with only what a
// list is made of: the cells, and merges cut to size. Written out, not cut out:
// taking a piece away can put together another one. ExcelJS opens the result.
// Run it in the child process (isolated.js): what this misses may then cost
// the child, never the server.

const zlib = require('zlib');
const JSZip = require('jszip');

const MAX_UNZIPPED_BYTES = 25 * 1024 * 1024; // all the parts we unfold, together
const MAX_TAGS = 800_000; // in all of them: each becomes an object while it is read
const MAX_MERGES = 5000;
const MAX_MERGED_CELLS = 200_000;
const MAX_ROW = 1_048_576;
const MAX_TAG_CHARS = 2000; // of one we keep
const MAX_SKIPPED_TAG_CHARS = 20_000; // of one we leave out: a colour rule or a dropdown lists every range it is on
const SMALL_TAG_CHARS = 200;
const TIME_MS = 2000; // for all of it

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

/** What is spent on one workbook: throws once it is over. */
function budgetOf({ timeMs = TIME_MS } = {}) {
  const until = Date.now() + timeMs;
  let tags = 0;
  return {
    /** One tag more, this long. The clock is read for every tag that takes time to read. */
    spend(length) { tags += 1; if (tags > MAX_TAGS || ((length > SMALL_TAG_CHARS || tags % 256 === 0) && Date.now() > until)) throw tooBig(); },
  };
}

/**
 * The tags of a piece of XML in one pass: { kind: 'open'|'close'|'single', name,
 * source, before }, `before` being the text in front of the tag. Quotes in a
 * tag are respected, comments are skipped, and CDATA becomes ordinary text. A
 * "<" inside a tag, or a tag that never ends, is not XML anyone writes.
 */
function* tagsOf(xml, budget) {
  let at = 0;
  let text = '';
  for (;;) {
    const open = xml.indexOf('<', at);
    if (open < 0) return;
    text += xml.slice(at, open);
    if (xml.startsWith('<!--', open)) {
      const end = xml.indexOf('-->', open + 4);
      if (end < 0) throw unreadable();
      budget.spend(end - open);
      at = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', open)) {
      const end = xml.indexOf(']]>', open + 9);
      if (end < 0) throw unreadable();
      budget.spend(end - open);
      text += xml.slice(open + 9, end).replace(/&/g, '&amp;').replace(/</g, '&lt;');
      at = end + 3;
      continue;
    }
    if (xml[open + 1] === '!') throw unreadable(); // a document type
    let end = open + 1;
    let quote = '';
    for (; end < xml.length; end += 1) {
      const ch = xml[end];
      if (quote) { if (ch === quote) quote = ''; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === '>') break; else if (ch === '<') throw unreadable();
      if (end - open > MAX_SKIPPED_TAG_CHARS) throw unreadable();
    }
    if (end >= xml.length) throw unreadable();
    budget.spend(end - open);
    const source = xml.slice(open, end + 1);
    at = end + 1;
    if (source[1] === '?') continue;
    const name = /^<\/?([\w.:-]+)/.exec(source)?.[1];
    if (!name) throw unreadable();
    yield { kind: source[1] === '/' ? 'close' : source.endsWith('/>') ? 'single' : 'open', name, plainName: name.replace(/^.*:/, ''), source, before: text };
    text = '';
  }
}

/** The source of a tag that goes on into what we write. */
const kept = ({ source }) => { if (source.length > MAX_TAG_CHARS) throw unreadable(); return source; };

const ATTRIBUTE = /\s+([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
/** An attribute of a tag we keep, or undefined. Read from the first on, each once; anything else between them is not XML anyone writes. */
function attribute(tag, wanted) {
  const source = kept(tag);
  ATTRIBUTE.lastIndex = tag.name.length + 1;
  for (let at = ATTRIBUTE.lastIndex; ; at = ATTRIBUTE.lastIndex) {
    const found = ATTRIBUTE.exec(source);
    if (!found) {
      if (!/^\s*\/?>$/.test(source.slice(at, at + 200))) throw unreadable();
      return undefined;
    }
    if (found[1] === wanted) return found[2] ?? found[3];
  }
}

const columnNumber = (letters) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const columnLetters = (n) => (n > 26 ? columnLetters(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));

/** One merged range, cut to the rows and columns that are read. null when nothing of it is left. */
function cutMerge(ref, { maxColumns, lastRow }) {
  const range = /^\$?([A-Z]{1,3})\$?(\d{1,7})(?::\$?([A-Z]{1,3})\$?(\d{1,7}))?$/.exec(ref || '');
  if (!range) throw unreadable();
  const [left, right] = [columnNumber(range[1]), Math.min(columnNumber(range[3] || range[1]), maxColumns)];
  const [top, bottom] = [Number(range[2]), Math.min(Number(range[4] || range[2]), lastRow)];
  if (left > right || top > bottom || (left === right && top === bottom)) return null;
  return { ref: `${columnLetters(left)}${top}:${columnLetters(right)}${bottom}`, cells: (right - left + 1) * (bottom - top + 1) };
}

// What a cell is made of. A tag ExcelJS doesn't know there ends the cells for it, and it would read on: a range, say.
const OF_CELLS = new Set(['row', 'c', 'v', 'f', 'is', 't', 'r']);
// Fonts, the reading of Japanese characters and extensions, left out with all that is in them.
const BESIDE_CELLS = new Set(['rPr', 'rPh', 'phoneticPr', 'extLst']);

/** A sheet written out again with its cells and its merges, and nothing else: no dropdowns, colour rules, links or drawings. */
function cellsOnly(xml, { maxColumns }, budget) {
  const out = [];
  const refs = [];
  let root = null;
  let inData = false;
  let dataSeen = false;
  let lastRow = 0;
  let skipping = null; // { name, depth }, inside a tag of BESIDE_CELLS
  for (const tag of tagsOf(xml, budget)) {
    if (root === null) {
      if (tag.kind === 'close' || tag.plainName !== 'worksheet') throw unreadable();
      root = tag.kind === 'single' ? kept(tag).replace(/\/>$/, '>') : kept(tag);
    } else if (skipping) {
      if (tag.name === skipping.name && tag.kind !== 'single') skipping.depth += tag.kind === 'open' ? 1 : -1;
      if (!skipping.depth) skipping = null;
    } else if (inData) {
      out.push(tag.before);
      if (BESIDE_CELLS.has(tag.name) && tag.kind !== 'close') {
        if (tag.kind === 'open') skipping = { name: tag.name, depth: 1 };
        continue;
      }
      if (!OF_CELLS.has(tag.name) && tag.name !== 'sheetData') throw unreadable();
      out.push(kept(tag));
      if (tag.name === 'row' && tag.kind !== 'close') {
        const row = Number(attribute(tag, 'r') ?? lastRow + 1);
        if (!Number.isInteger(row) || row < 1 || row > MAX_ROW) throw unreadable();
        lastRow = Math.max(lastRow, row);
      }
      if (tag.name === 'sheetData') { if (tag.kind !== 'close') throw unreadable(); inData = false; }
    } else if (tag.name === 'sheetData' && tag.kind !== 'close') {
      if (dataSeen) throw unreadable(); // one sheet has one set of cells
      dataSeen = true;
      out.push('<sheetData>');
      if (tag.kind === 'single') out.push('</sheetData>'); else inData = true;
    } else if (tag.plainName === 'mergeCell' && tag.kind !== 'close') refs.push(attribute(tag, 'ref'));
  }
  if (root === null || inData || skipping) throw unreadable();
  const merged = refs.map((ref) => cutMerge(ref, { maxColumns, lastRow })).filter(Boolean);
  if (merged.length > MAX_MERGES || merged.reduce((sum, m) => sum + m.cells, 0) > MAX_MERGED_CELLS) throw tooBig();
  const mergeCells = merged.length ? `<mergeCells>${merged.map((m) => `<mergeCell ref="${m.ref}"/>`).join('')}</mergeCells>` : '';
  return `${root}${out.join('')}${mergeCells}</${/^<([\w.:-]+)/.exec(root)[1]}>`;
}

/** The workbook written out again without its named ranges. */
function withoutNames(xml, budget) {
  const out = [];
  let inside = 0;
  for (const tag of tagsOf(xml, budget)) {
    if (!inside) out.push(tag.before);
    if (/^definedNames?$/.test(tag.plainName)) { if (tag.kind === 'open') inside += 1; else if (tag.kind === 'close') { if (!inside) throw unreadable(); inside -= 1; } continue; }
    if (!inside) out.push(kept(tag));
  }
  if (inside) throw unreadable();
  return out.join('');
}

/** Counts a part's tags against the budget; it goes on as it is. */
function wellFormed(xml, budget) {
  for (const tag of tagsOf(xml, budget)) kept(tag);
  return xml;
}

// Looked for once more in what we wrote. In cell text "<" is always &lt;, so this only finds tags.
const RANGES = /<\s*(?:[\w.-]+:)?(?:definedNames?|dataValidations?|conditionalFormatting)\b/;

/**
 * @param {Buffer} buffer the .xlsx as uploaded
 * @param {{ maxColumns?: number, timeMs?: number }} [limits]
 * @returns {Promise<Buffer>} an .xlsx of the same cells, safe to open
 * @throws {WorkbookError}
 */
async function cleanWorkbook(buffer, { maxColumns = 100, timeMs } = {}) {
  const work = budgetOf({ timeMs });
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
  for (const entry of files) {
    const name = entry.name.replace(/^\/+/, '');
    if (!NEEDED.test(name)) continue;
    const part = unfold(entry, budget);
    budget -= part.length;
    if (budget <= 0) throw tooBig();
    let xml = part.toString('utf8').replace(/^\ufeff/, '');
    if (name === 'xl/workbook.xml') xml = withoutNames(xml, work);
    else if (SHEET.test(name)) xml = cellsOnly(xml, { maxColumns }, work);
    else xml = wellFormed(xml, work);
    if (RANGES.test(xml)) throw unreadable();
    clean.file(name, xml);
  }
  if (!clean.file('xl/workbook.xml')) throw unreadable();
  return clean.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
}

module.exports = { WorkbookError, cleanWorkbook };
