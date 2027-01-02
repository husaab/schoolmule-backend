// A high school on terms of its own beside the other grades': two terms on at
// once, each grade in its own, and a school without any exactly as it was.
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { highSchool, SCHOOL, TEACHER } = require('../setup/highSchool');

const PARENT = '550e8400-e29b-41d4-a716-446655440020';
let hs;
const parent = (path) => authenticatedRequest('get', path, { userId: PARENT, role: 'PARENT', roles: ['PARENT'], email: 'parent@example.test', username: 'Test Parent', school: SCHOOL });
const addTerm = (name, startDate, endDate, more = {}) => hs.admin('post', '/api/terms', { name, startDate, endDate, academicYear: '2026-2027', ...more });
const terms = async () => Object.fromEntries((await hs.admin('get', '/api/terms').expect(200)).body.data.map((t) => [t.name, t]));
const on = async () => Object.values(await terms()).filter((t) => t.isActive).map((t) => t.name).sort();
const plainClass = (grade, subject, termId, termName) => hs.admin('post', '/api/classes', { grade, subject, teacherName: 'Test Teacher', teacherId: TEACHER, termId, termName });
const termOf = async (classId) => (await hs.one('SELECT term_name FROM classes WHERE class_id = $1', [classId])).term_name;

beforeAll(() => { getApp(); });
// "Semester 1" (on) and "Semester 2" are every grade's until the school adds its own for high school.
beforeEach(async () => { hs = await highSchool(); });

async function split() {
  const fall = (await addTerm('Fall', '2026-09-01', '2027-01-20', { highSchool: true, isActive: true }).expect(201)).body.data;
  const winter = (await addTerm('Winter', '2027-01-21', '2027-06-25', { highSchool: true }).expect(201)).body.data;
  return { fall, winter };
}

describe('a school with one set of terms', () => {
  it('has one term that is on, and hears of no other', async () => {
    expect((await hs.admin('get', '/api/terms/active').expect(200)).body.data).toMatchObject({ name: 'Semester 1', highSchool: false });
    await hs.admin('put', `/api/terms/${hs.terms.sem2}/activate`).expect(200);
    expect(await on()).toEqual(['Semester 2']);
    const active = (await hs.admin('get', '/api/terms/active').expect(200)).body.data;
    expect(active.name).toBe('Semester 2');
    expect(active).not.toHaveProperty('highSchoolTerm');
    expect((await hs.admin('get', '/api/high-school/terms/left-behind').expect(200)).body.data.terms).toEqual([]);
  });

  it('report designs are picked by the terms of JK to Grade 8 alone; Grades 9 to 12 go by reporting period', async () => {
    const terms = async () => (await hs.admin('get', '/api/report-templates/coverage?docType=report_card').expect(200)).body.terms;
    expect(await terms()).toEqual(['Semester 1', 'Semester 2']);
    await split();
    expect(await terms()).toEqual(['Semester 1', 'Semester 2']);
  });

  it('can add terms of its own only once high school is on', async () => {
    await hs.pool.query('UPDATE school_secondary_settings SET enabled = false');
    expect((await addTerm('Fall', '2026-09-01', '2027-01-20', { highSchool: true }).expect(400)).body.message).toMatch(/Turn on high school/);
  });
});

describe('terms of its own', () => {
  it('each of the two has one that is on', async () => {
    const { winter } = await split();
    expect(await on()).toEqual(['Fall', 'Semester 1']);
    expect((await hs.admin('get', '/api/terms/active').expect(200)).body.data).toMatchObject({ name: 'Semester 1', highSchoolTerm: { name: 'Fall', highSchool: true } });
    await hs.admin('put', `/api/terms/${hs.terms.sem2}/activate`).expect(200);
    expect(await on()).toEqual(['Fall', 'Semester 2']);
    await hs.admin('put', `/api/terms/${winter.termId}`, { name: 'Winter', startDate: '2027-01-21', endDate: '2027-06-25', academicYear: '2026-2027', isActive: true }).expect(200);
    expect(await on()).toEqual(['Semester 2', 'Winter']);
    expect((await terms()).Winter.highSchool).toBe(true); // a save that doesn't say keeps it
  });

  it('starts each one’s first term with the school year', async () => {
    await split();
    await hs.pool.query('UPDATE terms SET is_active = false');
    const res = await hs.admin('put', `/api/school-years/${hs.yearId}/activate`);
    expect([res.status, res.body.data?.activatedTerm?.name]).toEqual([200, 'Semester 1']);
    expect(await on()).toEqual(['Fall', 'Semester 1']);
  });

  it('never shares a name or a class with the other grades’ terms', async () => {
    expect((await addTerm(' semester 1', '2026-09-01', '2027-01-20', { highSchool: true }).expect(409)).body.message).toMatch(/already has a "semester 1"/);
    const { fall } = await split();
    await addTerm('Fall', '2026-09-01', '2026-12-20').expect(409);
    await addTerm('Term 3', '2027-04-01', '2027-06-20').expect(201);
    expect((await plainClass('5', 'Math', fall.termId, 'Fall').expect(409)).body.message).toMatch(/only for Grades 9 to 12/);
    await plainClass('5', 'Math', hs.terms.sem1, 'Semester 1').expect(201);
    await plainClass('10', 'Homeroom', fall.termId, 'Fall').expect(201);
    const sem1 = (await terms())['Semester 1'];
    expect((await hs.admin('put', `/api/terms/${sem1.termId}`, { ...sem1, highSchool: true }).expect(409)).body.message).toMatch(/has classes in other grades/);
    expect(await on()).toEqual(['Fall', 'Semester 1']);
  });

  it('moves a course that runs all year with the high school’s own', async () => {
    const cls = await hs.course('ENG3U', { span: 'full_year' });
    expect(await termOf(cls)).toBe('Semester 1');
    const { winter } = await split();
    expect(await termOf(cls)).toBe('Fall');
    await hs.admin('put', `/api/terms/${hs.terms.sem2}/activate`).expect(200);
    expect(await termOf(cls)).toBe('Fall');
    await hs.admin('put', `/api/terms/${winter.termId}/activate`).expect(200);
    expect(await termOf(cls)).toBe('Winter');
  });

  it('takes over the classes and reporting periods the old terms still hold', async () => {
    const cls = await hs.course('ENG3U');
    const young = (await plainClass('5', 'Math', hs.terms.sem1, 'Semester 1').expect(201)).body.data.classId;
    const student = await hs.student('Sam Example', '11');
    await hs.enroll(cls, student);
    await hs.lock(cls, 'Semester 1 Midterm', { [student]: 70 });
    const { fall } = await split();
    const left = async () => (await hs.admin('get', '/api/high-school/terms/left-behind').expect(200)).body.data.terms;
    expect(await left()).toEqual([{ termId: hs.terms.sem1, name: 'Semester 1', classes: 1, periods: 2 }, { termId: hs.terms.sem2, name: 'Semester 2', classes: 0, periods: 2 }]);
    await hs.admin('post', '/api/high-school/terms/move-over', { fromTermId: hs.terms.sem1, toTermId: hs.terms.sem2 }).expect(400);
    await hs.teacher('post', '/api/high-school/terms/move-over', { fromTermId: hs.terms.sem1, toTermId: fall.termId }).expect(403);
    const averaged = async (termId) => (await hs.admin('get', `/api/analytics/classes-health?termId=${termId}`).expect(200)).body.data.classes.map((c) => c.classId);
    expect(await averaged(hs.terms.sem1)).toEqual([cls]); // a class with no work yet isn't in the numbers
    const { body: { data } } = await hs.admin('post', '/api/high-school/terms/move-over', { fromTermId: hs.terms.sem1, toTermId: fall.termId }).expect(200);
    expect(data).toEqual({ classes: 1, periods: 2, from: 'Semester 1', to: 'Fall' });
    expect([await termOf(cls), await termOf(young)]).toEqual(['Fall', 'Semester 1']);
    expect((await left()).map((t) => t.name)).toEqual(['Semester 2']);
    expect([await averaged(hs.terms.sem1), await averaged(fall.termId)]).toEqual([[], [cls]]); // not the ones kept from before
    await hs.lock(cls, 'Semester 1 Final', { [student]: 72 }); // its marks go on as before
    expect(await hs.attempt(cls, student)).toMatchObject({ status: 'completed', credit: 1 });
    // A new period goes by the high school's own terms.
    const period = { name: 'Extra', startsOn: '2027-02-01', endsOn: '2027-02-20', issuedOn: '2027-02-25', semesterRole: 'interim', fullYearRole: 'none' };
    await hs.admin('post', '/api/high-school/reporting-periods', { ...period, termId: hs.terms.sem2 }).expect(400);
    await hs.admin('post', '/api/high-school/reporting-periods', { ...period, termId: fall.termId }).expect(201);
  });
});

describe('each child in their own term', () => {
  let young; let older; let fall;
  beforeEach(async () => {
    await hs.pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, 'parent@example.test', 'Test Parent', '!', 'Test', 'Parent', $2, 'PARENT', true, true)`, [PARENT, SCHOOL]);
    young = await hs.student('Lee Example', '5');
    older = await hs.student('Sam Example', '11');
    for (const id of [young, older]) {
      await hs.pool.query("INSERT INTO parent_students (student_id, parent_id, parent_name, parent_email, relation, school) VALUES ($1, $2, 'Test Parent', 'parent@example.test', 'Mother', $3)", [id, PARENT, SCHOOL]);
    }
    ({ fall } = await split());
    const youngClass = (await plainClass('5', 'Math', hs.terms.sem1, 'Semester 1').expect(201)).body.data.classId;
    const olderClass = (await plainClass('11', 'Chemistry', fall.termId, 'Fall').expect(201)).body.data.classId;
    for (const [cls, student, score] of [[youngClass, young, 90], [olderClass, older, 70]]) {
      await hs.pool.query('INSERT INTO class_students (class_id, student_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [cls, student]);
      const { body: { data } } = await hs.admin('post', '/api/assessments', { classId: cls, name: 'Quiz', maxScore: 100 }).expect(201);
      await hs.pool.query('UPDATE assessments SET is_published = true, published_at = NOW(), weight_percent = 100, weight_points = 100 WHERE assessment_id = $1', [data.assessmentId]);
      await hs.pool.query("INSERT INTO student_assessments (student_id, assessment_id, score, status) VALUES ($1, $2, $3, 'graded') ON CONFLICT (student_id, assessment_id) DO UPDATE SET score = $3", [student, data.assessmentId, score]);
    }
  });

  it('on the parent’s overview and grades', async () => {
    const { children } = (await parent('/api/parent-portal/summary').expect(200)).body.data;
    expect(Object.fromEntries(children.map((c) => [c.name, [c.overallAvg, c.classCount]]))).toEqual({ 'Lee Example': [90, 1], 'Sam Example': [70, 1] });
    const grades = async (id) => (await parent(`/api/parent-portal/students/${id}/grades`).expect(200)).body.data;
    expect((await grades(young)).termId).toBe(hs.terms.sem1);
    expect(await grades(older)).toMatchObject({ termId: fall.termId, classes: [{ subject: 'Chemistry' }] });
    const news = (await parent('/api/parent-portal/recent-publications').expect(200)).body.data.items;
    expect(news.map((i) => i.studentId).sort()).toEqual([young, older].sort());
  });

  it('on the office’s student page', async () => {
    const overview = async (id) => (await hs.admin('get', `/api/students/${id}/overview`).expect(200)).body.data;
    const sam = await overview(older);
    expect([sam.defaultTermId, sam.terms.map((t) => t.name)]).toEqual([fall.termId, ['Fall', 'Winter']]);
    expect((await overview(young)).terms.map((t) => t.name)).toEqual(['Semester 1', 'Semester 2']);
    expect((await hs.admin('get', `/api/students/${older}/grades`).expect(200)).body.data.termId).toBe(fall.termId);
  });

  it('in the one rule for which classes are current', async () => {
    const { selectCurrentTerm, inCurrentTerm } = require('../../../queries/termScope');
    const now = async () => {
      const { rows: [term] } = await hs.pool.query(selectCurrentTerm, [SCHOOL, hs.yearId]);
      return (await hs.pool.query(`SELECT c.subject FROM classes c WHERE c.school = $3 AND ${inCurrentTerm('c', '$1', '$2')} ORDER BY 1`, [term.term_id, term.name, SCHOOL])).rows.map((r) => r.subject);
    };
    expect(await now()).toEqual(['Chemistry', 'Math']);
    await hs.admin('put', `/api/terms/${hs.terms.sem2}/activate`).expect(200);
    expect(await now()).toEqual(['Chemistry']);
  });
});
