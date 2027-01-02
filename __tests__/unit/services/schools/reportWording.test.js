// How a school's built-in reports are worded (services/schools/reportWording.js).
const fs = require('fs');
const path = require('path');
const { isWording, loadWording, standardsText, wordingOf } = require('../../../../services/schools/reportWording');
const { getEvaluationPageHTML } = require('../../../../templates/agendaEvaluationTemplate');

describe('report wording', () => {
  it('is one of two words; a school nobody can read is neutral', async () => {
    expect([isWording('neutral'), isWording('islamic'), isWording('catholic'), isWording(undefined)]).toEqual([true, true, false, false]);
    expect(wordingOf({ report_wording: 'islamic' })).toBe('islamic');
    expect(wordingOf(undefined)).toBe('neutral');
    expect(await loadWording({ query: async () => ({ rows: [] }) }, 'NOSCHOOL')).toBe('neutral');
  });

  it("reads a stored Common Core level as the curriculum's at a neutral school, and leaves anything else alone", () => {
    expect(standardsText('Meeting Common Core Standards', 'neutral')).toBe('Meeting grade-level expectations');
    expect(standardsText('Meeting Common Core Standards', 'islamic')).toBe('Meeting Common Core Standards');
    for (const other of ['My own words', '', null, undefined]) expect(standardsText(other, 'neutral')).toBe(other);
  });

  // The screens save these words; a level added there must be worded here too.
  const bank = path.join(__dirname, '../../../../../schoolmule/src/lib/commentBank.ts');
  (fs.existsSync(bank) ? it : it.skip)('covers every level the progress comment screens save', () => {
    const levels = fs.readFileSync(bank, 'utf8').match(/'[^']*Common Core Standards'/g).map((l) => l.slice(1, -1));
    expect(levels.length).toBeGreaterThan(3);
    for (const level of levels) expect(standardsText(level, 'neutral')).not.toMatch(/Common Core/);
  });
});

describe("the student agenda's evaluation page", () => {
  const page = (params) => getEvaluationPageHTML({ footerText: '', pageNumber: 1, ...params });

  it("lists the school's own subjects, else the ones its wording has", () => {
    expect(page({ wording: 'islamic' })).toContain('Islamic Studies');
    expect(page({ wording: 'neutral' })).not.toMatch(/Islamic|Quran|Arabic/);
    expect(page({ wording: 'neutral' })).toContain('Visual Arts');
    expect(page({ wording: 'neutral', subjects: ['Torah'] })).toContain('Torah');
  });
});
