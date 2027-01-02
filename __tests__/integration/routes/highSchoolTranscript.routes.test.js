// Transcripts through the API: what blocks one, that an issued one never
// changes, unofficial copies, and two records of one student.
jest.mock('../../../utils/pdfGenerator', () => ({ createPDFBuffer: jest.fn(async (html) => Buffer.from(html)), createPDFBuffers: jest.fn(), createPNGBuffer: jest.fn(), launchPDFBrowser: jest.fn(), openPage: jest.fn() }));

const { getApp } = require('../setup/integrationApp');
const { highSchool, SCHOOL } = require('../setup/highSchool');
const { changePeriod, periodsOf } = require('../../../services/secondary/creditAuthority');

let hs;
const url = (studentId, rest = 'transcript') => `/api/high-school/students/${studentId}/${rest}`;
const get = async (studentId) => (await hs.admin('get', url(studentId)).expect(200)).body.data;
const codes = (t) => t.problems.map((p) => p.code);
const pdfText = (res) => Buffer.from(res.body).toString();
const pdf = (path) => hs.admin('get', path).buffer(true).parse((res, done) => { const parts = []; res.on('data', (d) => parts.push(d)); res.on('end', () => done(null, Buffer.concat(parts))); });

/** Everything the form needs, on the student, the record and the school. */
async function complete(studentId, { oen = '123456789', birth = '2010-04-05' } = {}) {
  await hs.pool.query('UPDATE students_all SET oen = $2, date_of_birth = $3 WHERE student_id = $1', [studentId, oen, birth]);
  await hs.pool.query("UPDATE schools SET principal_name = 'Pat Example' WHERE school_code = $1", [SCHOOL]);
  await hs.pool.query("UPDATE school_secondary_settings SET ministry_school_number = '123456' WHERE school = $1", [SCHOOL]);
  await hs.admin('patch', url(studentId, 'record'), { legalLastName: 'Example', legalFirstNames: 'Sam' }).expect(200);
}
const issue = (studentId, stamp, more) => hs.admin('post', url(studentId, 'transcripts'), { issuedTo: 'Example University', stamp, ...more });

beforeAll(() => { getApp(); });
beforeEach(async () => { hs = await highSchool(); });

describe("the days the school could grant credits", () => {
  it('can be changed, but not so that a credit already earned falls outside them', async () => {
    const student = await hs.student('Sam Example', '11');
    const cls = await hs.course('ENG3U');
    await hs.enroll(cls, student);
    await hs.lock(cls, 'Semester 1 Midterm', { [student]: 70 });
    await hs.lock(cls, 'Semester 1 Final', { [student]: 72 }); // its report is of January 31, 2027
    const [{ authorityId }] = await periodsOf(SCHOOL);
    const change = (body) => changePeriod(SCHOOL, authorityId, body, null);
    await expect(change({ endedOn: '2026-12-31' })).rejects.toMatchObject({ status: 409, code: 'CREDITS_GRANTED', message: expect.stringMatching(/^1 mark that earned a credit was locked with a report on 2027-01-31/) });
    await expect(change({ grantedOn: '2027-02-01' })).rejects.toMatchObject({ code: 'CREDITS_GRANTED' });
    expect((await change({ grantedOn: '2026-09-01', endedOn: '2027-01-31' })).after).toMatchObject({ grantedOn: '2026-09-01', endedOn: '2027-01-31' });
  });
});

describe('issuing', () => {
  it('says what is missing, then keeps exactly what was issued', async () => {
    const student = await hs.student('Sam Example', '11');
    const cls = await hs.course('ENG3U');
    await hs.enroll(cls, student);
    await hs.lock(cls, 'Semester 1 Midterm', { [student]: 70 });
    const before = await get(student);
    expect(codes(before)).toEqual(['NO_LEGAL_NAME', 'NO_OEN', 'NO_BIRTH_DATE', 'NO_SCHOOL_NUMBER', 'NO_PRINCIPAL', 'NOTHING_YET']);
    const refused = await issue(student, before.stamp).expect(409);
    expect(refused.body).toMatchObject({ code: 'NOT_READY', data: { problems: expect.any(Array) } });

    await complete(student);
    await hs.lock(cls, 'Semester 1 Final', { [student]: 72 });
    const ready = await get(student);
    expect(ready).toMatchObject({ mayIssue: true, why: null, problems: [], waiting: [], issues: [] });
    expect(ready.contents.rows).toEqual([expect.objectContaining({ code: 'ENG3U', mark: '72', credit: '1.00', compulsory: 'X' })]);

    await issue(student, 'old').expect(409).then((r) => expect(r.body.code).toBe('CHANGED'));
    await issue(student, ready.stamp, { issuedTo: '  ' }).expect(400);
    const { body: { data: issued } } = await issue(student, ready.stamp, { reason: 'Application' }).expect(201);
    expect(issued).toMatchObject({ issuedTo: 'Example University', reason: 'Application', current: true });

    // The mark is corrected: the issued one still says what it said, and is marked as older.
    const { result_id: resultId } = await hs.one("SELECT r.result_id FROM course_results r JOIN course_mark_sheets m ON m.sheet_id = r.sheet_id WHERE m.role = 'final'");
    await hs.admin('patch', `/api/high-school/results/${resultId}`, { mark: 85, reason: 'A test was added wrong' }).expect(200);
    const after = await get(student);
    expect(after.contents.rows[0].mark).toBe('85');
    expect(after.issues).toEqual([expect.objectContaining({ issueId: issued.issueId, current: false })]);
    const copy = await pdf(`/api/high-school/transcripts/${issued.issueId}/transcript.pdf`).expect(200);
    expect(copy.headers['content-type']).toBe('application/pdf');
    expect(pdfText(copy)).toContain('ONTARIO STUDENT TRANSCRIPT');
    expect(pdfText(copy)).toContain('<td>72</td>');

    await expect(hs.pool.query("UPDATE transcript_issues SET contents = '{}'")).rejects.toThrow(/permanent record/);
    await expect(hs.pool.query('DELETE FROM transcript_issues')).rejects.toThrow(/permanent record/);
  });

  it('names a finished course whose marks aren’t locked', async () => {
    const student = await hs.student('Sam Example', '11');
    const cls = await hs.course('ENG3U');
    await hs.enroll(cls, student);
    expect((await get(student)).waiting).toEqual([]);
    await hs.pool.query("UPDATE reporting_periods SET starts_on = '2020-01-01', ends_on = '2020-02-01' WHERE semester_role = 'final'");
    expect((await get(student)).waiting).toEqual(['ENG3U']);
  });
});

describe('who may', () => {
  it('only the office, and only of its own school', async () => {
    const student = await hs.student('Sam Example', '11');
    await hs.teacher('get', url(student)).expect(403);
    await hs.teacher('get', url(student, 'transcript.pdf')).expect(403);
    await hs.admin('get', url('00000000-0000-4000-8000-000000000000')).expect(404);
    await hs.admin('get', '/api/high-school/transcripts/00000000-0000-4000-8000-000000000000/transcript.pdf').expect(404);
  });

  it('a school that never had credit authority has no transcripts; one that lost it prints only unofficial copies', async () => {
    const student = await hs.student('Sam Example', '11');
    const cls = await hs.course('ENG3U');
    await hs.enroll(cls, student);
    await complete(student);
    await hs.lock(cls, 'Semester 1 Final', { [student]: 72 });
    const { stamp } = await get(student);
    const { body: { data: { issueId } } } = await issue(student, stamp).expect(201);

    await hs.pool.query("UPDATE school_credit_authority SET ended_on = '2026-12-01'");
    const t = await get(student);
    expect(t).toMatchObject({ mayIssue: false, why: expect.stringContaining('unofficial copy') });
    await issue(student, t.stamp).expect(403);
    await pdf(`/api/high-school/transcripts/${issueId}/transcript.pdf`).expect(403);
    const copy = await pdf(url(student, 'transcript.pdf')).expect(200);
    expect(pdfText(copy)).toContain('UNOFFICIAL COPY');
    expect(pdfText(copy)).not.toContain('ONTARIO STUDENT TRANSCRIPT');

    await hs.pool.query('DELETE FROM school_credit_authority');
    for (const path of ['transcript', 'transcript.pdf']) await hs.admin('get', url(student, path)).expect(403).then((r) => expect(r.body.code ?? 'NO_CREDIT_AUTHORITY').toBe('NO_CREDIT_AUTHORITY'));
  });
});

describe('two records of one student', () => {
  async function twice() {
    const [now, old] = [await hs.student('Sam Example', '11'), await hs.student('Samuel Example', '11')];
    const [english, math] = [await hs.course('ENG3U'), await hs.course('MCR3U')];
    await hs.enroll(english, now);
    await hs.enroll(math, old);
    await complete(old);
    await complete(now);
    await hs.lock(english, 'Semester 1 Final', { [now]: 72 });
    await hs.lock(math, 'Semester 1 Final', { [old]: 64 });
    return { now, old };
  }

  it('stops a transcript until the office joins them', async () => {
    const { now, old } = await twice();
    await hs.admin('post', url(old, 'record/hours'), { doneOn: '2026-10-01', hours: 5, activity: 'Food bank' }).expect(201);
    await hs.admin('put', url(old, 'record/requirements/literacy'), { how: 'test' }).expect(200);
    const t = await get(now);
    expect(codes(t)).toEqual(['SECOND_RECORD']);
    const [other] = t.problems[0].others;
    expect(other).toMatchObject({ studentId: old, name: 'Samuel Example', grade: '11', courses: 1 });
    await issue(now, t.stamp).expect(409);

    const { body: { data: joined } } = await hs.admin('post', url(now, `record/same-as/${other.recordId}`)).expect(200);
    expect(joined.problems).toEqual([]);
    expect(joined.contents.rows.map((r) => r.code)).toEqual(['ENG3U', 'MCR3U']);
    const { body: { data: record } } = await hs.admin('get', url(old, 'record')).expect(200);
    expect(record.hours).toHaveLength(1);
    expect(record.requirements.literacy.how).toBe('test');
    // Moving a locked mark to the joined record isn't a correction of it.
    expect(record.attempts.map((a) => a.corrections)).toEqual([0, 0]);
    expect((await hs.one('SELECT COUNT(*)::int AS n FROM secondary_records')).n).toBe(1);
    await hs.admin('post', url(now, `record/same-as/${other.recordId}`)).expect(404);
  });

  it('or says they are two people, and isn’t asked again', async () => {
    const { now, old } = await twice();
    const [other] = (await get(now)).problems[0].others;
    const { body: { data } } = await hs.admin('post', url(now, `record/not-same-as/${other.recordId}`)).expect(200);
    expect(data.problems).toEqual([]);
    expect(codes(await get(old))).toEqual([]);
  });

  it('never joins a record that doesn’t look like the student’s', async () => {
    const { now } = await twice();
    const stranger = await hs.student('Robin Other', '11');
    await hs.admin('get', url(stranger, 'record')).expect(200);
    const { record_id: recordId } = await hs.one('SELECT record_id FROM secondary_record_students WHERE student_id = $1', [stranger]);
    await hs.admin('post', url(now, `record/same-as/${recordId}`)).expect(404);
    await hs.admin('post', url(now, 'record/same-as/nonsense')).expect(404);
  });
});

it('notes beside a course: the office’s letters, kept on a locked mark', async () => {
  const student = await hs.student('Sam Example', '11');
  const [senior, junior] = [await hs.course('ENG3U'), await hs.course('CHC2D')];
  for (const c of [senior, junior]) { await hs.enroll(c, student); await hs.lock(c, 'Semester 1 Final', { [student]: 72 }); }
  const note = async (cls, notes) => hs.admin('put', url(student, `record/courses/${(await hs.attempt(cls, student)).attempt_id}/transcript-notes`), { notes });
  await (await note(senior, ['F', 'S']));
  const t = await get(student);
  expect(t.contents.rows.find((r) => r.code === 'ENG3U').note).toBe('S F');
  expect((await note(junior, ['S'])).status).toBe(400);
  expect((await note(senior, ['Z'])).status).toBe(400);
  // A change is kept each time, but only a corrected mark is called one.
  expect((await note(senior, [])).body.data.attempts.find((a) => a.code === 'ENG3U')).toMatchObject({ transcriptNotes: [], corrections: 2, markCorrected: false });
});
