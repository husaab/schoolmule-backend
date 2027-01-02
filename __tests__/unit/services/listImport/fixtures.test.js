// The made-up lists, end to end without a model: what is understood from the
// headings alone, and exactly what is sent.
const { loadFixtures, differences } = require('../../../fixtures/listImport');
const { buildQuestion, mapSheet } = require('../../../../services/listImport/mapper');
const { describeSheet } = require('../../../../services/listImport/headings');
const { readFile } = require('../../../../services/listImport/readFiles');

describe('the made-up lists', () => {
  let fixtures;
  beforeAll(async () => { fixtures = await loadFixtures(); });

  it('are understood from their headings alone, as far as expected.json says', async () => {
    const wrong = {};
    for (const { name, sheet, expected } of fixtures) {
      const got = await mapSheet(sheet, { refused: 'NO_KEY' });
      expect(got.kindSource).toBe('rules');
      const { rules } = expected;
      const difference = differences(rules ? { ...expected, gradeValues: null, genderValues: null, roleValues: null, either: null, ...rules } : expected, got);
      if (difference.length) wrong[name] = difference;
    }
    expect(wrong).toEqual({});
  });

  it('are sent as they are typed: the names, the headings and the first 25 rows', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(10);
    for (const { sheet } of fixtures) {
      const described = describeSheet(sheet.rows);
      const sent = JSON.parse(buildQuestion(sheet, described).user);
      expect(sent).toMatchObject({ fileName: sheet.fileName, sheetName: sheet.sheetName, headingRow: described.headerRow, rowCount: described.rowCount });
      expect(sent.columns).toEqual(described.columns.filter((c) => c.filled).map(({ index, heading }) => ({ index, heading })));
      const held = sheet.rows.map((cells, i) => ({ row: i + 1, cells })).slice(described.headerRow).filter(({ cells }) => cells.length);
      expect(sent.rows).toEqual(held.slice(0, 25).map(({ row, cells }) => ({ row, cells: sent.columns.map(({ index }) => cells[index] ?? '') })));
    }
  });
});

it('a wide, long list is understood quickly', async () => {
  const rows = [['Student Name', 'Grade', ...Array.from({ length: 48 }, (_, i) => `Note ${i}`)], ...Array.from({ length: 1000 }, (_, r) => [`Test Person ${r}`, String(1 + (r % 8)), ...Array.from({ length: 48 }, (_, i) => `call 416-555-01${i} or write to someone${r}.${i}@example.test about it ${'x'.repeat(60)}`)])];
  const [sheet] = await readFile({ buffer: Buffer.from(rows.map((r) => r.map((c) => (c.length > 60 ? c.slice(0, 38) : c)).join(',')).join('\n')), fileName: 'big.csv' });
  const started = Date.now();
  const got = await mapSheet(sheet, { refused: 'NO_KEY' });
  expect(got.rowCount).toBe(1000);
  expect(Date.now() - started).toBeLessThan(3000);
});
