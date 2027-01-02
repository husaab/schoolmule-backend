// Integration: a published combined lesson (Gym for Grades 1 and 2 at once).
// The class views (the whole-school schedule, the share link) show it on
// every class; the teacher's own views show it once, naming every class; and
// the reads that count a teacher's lessons (staff check-in, work days) still
// count it once.

const request = require('supertest');
const { authenticatedRequest, getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const staffCheckInQ = require('../../../queries/staffCheckIn.queries');
const teacherAttendanceQ = require('../../../queries/teacherAttendance.queries');

const SCHOOL = 'ALHAADIACADEMY';
const BASE = '/api/schedule-planner';
const GYM_USER_ID = '7d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a';
const SLUG = 'maple-grove-test';

const asAdmin = (method, url) => authenticatedRequest(method, url);
const asGymTeacher = (method, url) =>
  authenticatedRequest(method, url, { role: 'TEACHER', userId: GYM_USER_ID, email: 'gym.teacher@example.test', username: 'Gym Teacher' });

const post = async (url, body) => {
  const res = await asAdmin('post', `${BASE}${url}`).send(body);
  if (res.status >= 300) throw new Error(`${url}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
};

const binary = (req) => req.buffer(true).parse((r, cb) => {
  const chunks = [];
  r.on('data', (c) => chunks.push(c));
  r.on('end', () => cb(null, Buffer.concat(chunks)));
});

// Math for Grade 1 on Monday at 8:00; Gym for Grades 1 and 2 together at 8:40, with a linked teacher.
async function publishCombinedWeek() {
  const pool = getTestPool();
  await pool.query(`UPDATE schools SET slug = $2 WHERE school_code = $1`, [SCHOOL, SLUG]);
  await pool.query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, 'gym.teacher@example.test', 'gymteacher', 'x', 'Gym', 'Teacher', $2, 'TEACHER', true, true)
     ON CONFLICT (user_id) DO NOTHING`,
    [GYM_USER_ID, SCHOOL]
  );
  const t1 = (await post('/teachers', { displayName: 'Test Teacher' })).plannerTeacherId;
  const t2 = (await post('/teachers', { displayName: 'Gym Teacher', userId: GYM_USER_ID, allowedDays: [1] })).plannerTeacherId;
  const g1 = (await post('/class-groups', { name: 'Grade 1', sortOrder: 1 })).classGroupId;
  const g2 = (await post('/class-groups', { name: 'Grade 2', sortOrder: 2 })).classGroupId;
  const math = (await post(`/class-groups/${g1}/courses`, { name: 'Math', sessionsPerWeek: 1, durationMinutes: 40, assignedTeacherId: t1 })).courseId;
  const gym = (await post(`/class-groups/${g1}/courses`, {
    name: 'Gym', sessionsPerWeek: 1, durationMinutes: 40, assignedTeacherId: t2, classGroupIds: [g1, g2],
  })).courseId;
  await asAdmin('put', `${BASE}/day-templates`).send({ days: [{ dayOfWeek: 1, fillableRanges: [{ startMin: 480, endMin: 600 }] }] });
  const saved = await post('/schedules', {
    name: 'Combined Week',
    sessions: [
      { courseId: math, sessionIndex: 0, classGroupId: g1, courseName: 'Math', day: 1, startMin: 480, endMin: 520, teacherId: t1, roomId: null, pinned: false },
      { courseId: gym, sessionIndex: 0, classGroupId: g1, classGroupIds: [g1, g2], courseName: 'Gym', day: 1, startMin: 520, endMin: 560, teacherId: t2, roomId: null, pinned: false },
    ],
  });
  const published = await asAdmin('post', `${BASE}/schedules/${saved.scheduleId}/publish`);
  expect(published.status).toBe(200);
  return { g1, g2, shareToken: saved.shareToken };
}

describe('Integration: publishing a combined lesson', () => {
  it('keeps one published row for the lesson, with every class it is for', async () => {
    const { g1, g2 } = await publishCombinedWeek();
    const { rows } = await getTestPool().query(
      `SELECT course_name, class_group_id, class_group_name, class_group_ids, class_group_names
       FROM planner_schedule_sessions ORDER BY course_name`
    );
    expect(rows).toEqual([
      { course_name: 'Gym', class_group_id: g1, class_group_name: 'Grade 1', class_group_ids: [g1, g2], class_group_names: ['Grade 1', 'Grade 2'] },
      { course_name: 'Math', class_group_id: g1, class_group_name: 'Grade 1', class_group_ids: null, class_group_names: null },
    ]);
  });

  it("shows it on both classes in the whole school's schedule", async () => {
    const { g1, g2 } = await publishCombinedWeek();
    const res = await asAdmin('get', `${BASE}/school-schedule`);
    expect(res.status).toBe(200);
    const gym = res.body.data.sessions.filter((s) => s.courseName === 'Gym');
    expect(gym.map((s) => [s.classGroupId, s.classGroupName])).toEqual([[g1, 'Grade 1'], [g2, 'Grade 2']]);
    // Two cards, so two ids; one lesson behind them.
    expect(new Set(gym.map((s) => s.sessionId)).size).toBe(2);
    expect(gym[0].lessonId).toBe(gym[1].lessonId);
    expect(gym[0]).toMatchObject({ teacherName: 'Gym Teacher', dayOfWeek: 1, startMin: 520, classGroupNames: ['Grade 1', 'Grade 2'] });
    expect(res.body.data.sessions.filter((s) => s.courseName === 'Math')).toHaveLength(1);
  });

  it('shows it on both classes on the share link', async () => {
    const { shareToken } = await publishCombinedWeek();
    const res = await request(getApp()).get(`/api/schedule/public/${SLUG}/${shareToken}`);
    expect(res.status).toBe(200);
    const byClass = res.body.data.sessions.map((s) => `${s.classGroupName}: ${s.courseName}`);
    expect(byClass).toEqual(['Grade 1: Math', 'Grade 1: Gym', 'Grade 2: Gym']);
  });

  it("shows the teacher the lesson once, naming every class, in My Schedule and its download", async () => {
    await publishCombinedWeek();
    const mine = await asGymTeacher('get', `${BASE}/my-schedule`);
    expect(mine.status).toBe(200);
    expect(mine.body.data.sessions).toHaveLength(1);
    expect(mine.body.data.sessions[0]).toMatchObject({
      courseName: 'Gym', classGroupName: 'Grade 1', classGroupNames: ['Grade 1', 'Grade 2'],
    });

    const JSZip = require('jszip');
    const file = await binary(asGymTeacher('get', `${BASE}/my-schedule/pdf?format=docx`));
    expect(file.status).toBe(200);
    const xml = await (await JSZip.loadAsync(file.body)).file('word/document.xml').async('string');
    expect(xml).toContain('Grade 1 and Grade 2');
  });

  it("counts the lesson once in the teacher's first classes and work days", async () => {
    await publishCombinedWeek();
    const pool = getTestPool();
    const { rows: own } = await pool.query('SELECT session_id FROM planner_schedule_sessions WHERE teacher_user_id = $1', [GYM_USER_ID]);
    expect(own).toHaveLength(1);

    const { rows: first } = await pool.query(staffCheckInQ.selectFirstClasses, [SCHOOL, '2000-01-01', '2100-12-31']);
    expect(first.filter((r) => r.user_id === GYM_USER_ID)).toEqual([{ user_id: GYM_USER_ID, day_of_week: 1, first_min: 520 }]);

    const { rows: work } = await pool.query(teacherAttendanceQ.selectWorkDayInputs, [SCHOOL, '2000-01-01', '2100-12-31', GYM_USER_ID]);
    expect(work).toHaveLength(1);
    expect(work[0].planner_days).toEqual([1]);
  });
});
