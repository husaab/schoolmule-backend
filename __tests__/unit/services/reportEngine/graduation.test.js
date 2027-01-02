// The diploma page of a Grades 9 to 12 report card: what this card added, and
// what the student has by the end of its period.
jest.mock('../../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() }));

const { graduationOf } = require('../../../../services/reportEngine/data/highSchool');
const { describe: read } = require('../../../../services/secondary/ministry');

const PERIOD = { startsOn: '2026-11-15', endsOn: '2027-01-31' };
const took = (code, completedOn, more = {}) => {
  const c = read(code);
  return { attemptId: `${code}@${completedOn}`, code, title: code, grade: c.grade ?? '9', courseType: c.courseType, subjectArea: c.subjectArea, source: 'class', status: 'completed', mark: 75, creditEarned: c.creditValue, online: false, countsAs: null, substitution: false, completedOn, ...more };
};
const now = (code, more) => took(code, PERIOD.endsOn, more);
const page = ({ attempts, hours = [], requirements = {}, grade9Year = 2024 }) => {
  const here = new Set(attempts.filter((a) => a.source === 'class' && a.completedOn === PERIOD.endsOn).map((a) => a.attemptId));
  const graduation = graduationOf({ attempts, hours, requirements, record: { grade9Year, hoursRequired: 40 } }, PERIOD, here);
  return { rules: graduation?.rules, row: (key) => graduation.rows.find((r) => r.key === key), rows: graduation?.rows };
};

it('“this report” is what this card added, where there was still room', () => {
  const { row } = page({ attempts: [took('SNC1W', '2025-06-20'), took('SNC2D', '2026-06-20'), took('ENL1W', '2025-06-20'), now('SBI3U'), now('ENG3U')] });
  expect(row('science')).toMatchObject({ needed: '2', earned: '', toDate: '2' });
  expect(row('stem')).toMatchObject({ needed: '1', earned: '1', toDate: '1' });
  expect(row('english')).toMatchObject({ needed: '4', earned: '1', toDate: '2' });
  expect(row('compulsory')).toMatchObject({ needed: '17', earned: '2', toDate: '5' });
  expect(row('optional')).toMatchObject({ needed: '13', earned: '0', toDate: '0' });
  expect(row('total')).toMatchObject({ needed: '30', earned: '2', toDate: '5' });
});

it('the rows add up to their totals', () => {
  const { rows, row } = page({ attempts: [took('CHV2O', '2026-01-31'), took('GLC2O', '2026-01-31'), took('AVI2O', '2026-06-20'), now('HSP3U'), now('MCR3U'), now('SBI3U'), now('SCH3U'), now('SPH3U')] });
  const between = rows.slice(1, rows.findIndex((r) => r.key === 'optional'));
  for (const column of ['needed', 'earned', 'toDate']) {
    expect(between.reduce((n, r) => n + Number(r[column]), 0)).toBe(Number(row('compulsory')[column]));
    expect(Number(row('compulsory')[column]) + Number(row('optional')[column])).toBe(Number(row('total')[column]));
  }
});

it('a course taken again for a better mark adds nothing', () => {
  const { row } = page({ attempts: [took('MCR3U', '2026-06-20', { mark: 55 }), now('MCR3U', { mark: 88 })] });
  expect(row('math')).toMatchObject({ earned: '', toDate: '1' });
  expect(row('total')).toMatchObject({ earned: '0', toDate: '1' });
});

it('leaves out whatever came after the period, and counts this period’s hours apart', () => {
  const { row } = page({
    attempts: [now('ENL1W'), took('ENG2D', '2027-06-20')],
    hours: [{ doneOn: '2026-07-01', hours: 10 }, { doneOn: '2026-12-01', hours: 2.5 }, { doneOn: '2027-03-01', hours: 5 }],
    requirements: { literacy: { how: 'test', metOn: '2027-04-01' } },
  });
  expect(row('english')).toMatchObject({ toDate: '1' });
  expect(row('hours')).toMatchObject({ needed: '40 hours', earned: '2.5', toDate: '12.5' });
  expect(row('literacy')).toMatchObject({ done: false });
});

it('ticks what doesn’t apply: no online credits before 2020 or once opted out, no financial literacy before 2025', () => {
  const online = (grade9Year, requirements) => page({ attempts: [now('ENL1W', { online: true })], grade9Year, requirements }).row('online');
  expect(online(2019)).toMatchObject({ notApplicable: true, needed: '', toDate: '' });
  expect(online(2024, { online: { how: 'opted_out', metOn: null } })).toMatchObject({ notApplicable: true });
  expect(online(2024)).toMatchObject({ notApplicable: false, needed: '2', earned: '1', toDate: '1' });
  const literacy = (grade9Year, requirements) => page({ attempts: [now('ENL1W')], grade9Year, requirements }).row('financial_literacy');
  expect(literacy(2024)).toMatchObject({ notApplicable: true, done: false });
  expect(literacy(2025)).toMatchObject({ notApplicable: false, done: false });
  expect(literacy(2025, { financial_literacy: { how: 'modules', metOn: '2026-12-01' } })).toMatchObject({ done: true });
});

it('uses the older rules for a student who started before 2024, and has no page without a start year', () => {
  const { rules, row } = page({ attempts: [now('MCR3U')], grade9Year: 2023 });
  expect(rules).toMatch(/before September 2024/);
  expect(row('compulsory').needed).toBe('18');
  expect(row('group_1')).toBeTruthy();
  expect(graduationOf({ attempts: [], hours: [], requirements: {}, record: { grade9Year: null } }, PERIOD, new Set())).toBeNull();
});
