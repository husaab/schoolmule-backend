jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({}) } })),
}));

process.env.ASSISTANT_TURNS_PER_MINUTE = '10000';

const request = require('supertest');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { fakeProvider, text, toolCall } = require('../../helpers/fakeProvider');
const provider = require('../../../services/assistant/provider');
const dispatcher = require('../../../services/assistant/tools/dispatcher');
const settings = require('../../../services/assistant/settings');
const config = require('../../../services/assistant/config');
const { todayIn } = require('../../../services/assistant/prompt/assemble');
const { MULEY_CLIENT, acceptNoticeForAll } = require('../../helpers/muleyClient');

const TEACHER = { userId: '550e8400-e29b-41d4-a716-446655440091', role: 'TEACHER', email: 'schedule-a@test.com' };
const OTHER = '550e8400-e29b-41d4-a716-446655440092';

// The day of the week a weekday name falls on next, counting today, as the tool works it out.
const ISO_DOW = { monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7 };
const nextDate = (weekday) => {
  const today = todayIn(config.timezone()).date;
  const at = new Date(`${today}T12:00:00Z`);
  const dow = at.getUTCDay() === 0 ? 7 : at.getUTCDay();
  at.setUTCDate(at.getUTCDate() + ((ISO_DOW[weekday] - dow + 7) % 7));
  return at.toISOString().slice(0, 10);
};

// Muley reads the school's published timetable: the person's own day or
// week, another teacher's, or a grade's, and says when the school is closed.
describe('Muley: schedules', () => {
  let pool, scheduleId;

  beforeAll(() => {
    getApp();
    pool = getTestPool();
    dispatcher.__setTransportForTests(async ({ method, path, headers, body }) => {
      let req = request(getApp())[method.toLowerCase()](path).set(headers);
      if (body !== undefined) req = req.send(body);
      const res = await req;
      return { status: res.status, body: res.body };
    });
  });
  afterAll(() => {
    dispatcher.__setTransportForTests(null);
    provider.__setAdapterForTests(null);
  });

  beforeEach(async () => {
    process.env.OPENAI_API_KEY = 'sk-test';
    settings.invalidateAll();
    await settings.save('ALHAADIACADEMY', { enabled: true, roleTeacher: true, roleAdmin: true, allowWrites: false }, null);
    const user = (id, email, first, last) => pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, 'x', $4, $5, 'ALHAADIACADEMY', 'TEACHER', true, true)`, [id, email, email, first, last]);
    await user(TEACHER.userId, TEACHER.email, 'Tess', 'Teacher');
    await user(OTHER, 'schedule-b@test.com', 'Olga', 'Other');
    const { rows: [year] } = await pool.query(`SELECT school_year_id FROM school_years WHERE school = 'ALHAADIACADEMY' AND is_active`);
    scheduleId = (await pool.query(
      `INSERT INTO planner_schedules (school, name, status, published_at, school_year_id) VALUES ('ALHAADIACADEMY', 'Fall timetable', 'published', NOW(), $1) RETURNING schedule_id`,
      [year.school_year_id])).rows[0].schedule_id;
    const session = (teacherId, teacherName, group, course, room, day, start, end) => pool.query(
      `INSERT INTO planner_schedule_sessions (schedule_id, school, class_group_name, course_name, teacher_user_id, teacher_name, room_name, day_of_week, start_min, end_min, school_year_id)
       VALUES ($1, 'ALHAADIACADEMY', $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [scheduleId, group, course, teacherId, teacherName, room, day, start, end, year.school_year_id]);
    // Monday: Tess has Science at 10:00 and Math at 8:30 (stored out of order); Olga has Grade 3 English between.
    await session(TEACHER.userId, 'Ms. Tess Teacher', 'Grade 4', 'Science', null, 1, 600, 640);
    await session(TEACHER.userId, 'Ms. Tess Teacher', 'Grade 3', 'Math', 'Room 101', 1, 510, 550);
    await session(OTHER, 'Ms. Olga Other', 'Grade 3', 'English', 'Room 102', 1, 550, 590);
    await session(TEACHER.userId, 'Ms. Tess Teacher', 'Grade 3', 'Math', 'Room 101', 2, 540, 580);
    await session(OTHER, 'Ms. Olga Other', 'Grade 3', 'Art', null, 3, 510, 550);
    await pool.query(
      `INSERT INTO planner_schedule_fixed_blocks (schedule_id, school, class_group_ids, label, day_of_week, start_min, end_min, school_year_id)
       VALUES ($1, 'ALHAADIACADEMY', '[]'::jsonb, 'Lunch', 1, 720, 760, $2)`, [scheduleId, year.school_year_id]);
  });

  const script = (steps) => {
    const fake = fakeProvider(steps);
    provider.__setAdapterForTests(fake);
    return fake;
  };
  const turn = async (message) => {
    await acceptNoticeForAll(pool);
    const res = await authenticatedRequest('post', '/api/assistant/turns', TEACHER).set(MULEY_CLIENT).send({ message });
    const events = res.text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { events, of: (t) => events.filter((e) => e.t === t) };
  };
  const answerOf = (fake, id) => JSON.parse(fake.calls.at(-1).messages.find((m) => m.toolCallId === id).content);

  it('reads the person\'s own day from the published timetable, in time order', async () => {
    const fake = script([[toolCall('get_schedule', { day: 'monday', teacher: null, group: null }, 'mon')], [text('Math, then Science.')]]);
    const { of } = await turn('what is my monday schedule');
    const answer = answerOf(fake, 'mon');
    expect(answer).toMatchObject({ whose: 'Your schedule', date: nextDate('monday'), timetable: 'Fall timetable' });
    expect(answer.classes).toEqual([
      { time: '8:30 AM – 9:10 AM', subject: 'Math', group: 'Grade 3', room: 'Room 101' },
      { time: '10:00 AM – 10:40 AM', subject: 'Science', group: 'Grade 4' },
    ]);
    const card = of('card').find((c) => c.id === 'mon').card;
    expect(card).toMatchObject({ type: 'table', title: expect.stringMatching(/^Your schedule · Mon, /) });
    expect(card.rows[0]).toEqual({ time: '8:30 AM – 9:10 AM', class: 'Math · Grade 3', room: 'Room 101' });
    expect(fake.seen()).not.toContain(TEACHER.userId);
  });

  it('reads the whole coming week, day by day', async () => {
    const fake = script([[toolCall('get_schedule', { day: 'week', teacher: null, group: null }, 'wk')], [text('Three classes.')]]);
    await turn('what is my schedule this week');
    const answer = answerOf(fake, 'wk');
    const teaching = answer.days.filter((d) => d.classes.length > 0);
    expect(teaching.map((d) => [d.date, d.classes.map((c) => c.subject)])).toEqual([
      [expect.any(String), ['Math', 'Science']],
      [expect.any(String), ['Math']],
    ]);
    expect(answer.days.map((d) => d.date)).toHaveLength(5);
  });

  it('reads a grade\'s day with each teacher and the breaks', async () => {
    const fake = script([[toolCall('get_schedule', { day: 'monday', teacher: null, group: 'grade 3' }, 'g3')], [text('Math then English.')]]);
    const { of } = await turn('what does grade 3 have on monday?');
    const answer = answerOf(fake, 'g3');
    expect(answer.whose).toBe('Grade 3');
    expect(answer.classes.map((c) => [c.subject, c.teacher])).toEqual([['Math', 'Ms. Tess Teacher'], ['English', 'Ms. Olga Other']]);
    expect(answer.breaks).toEqual([{ time: '12:00 PM – 12:40 PM', label: 'Lunch' }]);
    expect(of('card').find((c) => c.id === 'g3').card.columns.map((c) => c.key)).toEqual(['time', 'class', 'teacher', 'room']);
  });

  it('reads another teacher\'s day by name, without the salutation', async () => {
    const fake = script([
      [toolCall('get_schedule', { day: 'wednesday', teacher: 'Ms. Olga', group: null }, 'olga')],
      [toolCall('get_schedule', { day: 'monday', teacher: 'Nobody Known', group: null }, 'none')],
      [text('Art.')],
    ]);
    await turn('when does ms olga teach on wednesday');
    expect(answerOf(fake, 'olga')).toMatchObject({ whose: 'Ms. Olga Other', classes: [{ subject: 'Art', group: 'Grade 3', time: '8:30 AM – 9:10 AM' }] });
    expect(answerOf(fake, 'none')).toMatchObject({ classes: [], note: expect.stringContaining('No teacher') });
    expect(answerOf(fake, 'none').teachers).toEqual(['Ms. Olga Other', 'Ms. Tess Teacher']);
  });

  it('says a lesson for two classes once, naming both, and under each class for a grade', async () => {
    const { rows: [year] } = await pool.query(`SELECT school_year_id FROM school_years WHERE school = 'ALHAADIACADEMY' AND is_active`);
    const g3 = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
    const g4 = '4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a';
    // Thursday: Tess has Gym with Grades 3 and 4 together.
    await pool.query(
      `INSERT INTO planner_schedule_sessions
         (schedule_id, school, class_group_name, course_name, teacher_user_id, teacher_name, room_name, day_of_week, start_min, end_min, school_year_id, class_group_ids, class_group_names)
       VALUES ($1, 'ALHAADIACADEMY', 'Grade 3', 'Gym', $2, 'Ms. Tess Teacher', 'Gym', 4, 510, 550, $3, $4::uuid[], $5::text[])`,
      [scheduleId, TEACHER.userId, year.school_year_id, [g3, g4], ['Grade 3', 'Grade 4']]
    );
    const fake = script([
      [toolCall('get_schedule', { day: 'thursday', teacher: null, group: null }, 'own')],
      [toolCall('get_schedule', { day: 'thursday', teacher: 'Tess', group: null }, 'tess')],
      [toolCall('get_schedule', { day: 'thursday', teacher: null, group: 'grade 4' }, 'g4')],
      [toolCall('get_schedule', { day: 'thursday', teacher: 'Tess', group: 'grade 4' }, 'tess-g4')],
      [text('Gym with both grades.')],
    ]);
    await turn('what do I have on thursday');
    const gym = { time: '8:30 AM – 9:10 AM', subject: 'Gym', room: 'Gym' };
    expect(answerOf(fake, 'own').classes).toEqual([{ ...gym, group: 'Grade 3 and Grade 4' }]);
    expect(answerOf(fake, 'tess').classes).toEqual([{ ...gym, group: 'Grade 3 and Grade 4' }]);
    expect(answerOf(fake, 'g4').classes).toEqual([{ ...gym, group: 'Grade 4', teacher: 'Ms. Tess Teacher' }]);
    expect(answerOf(fake, 'tess-g4').classes).toEqual([{ ...gym, group: 'Grade 4' }]);
  });

  it('says the school is closed instead of reading out the timetable', async () => {
    const tuesday = nextDate('tuesday');
    await pool.query(
      `INSERT INTO school_calendar_events (school, title, category, start_date, end_date, is_school_closed, school_year_id)
       SELECT 'ALHAADIACADEMY', 'PA Day', 'pa-day', $1, $1, true, school_year_id FROM school_years WHERE school = 'ALHAADIACADEMY' AND is_active`, [tuesday]);
    const fake = script([[toolCall('get_schedule', { day: 'tuesday', teacher: null, group: null }, 'tue')], [text('No school.')]]);
    await turn('what do I have on tuesday');
    expect(answerOf(fake, 'tue')).toMatchObject({ date: tuesday, closed: 'PA Day', classes: [] });
  });

  it('says so when the school has no published timetable', async () => {
    await pool.query(`UPDATE planner_schedules SET status = 'draft' WHERE schedule_id = $1`, [scheduleId]);
    const fake = script([[toolCall('get_schedule', { day: 'monday', teacher: null, group: null }, 'none')], [text('None yet.')]]);
    await turn('what is my monday schedule');
    expect(answerOf(fake, 'none')).toMatchObject({ classes: [], note: expect.stringContaining('has not published a timetable') });
  });
});
