// The Ontario Student Transcript's rules (the Ministry's manual, pages 8 to 15).
const { contentsOf, stampOf, problemsOf } = require('../../../../services/secondary/transcript');
const { describe: read } = require('../../../../services/secondary/ministry');
const { renderTranscript, ROWS_PER_PAGE } = require('../../../../templates/transcriptTemplate');

let n = 0;
const took = (code, completedOn, mark = 78, more = {}) => {
  const c = read(code);
  n += 1;
  return { attemptId: `a${n}`, code, title: c.title ?? code, grade: c.grade ?? '11', courseType: c.courseType, subjectArea: c.subjectArea, isMinistry: true, source: 'class', status: mark < 50 ? 'failed' : 'completed', mark, creditEarned: mark < 50 ? 0 : c.creditValue, completedOn, endedOn: null, online: false, countsAs: null, substitution: false, transcriptNotes: [], ...more };
};
const left = (code, endedOn, mark, status = 'withdrawn') => took(code, null, mark, { status, endedOn, creditEarned: 0 });
const recordOf = (attempts, more = {}) => ({
  record: { legalLastName: 'Example', legalFirstNames: 'Sam Lee', grade9Year: 2024, enteredOn: '2024-09-03', hoursRequired: 40, diplomaOn: null, certificateOn: null, ...more.record },
  attempts, hours: [{ hours: 40 }], requirements: {}, ...more, ...(more.record && { record: { legalLastName: 'Example', legalFirstNames: 'Sam Lee', grade9Year: 2024, enteredOn: '2024-09-03', hoursRequired: 40, ...more.record } }),
});
const STUDENT = { oen: '123456789', birthDate: '2010-04-05' };
const SCHOOL = { name: 'Example School', number: '123456', boardName: '', boardNumber: '', principal: 'Pat Example' };
const made = (attempts, more) => contentsOf({ record: recordOf(attempts, more), student: STUDENT, school: SCHOOL });
const rows = (attempts, more) => made(attempts, more).rows.map((r) => [`${r.year}/${r.month}`, r.level, r.code, r.mark, r.credit, r.compulsory, r.note].join(' ').trimEnd());

it('Grades 9 and 10 show what was passed, and only the best try', () => {
  expect(rows([took('MPM2D', '2026-01-31', 45), took('MPM2D', '2026-06-26', 62), took('MPM2D', '2027-01-31', 71), took('SNC1W', '2025-01-31', 30), left('CHC2D', '2026-01-10', 20)])).toEqual(['2027/01 10 MPM2D 71 1.00 X']);
});

it('Grades 11 and 12 show every try: failed 0, repeated R, withdrawn W', () => {
  expect(rows([took('ENG3U', '2026-01-31', 44), took('ENG3U', '2026-06-26', 60), took('ENG3U', '2027-01-31', 80), took('ENG3U', '2027-06-25', 41), left('SCH3U', '2026-04-02', 38)])).toEqual([
    '2026/01 11 ENG3U 44 0', '2026/04 11 SCH3U 38 W', '2026/06 11 ENG3U 60 R', '2027/01 11 ENG3U 80 1.00 X', '2027/06 11 ENG3U 41 R',
  ]);
});

it('leaves out what the office has not decided, what was a slip, courses under way and the school’s own courses', () => {
  expect(rows([left('SCH3U', '2026-04-02', 38, 'left'), left('SCH3U', '2026-04-02', 38, 'void'), took('SBI3U', null, null, { status: 'enrolled', creditEarned: 0 }), took('SPH3U', '2026-06-26', 80, { isMinistry: false, creditEarned: 0 })])).toEqual([]);
});

it('gives languages their level, and every try only at the senior ones', () => {
  expect(rows([took('LBABD', '2025-06-27', 30), took('LBABD', '2026-06-26', 70), took('LBACU', '2026-06-26', 30), took('LBADU', '2027-06-25', 75)])).toEqual(['2026/06 1 LBABD 70 1.00', '2026/06 2 LBACU 30 0', '2027/06 3 LBADU 75 1.00']);
  expect(rows([took('ESLDO', '2026-06-26', 30), took('ESLEO', '2027-01-31', 66)])).toEqual(['2027/01 5 ESLEO 66 1.00 X']);
  expect(rows([took('LNACO', '2026-06-26', 30), took('LNADO', '2026-06-26', 30)])).toEqual(['2026/06 4 LNADO 30 0']);
});

it('writes half credits as numbers, and equivalent credits as one total', () => {
  const c = made([took('CHV2O', '2026-01-31'), { attemptId: 'eq', source: 'equivalent', title: 'Two years in Lebanon', code: null, status: 'completed', creditEarned: 12, compulsoryCredits: 9, completedOn: '2025-09-04' }]);
  expect(c.rows).toEqual([
    { year: '2025', month: '09', level: '', title: 'Equivalent Credits', code: 'PLE', mark: 'EQV', credit: '12.00', compulsory: '9.00', note: '' },
    expect.objectContaining({ code: 'CHV2O', credit: '0.50', compulsory: '0.50' }),
  ]);
  expect(c.totals).toEqual({ credits: '12.50', compulsory: '9.50' });
});

it('never counts more compulsory credits than the diploma has', () => {
  const granted = { attemptId: 'eq', source: 'equivalent', title: '', code: null, status: 'completed', creditEarned: 16, compulsoryCredits: 16, completedOn: '2025-09-04' };
  const c = made([granted, took('ENG4U', '2027-06-25'), took('SNC2D', '2026-06-26')]);
  expect(c.rows.map((r) => r.compulsory)).toEqual(['16.00', 'X', '']);
  expect(c.totals.compulsory).toBe('17.00');
});

it('marks co-op, interdisciplinary, dual credit and substituted courses, with what the office adds', () => {
  const marked = (code, more) => made([took(code, '2027-01-31', 80, more)]).rows[0];
  expect(marked('DCO3O')).toMatchObject({ title: 'Creating Opportunities through Co-op', note: 'C' });
  expect(marked('IDC4U', { transcriptNotes: ['S'] }).note).toBe('I S');
  expect(marked('TSK4T', { title: 'Framing', grade: '12' })).toMatchObject({ title: 'Framing (Dual Credit)', note: 'T' });
  expect(marked('ICS3U', { substitution: true, countsAs: 'french' })).toMatchObject({ compulsory: 'X', note: 'X' });
});

it('ticks the requirements, or N/A for the ones that don’t apply', () => {
  expect(made([], { requirements: { literacy: { how: 'test' }, online: { how: 'opted_out' } } }).boxes).toEqual({
    hours: { met: true, na: false }, literacy: { met: true, na: false }, online: { met: false, na: true }, financial_literacy: { met: false, na: true },
  });
  expect(made([], { record: { grade9Year: 2025, hoursRequired: 0 }, requirements: { literacy: { how: 'exempt' } } }).boxes).toEqual({
    hours: { met: false, na: true }, literacy: { met: false, na: true }, online: { met: false, na: false }, financial_literacy: { met: false, na: false },
  });
});

it('names the diploma once it is granted, else the certificate', () => {
  expect(made([]).diploma).toBeNull();
  expect(made([], { record: { certificateOn: '2027-06-25' } }).diploma).toEqual({ name: 'Ontario Secondary School Certificate', on: '2027-06-25' });
  expect(made([], { record: { diplomaOn: '2028-06-23', certificateOn: '2027-06-25' } }).diploma).toEqual({ name: 'Ontario Secondary School Diploma', on: '2028-06-23' });
});

it('has one stamp for what it says, whatever the day or the order it was stored in', () => {
  const c = made([took('ENG3U', '2027-01-31', 80)]);
  const { student, rows: list, ...rest } = c;
  expect(stampOf({ ...c, issuedOn: '2027-02-01' })).toBe(stampOf({ issuedOn: '2029-01-01', rows: list, ...rest, student }));
  expect(stampOf({ ...c, rows: [{ ...list[0], mark: '81' }] })).not.toBe(stampOf(c));
});

it('says everything that stands in the way, and nothing when it is ready', () => {
  const problems = ({ student = STUDENT, school = SCHOOL, others = [], ...more }, attempts = [took('ENG3U', '2027-01-31')]) => {
    const record = recordOf(attempts, more);
    return problemsOf({ contents: contentsOf({ record, student, school }), record, others }).map((p) => p.code);
  };
  expect(problems({})).toEqual([]);
  expect(problems({ student: { oen: '', birthDate: null }, school: { ...SCHOOL, number: '', principal: '' }, others: [{}], record: { legalLastName: null, enteredOn: null, grade9Year: null } }, [])).toEqual([
    'SECOND_RECORD', 'NO_LEGAL_NAME', 'NO_OEN', 'NO_BIRTH_DATE', 'NO_ENTRY_DATE', 'NO_GRADE9_YEAR', 'NO_SCHOOL_NUMBER', 'NO_PRINCIPAL', 'NOTHING_YET',
  ]);
  // Leaving a Grade 11 course has to be decided; a Grade 10 one is never on a transcript.
  expect(problems({}, [took('ENG3U', '2027-01-31'), left('SCH3U', '2026-04-02', null, 'left')])).toEqual(['LEFT_UNDECIDED']);
  expect(problems({}, [took('ENG3U', '2027-01-31'), left('CHC2D', '2026-04-02', null, 'left')])).toEqual([]);
});

describe('the page', () => {
  const many = Array.from({ length: ROWS_PER_PAGE + 2 }, (_, i) => took('ENG3U', `20${10 + i}-06-20`, 50 + i));
  const html = (attempts, official) => renderTranscript({ ...made(attempts, { record: { legalLastName: '<b>Ex</b>' } }), issuedOn: '2027-06-30' }, { official });
  it('puts the totals and the ticks on the last page only', () => {
    const [, one, two] = html(many, true).split('<section');
    expect(one).toContain('1 of 2');
    expect(one).not.toContain('<i>X</i>');
    expect(two).toMatch(/SUMMARY OF CREDITS<\/td><td>1\.00<\/td>/);
    expect(two).toContain('<i>X</i>');
  });
  it('says on every page of an unofficial copy what it is, and never on the other', () => {
    expect(html(many, false).match(/<p>UNOFFICIAL COPY<\/p>/g)).toHaveLength(2);
    expect(html(many, false)).not.toContain('ONTARIO STUDENT TRANSCRIPT');
    expect(html(many, true)).not.toMatch(/unofficial/i);
  });
  it('prints what people typed as text', () => {
    expect(html([], true)).toContain('&lt;b&gt;Ex&lt;/b&gt;');
  });
});
