// Small .xlsx files made to hurt whoever opens them, from the security review
// of the list import: each is a few kilobytes and once took gigabytes.
const ExcelJS = require('exceljs');
const JSZip = require('jszip');

const EVERY_CELL = 'A1:XFD1048576';

/** An ordinary workbook: a heading row and one student. */
async function plain() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.addRow(['Name', 'Grade']);
  ws.addRow(['Test A', '3']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function changed(part, change) {
  const zip = await JSZip.loadAsync(await plain());
  zip.file(part, change(await zip.file(part).async('string')));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
}
const afterData = (xml) => changed('xl/worksheets/sheet1.xml', (x) => x.replace('</sheetData>', `</sheetData>${xml}`));
const dropdown = (sqref) => afterData(`<dataValidations count="1"><dataValidation type="list" sqref="${sqref}"><formula1>"a,b"</formula1></dataValidation></dataValidations>`);

/** Ranges ExcelJS would make an object for every cell of. */
const RANGES = {
  'a merge over the whole sheet': () => afterData('<mergeCells count="1"><mergeCell ref="A5:XFD1048576"/></mergeCells>'),
  'a merge of a whole column': () => afterData('<mergeCells count="1"><mergeCell ref="D1:D1048576"/></mergeCells>'),
  'a dropdown on the whole sheet': () => dropdown('B1:XFD1048576'),
  'a dropdown on a whole column': () => dropdown('B2:B1048576'),
  'a named range over the whole sheet': () => changed('xl/workbook.xml', (x) => x.replace('</sheets>', `</sheets><definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">S!$A$1:$XFD$1048576</definedName><definedName name="all">S!${EVERY_CELL}</definedName></definedNames>`)),
};

/** A sheet that unfolds to `mb` megabytes of spaces. */
const bomb = (mb = 60) => changed('xl/worksheets/sheet1.xml', (x) => x.replace('</sheetData>', `${' '.repeat(mb * 1024 * 1024)}</sheetData>`));

const END = Buffer.from('PK\u0005\u0006', 'latin1');
function parts(zip) {
  const end = zip.lastIndexOf(END);
  const [count, size, offset] = [zip.readUInt16LE(end + 10), zip.readUInt32LE(end + 12), zip.readUInt32LE(end + 16)];
  const directory = zip.subarray(offset, offset + size);
  let harmless;
  for (let at = 0, i = 0; i < count; i += 1) {
    const name = directory.toString('utf8', at + 46, at + 46 + directory.readUInt16LE(at + 28));
    const length = 46 + directory.readUInt16LE(at + 28) + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
    if (name === 'xl/workbook.xml') harmless = Buffer.from(directory.subarray(at, at + length));
    at += length;
  }
  return { count, size, offset, files: zip.subarray(0, offset), directory, harmless };
}
function endRecord({ entries, size, offset, disk = 0 }) {
  const end = Buffer.alloc(22);
  END.copy(end);
  end.writeUInt16LE(disk, 4); end.writeUInt16LE(entries, 8); end.writeUInt16LE(entries, 10); end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16);
  return end;
}

/** Two directories: the ordinary end record shows a harmless one, a zip64 record the bomb's. */
async function bombBehindZip64(mb) {
  const { count, size, offset, files, directory, harmless } = parts(await bomb(mb));
  const real = offset + harmless.length;
  const record = Buffer.alloc(56);
  record.write('PK\u0006\u0006', 0, 'latin1');
  record.writeBigUInt64LE(44n, 4); record.writeUInt16LE(45, 12); record.writeUInt16LE(45, 14);
  record.writeBigUInt64LE(BigInt(count), 24); record.writeBigUInt64LE(BigInt(count), 32); record.writeBigUInt64LE(BigInt(size), 40); record.writeBigUInt64LE(BigInt(real), 48);
  const locator = Buffer.alloc(20);
  locator.write('PK\u0006\u0007', 0, 'latin1');
  locator.writeBigUInt64LE(BigInt(real + size), 8); locator.writeUInt32LE(1, 16);
  return Buffer.concat([files, harmless, directory, record, locator, endRecord({ entries: 1, size: harmless.length, offset, disk: 0xffff })]);
}

/** Bytes in front, so that one reader finds the harmless directory where another corrects itself to the bomb's. */
async function bombBehindExtraBytes(mb) {
  const { size, files, directory, harmless } = parts(await bomb(mb));
  const pad = Buffer.alloc(harmless.length);
  pad.write('PK\u0003\u0004', 0, 'latin1');
  harmless.writeUInt32LE(harmless.readUInt32LE(42) + pad.length, 42);
  return Buffer.concat([pad, files, harmless, directory, endRecord({ entries: 1, size, offset: pad.length + files.length })]);
}

module.exports = { plain, RANGES, bomb, bombBehindZip64, bombBehindExtraBytes, changed };
