// A student's high school record: credits from before, hours, literacy and the
// office's decisions, and the diploma progress they add up to. Made-up people.
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null });
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));

const { authenticatedRequest, getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');

const SCHOOL = 'ALHAADIACADEMY';
const TEACHER = '550e8400-e29b-41d4-a716-446655440010';

describe('Integration: a high school record', () => {
  let pool, s, url;
  beforeAll(() => { getApp(); pool = getTestPool(); });
  const admin = (method, path, body) => authenticatedRequest(method, path).send(body);
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const student = async (grade) => (await admin('post', '/api/students', { name: `Test Student ${grade}`, grade }).expect(201)).body.data.studentId;
  const prior = (body) => admin('post', `${url}/prior`, { source: 'transfer', completedOn: '2026-06-28', mark: 70, otherSchool: 'Test High School', ...body });
  const requirement = (data, id) => data.progress.other.find((o) => o.id === id);

  beforeEach(async () => {
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, 'teacher@example.test', 'Test Teacher', '!', 'Test', 'Teacher', $2, 'TEACHER', true, true)`, [TEACHER, SCHOOL]);
    await pool.query(`INSERT INTO school_secondary_settings (school, enabled, top_grade) VALUES ($1, true, '12')`, [SCHOOL]);
    s = await student('11');
    url = `/api/high-school/students/${s}/record`;
    await admin('patch', url, { grade9Year: 2024 }).expect(200);
  });

  it('starts empty, for the office only, and never for Grade 8', async () => {
    const { data } = (await admin('get', url).expect(200)).body;
    expect(data).toMatchObject({ grade: '11', attempts: [], progress: { credits: { needed: 30, earned: 0 }, rules: { from: 2024 }, ready: false } });
    expect((await authenticatedRequest('get', url, { userId: TEACHER, email: 'teacher@example.test', username: 'T', role: 'TEACHER', school: SCHOOL })).status).toBe(403);
    expect((await admin('get', `/api/high-school/students/${await student('8')}/record`)).body.code).toBe('NO_RECORD');
    expect((await one('SELECT COUNT(*)::int AS n FROM secondary_records')).n).toBe(1);
  });

  it('keeps the details a transcript needs', async () => {
    const { data } = (await admin('patch', url, { legalLastName: ' Example ', legalFirstNames: 'Test Middle', enteredOn: '2024-09-03' }).expect(200)).body;
    expect(data.record).toMatchObject({ legalLastName: 'Example', legalFirstNames: 'Test Middle', enteredOn: '2024-09-03', hoursRequired: 40 });
    expect((await admin('patch', url, { grade9Year: 'soon' })).status).toBe(400);
  });

  it('adds, changes and deletes credits from before', async () => {
    const added = (await prior({ code: 'eng2d' }).expect(201)).body.data;
    expect(added.attempts).toEqual([expect.objectContaining({ code: 'ENG2D', grade: '10', creditEarned: 1, source: 'transfer', otherSchool: 'Test High School' })]);
    expect(added.progress.compulsory.slots.find((x) => x.id === 'english_10').earned).toBe(1);
    const { attemptId } = added.attempts[0];
    expect((await admin('patch', `${url}/prior/${attemptId}`, { mark: 45 }).expect(200)).body.data.attempts[0]).toMatchObject({ status: 'failed', creditEarned: 0, mark: 45 });
    expect((await admin('delete', `${url}/prior/${attemptId}`).expect(200)).body.data.attempts).toEqual([]);
    expect((await prior({ code: 'ISL9' })).body.message).toMatch(/Ministry course code/);
    const equal = (await admin('post', `${url}/prior`, { source: 'equivalent', credits: 8, compulsoryCredits: 5, completedOn: '2026-09-01' }).expect(201)).body.data;
    expect(equal.progress).toMatchObject({ credits: { earned: 8 }, compulsory: { granted: 5, left: 12 } });
  });

  it('adds up the hours and the other requirements', async () => {
    const { data } = (await admin('post', `${url}/hours`, { doneOn: '2026-10-03', hours: 12.5, activity: 'Food bank' }).expect(201)).body;
    expect(requirement(data, 'hours')).toMatchObject({ done: 12.5, needed: 40, met: false });
    const entry = `${url}/hours/${data.hours[0].entryId}`;
    expect(requirement((await admin('patch', entry, { doneOn: '2026-10-03', hours: 40, activity: 'Food bank' }).expect(200)).body.data, 'hours').met).toBe(true);
    await admin('delete', entry).expect(200);
    expect(requirement((await admin('put', `${url}/requirements/literacy`, { how: 'test', metOn: '2026-04-01' }).expect(200)).body.data, 'literacy')).toMatchObject({ met: true, how: 'Passed the literacy test' });
    expect(requirement((await admin('put', `${url}/requirements/literacy`, { how: null }).expect(200)).body.data, 'literacy').met).toBe(false);
    expect((await admin('put', `${url}/requirements/financial_literacy`, { how: 'modules', mark: 65 })).body.message).toMatch(/70%/);
  });

  it('follows the office on what a course counts as, within the limits', async () => {
    const add = async (code) => (await prior({ code }).expect(201)).body.data.attempts.find((a) => a.code === code).attemptId;
    const social = await add('HSB4U');
    const put = (id, body) => admin('put', `${url}/courses/${id}/counts-as`, body);
    const done = (await put(social, { countsAs: 'arts', substitution: true }).expect(200)).body.data;
    expect(done.progress).toMatchObject({ substitutions: { used: 1, allowed: 3 } });
    expect(done.progress.compulsory.slots.find((x) => x.id === 'arts').earned).toBe(1);
    expect((await put(await add('DCO3O'), { countsAs: 'arts', substitution: true })).body.code).toBe('NO_SUBSTITUTION');
    expect((await put(social, { countsAs: 'nothing' })).status).toBe(400);
    for (const code of ['CLU3M', 'BAF3M']) await put(await add(code), { countsAs: 'tech', substitution: true }).expect(200);
    expect((await put(await add('ICS3U'), { countsAs: 'tech', substitution: true })).body.code).toBe('TOO_MANY_SUBSTITUTIONS');
  });

  it('asks what it was when a student left a class', async () => {
    const { record_id: recordId } = await one('SELECT record_id FROM secondary_record_students WHERE student_id = $1', [s]);
    const left = async (grade) => (await one(
      `INSERT INTO course_attempts (school, record_id, source, student_id, class_id, code, title, grade, is_ministry, credit_value, status, started_on, ended_on)
       VALUES ($1, $2, 'class', $3, gen_random_uuid(), 'X', 'X', $4, true, 1, 'left', '2026-09-08', '2026-11-20') RETURNING attempt_id`, [SCHOOL, recordId, s, grade])).attempt_id;
    const [eleven, ten] = [await left('11'), await left('10')];
    expect((await admin('get', url)).body.data.undecided.sort()).toEqual([eleven, ten].sort());
    const put = (id, body) => admin('put', `${url}/courses/${id}/leaving`, body);
    expect((await put(eleven, { as: 'withdrawn' })).body.message).toMatch(/Enter the mark/);
    expect((await put(ten, { as: 'withdrawn', mark: 60 })).body.message).toMatch(/Grade 11 or 12/);
    await put(eleven, { as: 'withdrawn', mark: 61 }).expect(200);
    expect((await put(ten, { as: 'void' }).expect(200)).body.data.undecided).toEqual([]);
  });

  it("is never another school's", async () => {
    await pool.query("INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Playground') ON CONFLICT DO NOTHING");
    const { student_id: other } = await one("INSERT INTO students_all (name, grade, school, school_year_id) SELECT 'Other', '11', 'PLAYGROUND', school_year_id FROM school_years WHERE school = 'PLAYGROUND' LIMIT 1 RETURNING student_id");
    expect((await admin('get', `/api/high-school/students/${other}/record`)).status).toBe(404);
  });
});
