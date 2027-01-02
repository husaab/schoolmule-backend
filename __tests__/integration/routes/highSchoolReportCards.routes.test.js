// Report cards for Grades 9 to 12: by reporting period, from locked marks only,
// always printed by the engine, and each layout only where it belongs. Chromium
// is real; storage is the Supabase mock. Made-up people only.
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null }) } })) }));

const supabase = require('../../../config/supabaseClient');
const { getApp } = require('../setup/integrationApp');
const { highSchool, SCHOOL } = require('../setup/highSchool');
const { assembleReportData } = require('../../../services/reportEngine/data');

const TEMPLATES = '/api/report-templates';
const MID = 'Semester 1 Midterm';
const FINAL = 'Semester 1 Final';

describe('Integration: high school report cards', () => {
  let hs, english, gym, ana, ben;
  beforeAll(() => { getApp(); });
  beforeEach(async () => {
    supabase._reset();
    hs = await highSchool();
    english = await hs.course('ENL1W');
    gym = await hs.course('PPL1O', { span: 'full_year' });
    ana = await hs.student('Ana Testchild');
    ben = await hs.student('Ben Testchild');
    for (const s of [ana, ben]) await hs.enroll(english, s);
    await hs.enroll(gym, ana);
  });

  const data = (studentId, term) => assembleReportData({ studentId, docType: 'report_card', term });
  const generate = (studentId, term) => hs.admin('post', '/api/report-cards/generate', { studentId, term });
  const course = (d, code) => d.courses.find((c) => c.code === code);

  it('prints only locked marks, and says which courses still wait', async () => {
    await hs.lock(english, MID, { [ana]: 82, [ben]: 60 });
    await expect(data(ana, MID)).rejects.toMatchObject({ status: 422, message: `Marks for ${MID} aren't locked yet in PPL1O. Lock them in Course marks first.` });
    const d = await data(ben, MID);
    expect(d).toMatchObject({
      meta: { term: MID, termNumber: null, schoolYear: expect.any(String) },
      student: { grade: '9', gradeLabel: 'Grade 9' },
      reporting: { period: MID, term: 'Semester 1', final: false, credits: true }, graduation: null, subjects: [],
    });
    expect(d.courses).toHaveLength(1);
    expect(course(d, 'ENL1W')).toMatchObject({ teacher: 'Ms. Test Teacher', comment: 'Works with care.', withdrawn: false });
    expect(course(d, 'ENL1W').reports).toMatchObject([
      { label: 'First', current: true, reported: true, mark: 60, median: 71, credit: null, skills: { responsibility: 'G', selfRegulation: 'N' } },
      { label: 'Final', current: false, final: true, reported: false, mark: null },
    ]);
  });

  it('the final shows both reports, the credit and the diploma page; an old card stays as it was', async () => {
    await hs.lock(english, MID, { [ana]: 82, [ben]: 60 });
    await hs.lock(gym, MID, { [ana]: 90 });
    await hs.lock(english, FINAL, { [ana]: 86, [ben]: 45 });
    await hs.lock(gym, FINAL, { [ana]: 92 });
    const d = await data(ana, FINAL);
    expect(d.reporting.final).toBe(true);
    expect(course(d, 'ENL1W').reports.map((r) => [r.label, r.mark, r.credit])).toEqual([['First', 82, null], ['Final', 86, 1]]);
    expect(course(d, 'PPL1O').reports.map((r) => [r.label, r.mark, r.credit])).toEqual([['1st', 90, null], ['2nd', 92, null], ['Final', null, null]]);
    const row = (key) => d.graduation.rows.find((r) => r.key === key);
    expect(row('compulsory')).toMatchObject({ needed: '17', earned: '1', toDate: '1' });
    expect(row('english')).toMatchObject({ needed: '4', earned: '1', toDate: '1' });
    expect(row('science')).toMatchObject({ needed: '2', earned: '', toDate: '' });
    expect(row('total')).toMatchObject({ needed: '30', earned: '1', toDate: '1' });
    expect(row('literacy')).toMatchObject({ done: false });
    // A failed course earns 0, which is printed.
    expect(course(await data(ben, FINAL), 'ENL1W').reports[1]).toMatchObject({ mark: 45, credit: 0 });
    // The midterm card printed again after the final has nothing from after it.
    expect(course(await data(ana, MID), 'ENL1W').reports[1]).toMatchObject({ reported: false, mark: null, credit: null });
  });

  it('"this report" is the part of "to date" that this card gave', async () => {
    await hs.admin('post', `/api/high-school/students/${ana}/record/prior`, { source: 'transfer', code: 'ENG2D', mark: 75, completedOn: '2026-06-20', otherSchool: 'Example Secondary' }).expect(201);
    await hs.admin('post', `/api/high-school/students/${ana}/record/hours`, { doneOn: '2026-08-10', hours: 10, activity: 'Food bank' }).expect(201);
    await hs.admin('post', `/api/high-school/students/${ana}/record/hours`, { doneOn: '2026-10-10', hours: 2.5, activity: 'Library' }).expect(201);
    await hs.admin('post', `/api/high-school/students/${ana}/record/hours`, { doneOn: '2027-03-10', hours: 4, activity: 'Later' }).expect(201);
    await hs.lock(english, FINAL, { [ana]: 86, [ben]: 70 });
    await hs.lock(gym, FINAL, { [ana]: 92 });
    const { graduation: { rows } } = await data(ana, FINAL);
    const row = (key) => rows.find((r) => r.key === key);
    expect(row('english')).toMatchObject({ earned: '1', toDate: '2' });
    expect(row('total')).toMatchObject({ earned: '1', toDate: '2' });
    expect(row('hours')).toMatchObject({ needed: '40 hours', earned: '2.5', toDate: '12.5' });
  });

  it('a withdrawal prints W; someone who came after the marks were locked has no row', async () => {
    const senior = await hs.course('MCR3U');
    const cal = await hs.student('Cal Testchild', '11');
    const dee = await hs.student('Dee Testchild', '11');
    for (const s of [cal, dee]) await hs.enroll(senior, s);
    // In the class long enough to have a mark there, so leaving is a withdrawal and not an enrolment undone.
    await hs.lock(senior, MID, { [cal]: 41, [dee]: 71 });
    await hs.admin('delete', `/api/classes/${senior}/students/${cal}`);
    const { attempt_id: attemptId, status } = await hs.attempt(senior, cal);
    expect(status).toBe('left');
    await hs.admin('put', `/api/high-school/students/${cal}/record/courses/${attemptId}/leaving`, { as: 'withdrawn', mark: 38 }).expect(200);
    await hs.lock(senior, FINAL, { [dee]: 74 });
    const d = await data(cal, FINAL);
    expect(course(d, 'MCR3U')).toMatchObject({ withdrawn: true });
    expect(course(d, 'MCR3U').reports).toMatchObject([{ label: 'First', mark: 41, credit: null }, { label: 'Final', current: true, reported: true, mark: 38, credit: 'W' }]);

    const eve = await hs.student('Eve Testchild', '11');
    await hs.enroll(senior, eve);
    await expect(data(eve, MID)).rejects.toMatchObject({ status: 422, message: `No courses are reported for Eve Testchild in ${MID}.` });
  });

  it('refuses a term that is no reporting period, and a progress report', async () => {
    await expect(data(ana, 'Term 1')).rejects.toMatchObject({ status: 422, message: expect.stringContaining("isn't one of this year's reporting periods") });
    await expect(assembleReportData({ studentId: ana, docType: 'progress_report', term: MID })).rejects.toMatchObject({ status: 422, message: 'Grades 9 to 12 get report cards, not progress reports.' });
  });

  it('prints with the engine in every mode, stores it under the period, and the period keeps its name', async () => {
    const previous = process.env.REPORT_ENGINE;
    process.env.REPORT_ENGINE = 'legacy';
    try {
      expect((await generate(ben, MID)).status).toBe(422);
      expect(supabase._mockStorage.upload).not.toHaveBeenCalled();
      await hs.lock(english, MID, { [ana]: 82, [ben]: 60 });
      await generate(ben, MID).expect(200);
    } finally {
      if (previous === undefined) delete process.env.REPORT_ENGINE; else process.env.REPORT_ENGINE = previous;
    }
    const [path, pdf] = supabase._mockStorage.upload.mock.calls[0];
    expect(path).toContain(MID);
    expect(Buffer.from(pdf).subarray(0, 4).toString()).toBe('%PDF');
    expect(await hs.one('SELECT term, template_key, grade::text AS grade FROM report_cards WHERE student_id = $1', [ben])).toEqual({ term: MID, template_key: 'report-card-high-provincial', grade: '9' });

    const rename = (id, name) => hs.admin('patch', `/api/high-school/reporting-periods/${id}`, { name });
    expect((await rename(hs.period[MID], 'November')).body).toMatchObject({ code: 'REPORTS_PRINTED' });
    await rename(hs.period[FINAL], 'January').expect(200);
  }, 60000);

  it('says who is ready, course by course', async () => {
    await hs.lock(english, MID, { [ana]: 82, [ben]: 60 });
    const { body: { data: { students } } } = await hs.admin('get', `/api/high-school/reporting-periods/${hs.period[MID]}/report-cards`).expect(200);
    expect(students.find((s) => s.studentId === ben)).toEqual({ studentId: ben, total: 1, complete: 1, missing: [] });
    expect(students.find((s) => s.studentId === ana)).toMatchObject({ total: 2, complete: 1, missing: [{ classId: gym, teacherName: 'Ms. Test Teacher' }] });
  });

  it('offers each design where it belongs, and keeps the rules of 9 to 12 apart', async () => {
    const keys = async () => (await hs.admin('get', TEMPLATES).expect(200)).body.defaults.map((t) => t.key);
    const rule = (body) => hs.admin('post', `${TEMPLATES}/assignments`, { docType: 'report_card', terms: null, ...body });
    expect(await keys()).toEqual(expect.arrayContaining(['report-card-high', 'report-card-high-provincial']));
    expect((await rule({ defaultKey: 'report-card-standard', grades: ['8', '9'] })).body.message).toMatch(/rule of their own/);
    expect((await rule({ defaultKey: 'report-card-standard', grades: ['9'] })).body.message).toMatch(/has no courses on it/);
    expect((await rule({ defaultKey: 'report-card-high', grades: null })).body.message).toMatch(/Pick the grades it is for/);
    // "Every grade" still means JK to 8.
    await rule({ defaultKey: 'report-card-standard', grades: null }).expect(201);
    const coverage = async () => (await hs.admin('get', `${TEMPLATES}/coverage?docType=report_card`).expect(200)).body;
    const before = await coverage();
    expect(before.grades).not.toContain('9');
    expect(before.highSchool.terms).toEqual([MID, FINAL, 'Semester 2 Midterm', 'Semester 2 Final']);
    expect(before.highSchool.cells[0]).toMatchObject({ grade: '9', source: 'default', defaultKey: 'report-card-high-provincial' });
    await rule({ defaultKey: 'report-card-high', grades: ['9', '10'] }).expect(201);
    const after = await coverage();
    expect(after.highSchool.cells.find((c) => c.grade === '9')).toMatchObject({ source: 'assignment', defaultKey: 'report-card-high' });
    expect(after.highSchool.cells.find((c) => c.grade === '11')).toMatchObject({ defaultKey: 'report-card-high-provincial' });

    // Without the right to grant credits there is no provincial card.
    await hs.pool.query('DELETE FROM school_credit_authority WHERE school = $1', [SCHOOL]);
    expect(await keys()).not.toContain('report-card-high-provincial');
    expect((await coverage()).highSchool.cells.find((c) => c.grade === '11')).toMatchObject({ defaultKey: 'report-card-high' });
    expect((await rule({ defaultKey: 'report-card-high-provincial', grades: ['11'] })).body.message).toMatch(/isn't set up to grant them/);

    // And a school that stops at Grade 8 sees what it always did.
    await hs.pool.query('UPDATE school_secondary_settings SET enabled = false WHERE school = $1', [SCHOOL]);
    await hs.pool.query('DELETE FROM report_template_assignments WHERE school = $1', [SCHOOL]);
    expect((await keys()).some((k) => k.startsWith('report-card-high'))).toBe(false);
    expect(await coverage()).not.toHaveProperty('highSchool');
  });

  it("the school's own design prints Grades 9 to 12 once it has courses on it", async () => {
    const { body: { template, draft } } = await hs.admin('post', TEMPLATES, { name: 'Our card', docType: 'report_card', fromDefault: 'report-card-high' }).expect(201);
    await hs.admin('post', `${TEMPLATES}/${template.templateId}/publish`, {}).expect(201);
    await hs.admin('post', `${TEMPLATES}/assignments`, { docType: 'report_card', templateId: template.templateId, grades: ['9'], terms: null }).expect(201);
    const printed = async () => (await hs.admin('get', `${TEMPLATES}/coverage?docType=report_card`).expect(200)).body.highSchool.cells.find((c) => c.grade === '9');
    expect(await printed()).toMatchObject({ source: 'assignment', name: 'Our card' });
    // A later version without them is passed over rather than printed empty.
    await hs.admin('put', `${TEMPLATES}/${template.templateId}/draft`, { doc: { ...draft, blocks: draft.blocks.filter((b) => b.type !== 'courses') }, rev: 1 }).expect(200);
    await hs.admin('post', `${TEMPLATES}/${template.templateId}/publish`, {}).expect(201);
    expect(await printed()).toMatchObject({ source: 'default', defaultKey: 'report-card-high-provincial' });
  }, 60000);
});
