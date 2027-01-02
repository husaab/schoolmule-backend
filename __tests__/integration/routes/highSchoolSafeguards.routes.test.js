// What must never reach a student's permanent record by accident: marks of
// someone who left, another student's courses, a credit under the wrong rules.
// Made-up people only.
const { getApp } = require('../setup/integrationApp');
const { highSchool, SKILLS } = require('../setup/highSchool');

let hs;
const marksUrl = (classId, period) => `/api/high-school/classes/${classId}/marks/${hs.period[period]}`;
const FINAL = 'Semester 1 Final';
const leave = (classId, studentId) => hs.admin('delete', `/api/classes/${classId}/students/${studentId}`);
const entry = (attemptId, mark) => ({ attemptId, mark, skills: SKILLS, comment: 'Works with care.' });
/** Everything a final needs in the gradebook, for these students. */
const score = async (classId, ...students) => {
  for (const s of students) {
    await hs.pool.query(
      `INSERT INTO student_assessments (student_id, assessment_id, score, status)
       SELECT $1, a.assessment_id, 80, 'graded' FROM assessments a WHERE a.class_id = $2 AND NOT a.is_parent ON CONFLICT (student_id, assessment_id) DO NOTHING`, [s, classId]);
  }
};
const resultOf = (attemptId) => hs.one('SELECT result_id, mark, locked_at IS NOT NULL AS locked FROM course_results WHERE attempt_id = $1', [attemptId]);

beforeAll(() => { getApp(); });
beforeEach(async () => { hs = await highSchool(); });

describe('someone who left before the marks were locked', () => {
  it('has nothing locked on the sheet', async () => {
    const [stays, leaves] = [await hs.student('Sam Example'), await hs.student('Alex Sample')];
    const cls = await hs.course('ENL1W');
    for (const s of [stays, leaves]) await hs.enroll(cls, s);
    await score(cls, stays, leaves);
    const [a, b] = [(await hs.attempt(cls, stays)).attempt_id, (await hs.attempt(cls, leaves)).attempt_id];
    await hs.teacher('put', marksUrl(cls, FINAL), { students: [entry(a, 80), entry(b, 75)] }).expect(200);
    await hs.teacher('post', `${marksUrl(cls, FINAL)}/submit`).expect(200);
    expect((await leave(cls, leaves)).status).toBeLessThan(300);
    const { body } = await hs.admin('post', `${marksUrl(cls, FINAL)}/lock`).expect(200);
    expect(body.data.students.map((s) => s.name)).toEqual(['Sam Example']);
    expect(await resultOf(b)).toMatchObject({ locked: false });
    expect(await hs.attempt(cls, leaves)).toMatchObject({ status: 'left', mark: null, credit: 0 });
    expect((await hs.admin('patch', `/api/high-school/results/${(await resultOf(b)).result_id}`, { mark: 90, reason: 'Trying to correct it' })).status).toBe(409);
  });
});

describe('a student who joins after the marks were locked', () => {
  let cls, late;
  beforeEach(async () => {
    const first = await hs.student('Sam Example');
    cls = await hs.course('ENL1W');
    await hs.enroll(cls, first);
    await hs.lock(cls, FINAL, { [first]: 72 });
    late = await hs.student('Alex Sample');
    await hs.enroll(cls, late);
    await score(cls, late);
  });
  const add = (who, body) => who('post', `${marksUrl(cls, FINAL)}/late`, body);

  it('is added by the office, with the credit, and the others stay as they were', async () => {
    const { attempt_id: attemptId } = await hs.attempt(cls, late);
    const sheet = (await hs.admin('get', marksUrl(cls, FINAL)).expect(200)).body.data;
    expect(sheet.students.map((s) => [s.name, s.late])).toEqual([['Alex Sample', true], ['Sam Example', false]]);
    expect((await add(hs.teacher, entry(attemptId, 84))).status).toBe(403);
    expect((await add(hs.admin, { attemptId, mark: 84 })).body).toMatchObject({ code: 'INCOMPLETE', message: 'Alex has no learning skills yet.' });
    const { body } = await add(hs.admin, entry(attemptId, 84)).expect(200);
    expect(body.data).toMatchObject({ status: 'locked', median: 72 });
    expect(body.data.students.find((s) => s.attemptId === attemptId)).toMatchObject({ mark: 84, late: false, resultId: expect.any(String) });
    expect(await hs.attempt(cls, late)).toMatchObject({ status: 'completed', mark: 84, credit: 1 });
    expect(await hs.one('SELECT median FROM course_results WHERE attempt_id = $1', [attemptId])).toEqual({ median: 72 });
    expect((await add(hs.admin, entry(attemptId, 90))).body).toMatchObject({ code: 'MARKS_LOCKED' });
  });

  it('waits for the sheet to be locked like everyone else', async () => {
    const other = await hs.course('MTH1W');
    await hs.enroll(other, late);
    const { attempt_id: attemptId } = await hs.attempt(other, late);
    expect((await hs.admin('post', `${marksUrl(other, FINAL)}/late`, entry(attemptId, 84))).body).toMatchObject({ code: 'NOT_LOCKED' });
  });
});

describe('whose record it is', () => {
  const place = async (name, { oen, birth }) => {
    const id = await hs.student(name);
    await hs.pool.query('UPDATE students_all SET oen = $2, date_of_birth = $3 WHERE student_id = $1', [id, oen, birth]);
    return id;
  };
  const recordOf = async (studentId) => (await hs.one('SELECT record_id FROM secondary_record_students WHERE student_id = $1', [studentId])).record_id;

  it('is never shared because of an education number alone', async () => {
    const cls = await hs.course('ENL1W');
    const sam = await place('Sam Example', { oen: '123456789', birth: '2012-03-04' });
    const typo = await place('Alex Sample', { oen: '123-456-789', birth: '2012-08-09' });
    const twin = await place('Robin Example', { oen: '123456789', birth: '2012-03-04' });
    for (const s of [sam, typo, twin]) await hs.enroll(cls, s);
    expect(new Set([await recordOf(sam), await recordOf(typo), await recordOf(twin)]).size).toBe(3);
  });

  it('is the same one for the same number, name and birth date', async () => {
    const cls = await hs.course('ENL1W');
    const before = await place('Sam Example', { oen: '123456789', birth: '2012-03-04' });
    await hs.enroll(cls, before);
    const again = await place('sam example ', { oen: '123456789', birth: '2012-03-04' });
    await hs.enroll(cls, again);
    expect(await recordOf(again)).toBe(await recordOf(before));
  });
});

describe('the requirement a course counts toward', () => {
  it("takes only a course that fits it, unless it's a substitution", async () => {
    const student = await hs.student('Sam Example', '11');
    const cls = await hs.course('ENG3U');
    await hs.enroll(cls, student);
    await hs.lock(cls, FINAL, { [student]: 72 });
    const { attempt_id: id } = await hs.attempt(cls, student);
    const counts = (body) => hs.admin('put', `/api/high-school/students/${student}/record/courses/${id}/counts-as`, body);
    expect((await counts({ countsAs: 'science' })).body).toMatchObject({ code: 'DOES_NOT_FIT' });
    await counts({ countsAs: 'science', substitution: true }).expect(200);
    await counts({ countsAs: 'english_11' }).expect(200);
  });
});

describe('a reporting period', () => {
  it("can't change what it is for, or its days, while marks are with the office", async () => {
    const student = await hs.student('Sam Example');
    const cls = await hs.course('ENL1W');
    await hs.enroll(cls, student);
    await score(cls, student);
    await hs.teacher('put', marksUrl(cls, FINAL), { students: [entry((await hs.attempt(cls, student)).attempt_id, 80)] }).expect(200);
    await hs.teacher('post', `${marksUrl(cls, FINAL)}/submit`).expect(200);
    const change = (body) => hs.admin('patch', `/api/high-school/reporting-periods/${hs.period[FINAL]}`, body);
    expect((await change({ semesterRole: 'interim' })).body).toMatchObject({ code: 'MARKS_SUBMITTED' });
    expect((await change({ endsOn: '2027-01-29' })).body).toMatchObject({ code: 'MARKS_SUBMITTED' });
    await change({ issuedOn: '2027-02-12' }).expect(200);
    // However it changed, a sheet is never locked as something its teacher didn't submit it as.
    await hs.pool.query("UPDATE reporting_periods SET semester_role = 'interim' WHERE period_id = $1", [hs.period[FINAL]]);
    expect((await hs.admin('post', `${marksUrl(cls, FINAL)}/lock`)).body).toMatchObject({ code: 'PERIOD_CHANGED' });
    await hs.admin('post', `${marksUrl(cls, FINAL)}/reopen`, { note: 'Please look again' }).expect(200);
  });
});

describe('a class with marks', () => {
  it("can't move to another term once they are locked, and can before", async () => {
    const student = await hs.student('Sam Example');
    const cls = await hs.course('ENL1W');
    await hs.enroll(cls, student);
    const move = (termId) => hs.admin('patch', `/api/classes/${cls}`, { termId, termName: 'Semester' });
    await move(hs.terms.sem2).expect(200);
    await move(hs.terms.sem1).expect(200);
    await hs.lock(cls, FINAL, { [student]: 72 });
    expect((await move(hs.terms.sem2)).body).toMatchObject({ status: 'failed', message: expect.stringMatching(/locked marks/) });
    await hs.admin('patch', `/api/classes/${cls}`, { termId: hs.terms.sem1, subject: 'English 9' }).expect(200);
  });

  it("can't be deleted while they are with the office", async () => {
    const student = await hs.student('Sam Example');
    const cls = await hs.course('ENL1W');
    await hs.enroll(cls, student);
    await score(cls, student);
    await hs.teacher('put', marksUrl(cls, FINAL), { students: [entry((await hs.attempt(cls, student)).attempt_id, 80)] }).expect(200);
    await hs.teacher('post', `${marksUrl(cls, FINAL)}/submit`).expect(200);
    expect((await hs.admin('delete', `/api/classes/${cls}`)).status).toBe(409);
    // Nor lose them to another course, or to none.
    expect((await hs.teacher('patch', `/api/classes/${cls}`, { courseId: null })).status).toBe(409);
    expect(await hs.attempt(cls, student)).toMatchObject({ status: 'enrolled' });
  });

  it('keeps a withdrawal the office recorded when it gets another course', async () => {
    const student = await hs.student('Sam Example', '11');
    const cls = await hs.course('ENG3U');
    await hs.enroll(cls, student);
    await hs.pool.query("UPDATE course_attempts SET started_on = '2026-09-08' WHERE class_id = $1", [cls]);
    expect((await leave(cls, student)).status).toBeLessThan(300);
    const { attempt_id: id } = await hs.attempt(cls, student);
    await hs.admin('put', `/api/high-school/students/${student}/record/courses/${id}/leaving`, { as: 'withdrawn', mark: 41 }).expect(200);
    const { body: { data: other } } = await hs.admin('post', '/api/high-school/courses', { code: 'ENG3C' }).expect(201);
    await hs.admin('patch', `/api/classes/${cls}`, { courseId: other.courseId }).expect(200);
    expect(await hs.one('SELECT status, mark, code FROM course_attempts WHERE attempt_id = $1', [id])).toEqual({ status: 'withdrawn', mark: 41, code: 'ENG3U' });
  });
});
