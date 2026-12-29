// The made-up lists, end to end without a model: what is understood from the
// headings alone, and exactly what would be sent.
const { loadFixtures, differences } = require('../../../fixtures/listImport');
const { buildQuestion, mapSheet } = require('../../../../services/listImport/mapper');
const { describeSheet } = require('../../../../services/listImport/headings');
const { readFile } = require('../../../../services/listImport/readFiles');
const { typeOf, isPrivate } = require('../../../../services/listImport/profile');

const NOT_SHOWN = /name|parent|student|mother|father|teacher|instructor|taught|first|last|address|note|contact|allerg|author|nom|mere|mère|père|enseignant|kid|\bhr\b|things/i;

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

  it('send nobody: no contact detail, no long number, and nothing out of a column of people, notes or addresses', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(10);
    for (const { sheet } of fixtures) {
      const described = describeSheet(sheet.rows);
      const { user } = buildQuestion(sheet, described);
      const sent = user.toLowerCase();
      expect(user).not.toContain('@');
      expect(user).not.toMatch(/\d{6}/);
      let checked = 0;
      for (const row of sheet.rows.slice(described.headerRow)) {
        row.forEach((cell, index) => {
          const { heading, type } = described.columns.find((c) => c.index === index) || {};
          const personal = isPrivate(cell) || ['email', 'phone', 'date', 'postal_code'].includes(typeOf(cell)) || NOT_SHOWN.test(heading ?? 'name') && type === 'text';
          if (!personal) return;
          const known = new Set(['grade', 'girl', 'principal', 'teacher']); // words that also stand in our own field names or the file's
          for (const part of cell.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
            if (part.length < 4 || known.has(part) || (heading === null && /^(?:grade|girl|boy)$/.test(part))) continue;
            checked += 1;
            expect(sent).not.toContain(part);
          }
        });
      }
      if (described.columns.length > 4) expect(checked).toBeGreaterThan(5);
    }
  });

  it('the list with private things in odd places sends only what kind of thing they are', () => {
    const { sheet } = fixtures.find((f) => f.name === 'private-in-odd-places.csv');
    expect(JSON.parse(buildQuestion(sheet, describeSheet(sheet.rows)).user)).toEqual({
      fileName: 'private-in-odd-places.csv', sheetName: null, headingRow: 1, rowCount: 10,
      columns: [
        { index: 0, heading: 'Name', type: 'text', filled: 10, distinct: 10, shapes: [expect.stringMatching(/^[Aa ]+$/), expect.stringMatching(/^[Aa ]+$/), expect.stringMatching(/^[Aa ]+$/)] },
        { index: 1, heading: 'Grade', type: 'number', filled: 10, distinct: 10 }, // health card numbers under "Grade"
        { index: 2, heading: 'Homeroom', type: 'text', filled: 10, distinct: 2, values: ['4A', '5B'] },
        { index: 3, heading: 'Notes', type: 'text', filled: 10, distinct: 8, shapes: ['Aaaaaa aaaaaaa'] }, // the rest hold a phone, an email, a birth date or a postal code
        { index: 4, heading: 'Contact', type: 'text', filled: 10, distinct: 10 },
      ],
    });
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
