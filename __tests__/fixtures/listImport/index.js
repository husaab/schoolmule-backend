// The made-up lists beside this file, each with what it is (expected.json).
// Used by the tests and by scripts/listImport/tryModel.js.
const fs = require('fs');
const path = require('path');
const { readFile } = require('../../../services/listImport/readFiles');
const expected = require('./expected.json').files;

const bufferOf = (name) => fs.readFileSync(path.join(__dirname, name));

/** Every sheet of every file: [{ name, sheet: { fileName, sheetName, rows, expected? }, expected }], `sheet.expected` being what the person said it is */
async function loadFixtures() {
  const out = [];
  for (const [name, sheets] of Object.entries(expected)) {
    const read = await readFile({ buffer: bufferOf(name), fileName: name });
    if (read.length !== sheets.length) throw new Error(`${name}: ${read.length} sheets, expected ${sheets.length}`);
    read.forEach((read, i) => { const sheet = sheets[i].said ? { ...read, expected: sheets[i].said } : read; out.push({ name: sheet.sheetName ? `${name} / ${sheet.sheetName}` : name, sheet, expected: sheets[i] }); });
  }
  return out;
}

/** What differs from what was expected, in words. Empty when it is all right. */
function differences(expectedSheet, got) {
  const out = [];
  if (got.kind !== expectedSheet.kind) out.push(`kind is ${got.kind}, expected ${expectedSheet.kind}`);
  if (got.headerRow !== expectedSheet.headerRow) out.push(`heading row is ${got.headerRow}, expected ${expectedSheet.headerRow}`);
  if (got.rowCount !== expectedSheet.rowCount) out.push(`${got.rowCount} rows, expected ${expectedSheet.rowCount}`);
  for (const index of new Set([...Object.keys(got.mapping), ...Object.keys(expectedSheet.mapping)])) {
    const is = got.mapping[index] ?? null;
    const either = expectedSheet.either?.[index] || [expectedSheet.mapping[index] ?? null];
    if (!either.includes(is)) out.push(`column ${index} is ${is}, expected ${either.join(' or ')}`);
  }
  for (const name of ['grade', 'gender', 'role']) {
    for (const [text, value] of Object.entries(expectedSheet[`${name}Values`] || {})) {
      const is = got.valueMaps[name]?.[text];
      if (is !== value) out.push(`${name} "${text}" is read as ${is}, expected ${value}`);
    }
  }
  return out;
}

module.exports = { expected, bufferOf, loadFixtures, differences };
