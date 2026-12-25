// Absence reasons and notes against the real schema: what a save keeps and
// clears, how they travel between daily and class attendance, who may read
// them, the school's list, and the list over a range with its export.
const { authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { KINDS } = require('../../../services/assistant/actions/kinds');

const SCHOOL = 'ALHAADIACADEMY';
const TEACHER = { userId: '550e8400-e29b-41d4-a716-446655440001', email: 'teacher@test.com', role: 'TEACHER' };
const PARENT = { userId: '550e8400-e29b-41d4-a716-446655440008', email: 'parent@test.com', role: 'PARENT' };
const STUDENT = { userId: '550e8400-e29b-41d4-a716-446655440007', email: 'child@test.com', role: 'STUDENT' };
const OTHER_ADMIN = { userId: '550e8400-e29b-41d4-a716-446655440009', email: 'other@test.com', school: 'PLAYGROUND' };
const DAY = '2025-10-15';
const NOTE = 'Doctor called, broken arm';

const pool = () => getTestPool();
let alice, bob, classId, reasons;

const reasonList = async (who) => (await authenticatedRequest('get', '/api/attendance/reasons', who)).body.data;
beforeEach(async () => {
  await pool().query(`INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Playground')`);
  for (const u of [TEACHER, PARENT, STUDENT]) {
    await pool().query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, 'x', 'Test', 'Person', $4, $5, true, true)`, [u.userId, u.email, u.email, SCHOOL, u.role]);
  }
  const student = async (name) => (await pool().query(
    `INSERT INTO students (name, school, grade, school_year_id) SELECT $1, $2, '5', school_year_id FROM school_years WHERE school = $2 AND is_active RETURNING student_id`, [name, SCHOOL])).rows[0].student_id;
  [alice, bob] = [await student('Alice Test'), await student('Bob Test')];
  const { rows: [term] } = await pool().query(
    `INSERT INTO terms (school, name, start_date, end_date, academic_year, is_active) VALUES ($1, 'Term 1', '2025-09-01', '2025-12-20', '2025-2026', true) RETURNING term_id`, [SCHOOL]);
  ({ rows: [{ class_id: classId }] } = await pool().query(
    `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, term_id, term_name) VALUES ($1, '5', 'Math', 'T', $2, $3, 'Term 1') RETURNING class_id`, [SCHOOL, TEACHER.userId, term.term_id]));
  for (const id of [alice, bob]) await pool().query('INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)', [classId, id]);
  await pool().query(`INSERT INTO parent_students (student_id, parent_id, parent_email, relation, school) VALUES ($1, $2, $3, 'Mother', $4)`, [alice, PARENT.userId, PARENT.email, SCHOOL]);
  reasons = Object.fromEntries((await reasonList()).map((r) => [r.label, r.reasonId]));
});

const saveDaily = (entries, cleared = [], who) => authenticatedRequest('post', '/api/attendance/general', who).send({ attendanceDate: DAY, entries, cleared });
const saveClass = (entries, cleared = []) => authenticatedRequest('post', '/api/attendance/class', TEACHER).send({ classId, attendanceDate: DAY, entries, cleared });
const daily = async (id = alice) => (await authenticatedRequest('get', `/api/attendance/general?date=${DAY}`)).body.data.find((m) => m.studentId === id);
const inClass = async (id = alice) => (await authenticatedRequest('get', `/api/attendance/class/${classId}?date=${DAY}`, TEACHER)).body.data.find((m) => m.studentId === id);
const sick = (over = {}) => ({ studentId: alice, status: 'ABSENT', reasonId: reasons.Sick, note: NOTE, ...over });

describe('saving a reason and a note', () => {
  it('stores them on Absent and Late, trims an empty note, and never on Present', async () => {
    expect((await saveDaily([sick(), { studentId: bob, status: 'LATE', reasonId: null, note: '   ' }])).status).toBe(200);
    expect(await daily()).toEqual({ studentId: alice, status: 'ABSENT', reasonId: reasons.Sick, note: NOTE });
    expect(await daily(bob)).toEqual({ studentId: bob, status: 'LATE', reasonId: null, note: null });
    await saveDaily([sick({ status: 'PRESENT' })]);
    expect(await daily()).toEqual({ studentId: alice, status: 'PRESENT', reasonId: null, note: null });
  });

  it('an older app keeps them while the mark is unchanged, and clears them when it changes', async () => {
    await saveDaily([sick()]);
    await saveDaily([{ studentId: alice, status: 'ABSENT' }]);
    expect(await daily()).toMatchObject({ reasonId: reasons.Sick, note: NOTE });
    expect(await inClass()).toMatchObject({ reasonId: reasons.Sick, note: NOTE });
    await saveDaily([{ studentId: alice, status: 'LATE' }]);
    expect(await daily()).toMatchObject({ status: 'LATE', reasonId: null, note: null });

    await saveClass([sick()]);
    await saveClass([{ studentId: alice, status: 'ABSENT' }]);
    expect(await inClass()).toMatchObject({ source: 'class', reasonId: reasons.Sick, note: NOTE });
    await saveClass([{ studentId: alice, status: 'PRESENT' }]);
    expect(await inClass()).toMatchObject({ status: 'PRESENT', reasonId: null, note: null });
  });

  it('naming one of them leaves the other, and null clears', async () => {
    await saveDaily([sick()]);
    await saveDaily([{ studentId: alice, status: 'ABSENT', reasonId: reasons.Travel }]);
    expect(await daily()).toMatchObject({ reasonId: reasons.Travel, note: NOTE });
    await saveDaily([{ studentId: alice, status: 'ABSENT', reasonId: null, note: null }]);
    expect(await daily()).toMatchObject({ reasonId: null, note: null });
  });

  it('refuses another school\'s reason, a made-up one and an over-long note, saving nothing', async () => {
    const [theirs] = await reasonList(OTHER_ADMIN);
    for (const bad of [{ reasonId: theirs.reasonId }, { reasonId: 'sick' }, { note: 'x'.repeat(501) }]) {
      const res = await saveDaily([{ studentId: bob, status: 'ABSENT' }, sick(bad)]);
      expect(res.status).toBe(400);
    }
    expect((await saveClass([sick({ reasonId: theirs.reasonId })])).body.code).toBe('REASON_GONE');
    expect(await daily(bob)).toBeUndefined();
  });
});

describe('between daily and class attendance', () => {
  it('travels with the daily mark; clearing it brings back the teacher\'s own mark, reason and note', async () => {
    await saveClass([{ studentId: alice, status: 'LATE', reasonId: reasons.Travel, note: 'Bus was late' }]);
    await saveDaily([sick()]);
    expect(await inClass()).toEqual({ studentId: alice, status: 'ABSENT', source: 'general', reasonId: reasons.Sick, note: NOTE });
    // A second daily save must not mistake the copy for the teacher's own.
    await saveDaily([sick({ note: 'Second call' })]);
    await saveDaily([], [alice]);
    expect(await inClass()).toEqual({ studentId: alice, status: 'LATE', source: 'class', reasonId: reasons.Travel, note: 'Bus was late' });
  });

  it('a teacher\'s later mark wins in the class only', async () => {
    await saveDaily([sick()]);
    await saveClass([{ studentId: alice, status: 'LATE', reasonId: reasons.Other, note: null }]);
    expect(await inClass()).toMatchObject({ status: 'LATE', source: 'class', reasonId: reasons.Other, note: null });
    expect(await daily()).toMatchObject({ status: 'ABSENT', reasonId: reasons.Sick, note: NOTE });
    await saveDaily([], [alice]);
    expect(await inClass()).toMatchObject({ status: 'LATE', reasonId: reasons.Other });
  });
});

describe('who sees what', () => {
  beforeEach(() => saveDaily([sick()]));

  it('a parent sees the reason and that it is excused, and nothing of the note', async () => {
    const res = await authenticatedRequest('get', `/api/parent-portal/students/${alice}/attendance?from=2025-10-01&to=2025-10-31`, PARENT);
    expect(res.status).toBe(200);
    expect(res.body.data.days).toEqual([expect.objectContaining({ status: 'ABSENT', reason: 'Sick', excused: true })]);
    expect(res.text).not.toContain(NOTE);
    expect(res.text).not.toMatch(/note/i);
  });

  it('parents and students can\'t reach the staff routes, and staff see the note on the profile', async () => {
    for (const who of [PARENT, STUDENT]) {
      for (const path of [`general?date=${DAY}`, `general/absences?from=${DAY}&to=${DAY}`, `general/absences.csv?from=${DAY}&to=${DAY}`, `class/${classId}?date=${DAY}`, 'reasons']) {
        const res = await authenticatedRequest('get', `/api/attendance/${path}`, who);
        expect([path, res.status]).toEqual([path, 403]);
        expect(res.text).not.toContain(NOTE);
      }
      const profile = await authenticatedRequest('get', `/api/students/${alice}/overview`, who);
      expect(profile.status).toBe(403);
    }
    const profile = await authenticatedRequest('get', `/api/students/${alice}/overview`);
    expect(profile.body.data.attendance.days).toEqual([expect.objectContaining({ status: 'ABSENT', reason: 'Sick', excused: true, note: NOTE })]);
  });

  it('another school sees none of it', async () => {
    const res = await authenticatedRequest('get', `/api/attendance/general/absences?from=${DAY}&to=${DAY}`, OTHER_ADMIN);
    expect(res.body).toMatchObject({ data: [], summary: { total: 0 } });
    for (const [method, path] of [['patch', reasons.Sick], ['delete', reasons.Other]]) {
      const r = await authenticatedRequest(method, `/api/attendance/reasons/${path}`, OTHER_ADMIN).send({ label: 'Theirs' });
      expect(r.status).toBe(404);
    }
    expect((await reasonList()).map((r) => r.label)).toContain('Sick');
  });
});

describe('the school\'s list', () => {
  it('starts with the defaults, for a new school too', async () => {
    const labels = ['Sick', 'Medical appointment', 'Family reason', 'Religious holiday', 'Travel', 'Weather or transport', 'Other', 'Unexplained'];
    expect((await reasonList()).map((r) => r.label)).toEqual(labels);
    expect((await reasonList(OTHER_ADMIN)).map((r) => r.label)).toEqual(labels);
  });

  it('is added to, renamed, reordered, retired and brought back; a used reason can\'t be deleted', async () => {
    const added = await authenticatedRequest('post', '/api/attendance/reasons').send({ label: ' School trip ', excused: true });
    expect(added.status).toBe(201);
    const trip = added.body.data.at(-1);
    expect(trip).toMatchObject({ label: 'School trip', excused: true, retired: false, inUse: false });
    expect((await authenticatedRequest('post', '/api/attendance/reasons').send({ label: 'SICK', excused: true })).body.code).toBe('REASON_TAKEN');

    const order = [trip.reasonId, ...added.body.data.slice(0, -1).map((r) => r.reasonId)];
    const ordered = await authenticatedRequest('put', '/api/attendance/reasons/order').send({ reasonIds: order });
    expect(ordered.body.data[0].label).toBe('School trip');

    await saveClass([sick()]);
    await saveDaily([{ studentId: alice, status: 'PRESENT' }]); // now only underneath, in teacher_reason_id
    const refused = await authenticatedRequest('delete', `/api/attendance/reasons/${reasons.Sick}`);
    expect([refused.status, refused.body.code]).toEqual([409, 'REASON_IN_USE']);
    const retired = await authenticatedRequest('patch', `/api/attendance/reasons/${reasons.Sick}`).send({ retired: true });
    expect(retired.body.data.find((r) => r.reasonId === reasons.Sick)).toMatchObject({ label: 'Sick', retired: true, inUse: true });
    const back = await authenticatedRequest('patch', `/api/attendance/reasons/${reasons.Sick}`).send({ retired: false, label: 'Ill', excused: false });
    expect(back.body.data.find((r) => r.reasonId === reasons.Sick)).toMatchObject({ label: 'Ill', excused: false, retired: false });
    expect((await authenticatedRequest('delete', `/api/attendance/reasons/${trip.reasonId}`)).body.data).toHaveLength(8);
  });

  it('a teacher reads it and can\'t change it', async () => {
    expect(await reasonList(TEACHER)).toHaveLength(8);
    expect((await authenticatedRequest('post', '/api/attendance/reasons', TEACHER).send({ label: 'Mine', excused: true })).status).toBe(403);
    expect((await authenticatedRequest('delete', `/api/attendance/reasons/${reasons.Other}`, TEACHER)).status).toBe(403);
  });
});

describe('absences over a range', () => {
  const list = (qs = '') => authenticatedRequest('get', `/api/attendance/general/absences?from=2025-10-01&to=2025-10-31${qs}`);
  beforeEach(() => saveDaily([sick({ note: '=HYPERLINK("x")' }), { studentId: bob, status: 'LATE' }]));

  it('counts no reason as neither, and filters by reason, excused, mark, grade and name', async () => {
    const { body } = await list();
    expect(body.summary).toEqual({ total: 2, absent: 1, late: 1, excused: 1, unexcused: 0, noReason: 1 });
    const names = async (qs) => (await list(qs)).body.data.map((r) => r.name);
    expect(await names(`&reasonId=${reasons.Sick},${reasons.Travel}`)).toEqual(['Alice Test']);
    expect(await names('&excused=excused')).toEqual(['Alice Test']);
    expect(await names('&excused=unexcused')).toEqual([]);
    expect(await names('&excused=none')).toEqual(['Bob Test']);
    expect(await names('&status=LATE&grade=5&q=bob')).toEqual(['Bob Test']);
    expect(await names('&q=%25')).toEqual([]);
    expect((await list('&excused=maybe')).status).toBe(400);
  });

  it('exports what is filtered, and a note can\'t run as a formula', async () => {
    const res = await authenticatedRequest('get', '/api/attendance/general/absences.csv?from=2025-10-01&to=2025-10-31');
    expect(res.headers['content-disposition']).toContain('absences_2025-10-01_to_2025-10-31.csv');
    expect(res.text.replace('\uFEFF', '').trim().split('\r\n')).toEqual([
      '"Date","Student","Grade","Mark","Reason","Excused or unexcused","Staff note"',
      `"${DAY}","Alice Test","5","Absent","Sick","Excused","'=HYPERLINK(""x"")"`,
      `"${DAY}","Bob Test","5","Late","No reason given","",""`,
    ]);
  });
});

describe('Muley', () => {
  // Muley's own read and write, through the real routes.
  const read = async (_name, { query }) => (await authenticatedRequest('get', `/api/attendance/general?date=${query.date}`)).body;
  const write = async (_name, { body }) => {
    const res = await authenticatedRequest('post', '/api/attendance/general').send(body);
    if (res.status !== 200) throw Object.assign(new Error(res.body.message), { code: res.body.code });
  };
  const kind = KINDS.general_attendance;
  const args = { date: DAY };

  it('leaves them on a mark it doesn\'t change, and an undo brings them back', async () => {
    await saveDaily([sick()]);
    await kind.write(write, args, { [alice]: 'ABSENT' }, { current: await kind.read(read, args) });
    expect(await daily()).toMatchObject({ reasonId: reasons.Sick, note: NOTE });

    const extra = await kind.write(write, args, { [alice]: 'PRESENT', [bob]: 'PRESENT' }, { current: await kind.read(read, args) });
    expect(await daily()).toMatchObject({ status: 'PRESENT', note: null });
    await kind.write(write, args, { [alice]: 'ABSENT' }, { result: { extra }, current: await kind.read(read, args) });
    expect(await daily()).toMatchObject({ status: 'ABSENT', reasonId: reasons.Sick, note: NOTE });
  });

  it('an undo still works when the reason has been deleted since', async () => {
    await saveDaily([sick()]);
    const extra = await kind.write(write, args, { [alice]: 'PRESENT' }, { current: await kind.read(read, args) });
    expect((await authenticatedRequest('delete', `/api/attendance/reasons/${reasons.Sick}`)).status).toBe(200);
    await kind.write(write, args, { [alice]: 'ABSENT' }, { result: { extra }, current: await kind.read(read, args) });
    expect(await daily()).toMatchObject({ status: 'ABSENT', reasonId: null, note: NOTE });
  });
});
