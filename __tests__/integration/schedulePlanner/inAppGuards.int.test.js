// Integration: the in-app scheduler routes that read a big body or start a
// Puppeteer render, against the real test database. Saving a big school's
// setup (POST /apply-setup) takes a body over the 100 KB default, and is
// limited per person; a person's own timetable as a PDF
// (GET /my-schedule/pdf) is limited per person. Every name is made up.

const { authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { validateSetup } = require('../../../services/timetable/setupSchema');

const BASE = '/api/schedule-planner';
const asAdmin = (method, url, payload) => authenticatedRequest(method, url, payload);
const count = async (like) =>
  (await getTestPool().query('SELECT COALESCE(SUM(count), 0)::int AS n FROM timetable_limit_counters WHERE key LIKE $1', [like])).rows[0].n;

const SUBJECTS = [
  'Mathematics', 'English Language Arts', 'Science and Technology', 'Social Studies', 'French as a Second Language',
  'Health and Physical Education', 'Visual Arts', 'Music', 'Drama and Dance', 'Library and Research Skills',
];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];

// A large made-up school: 60 classes, 120 teachers, 600 lessons.
function bigSchoolSetup() {
  const days = WEEKDAYS.map((label, i) => ({
    id: `d${i + 1}`, label, iso: i + 1, ranges: [{ startMin: 480, endMin: 930 }],
    breaks: [{ id: `lunch-${i + 1}`, label: 'Lunch', startMin: 720, endMin: 760 }],
  }));
  const groups = Array.from({ length: 60 }, (_, i) => ({ id: `class-${String(i + 1).padStart(3, '0')}`, name: `Grade ${1 + (i % 8)} Section ${i + 1}` }));
  const people = Array.from({ length: 120 }, (_, i) => ({ id: `teacher-${String(i + 1).padStart(3, '0')}`, name: `Test Teacher ${i + 1}`, role: 'Classroom teacher' }));
  const activities = groups.flatMap((g, gi) => SUBJECTS.map((subject, si) => ({
    id: `${g.id}-${subject.toLowerCase().replace(/[^a-z]+/g, '-')}`,
    name: `${subject} for ${g.name}`,
    groupIds: [g.id],
    peopleIds: [people[(gi * 2 + si) % people.length].id],
    perWeek: 3,
    minutes: 40,
  })));
  return { version: 1, template: 'school', defaultMinutes: 40, days, groups, people, places: [], activities, rules: [] };
}

describe('POST /apply-setup', () => {
  it("saves a big school's setup, a body over the 100 KB default", async () => {
    const setup = bigSchoolSetup();
    expect(validateSetup(setup).ok).toBe(true);
    const body = JSON.stringify({ setup });
    expect(Buffer.byteLength(body)).toBeGreaterThan(100 * 1024);
    const res = await asAdmin('post', `${BASE}/apply-setup`).set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    const { rows } = await getTestPool().query("SELECT count(*)::int AS n FROM planner_courses WHERE school = 'ALHAADIACADEMY'");
    expect(rows[0].n).toBe(600);
  });

  it('still refuses a body over 1 MB, in plain words', async () => {
    const body = JSON.stringify({ setup: { pad: 'x'.repeat(1024 * 1024) } });
    const res = await asAdmin('post', `${BASE}/apply-setup`).set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ status: 'failed', message: 'This is too much to send at once.' });
  });

  it('is limited per person: the 61st save in an hour is refused before its body is read', async () => {
    for (let i = 0; i < 60; i += 1) {
      const res = await asAdmin('post', `${BASE}/apply-setup`).send({});
      expect(res.status).toBe(400);
    }
    const res = await asAdmin('post', `${BASE}/apply-setup`).send({});
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('RATE_LIMITED');
    expect(await count('appApplySetup:user:%')).toBe(60);
    // Another person at the same school still can.
    const other = await asAdmin('post', `${BASE}/apply-setup`, { userId: '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d', email: 'other.admin@example.test' }).send({});
    expect(other.status).toBe(400);
  });
});

describe('a course that picks its teacher from a pool', () => {
  it('can choose from up to 20 teachers, and says so in plain words past that', async () => {
    const teachers = [];
    for (let i = 0; i < 21; i += 1) {
      const res = await asAdmin('post', `${BASE}/teachers`).send({ displayName: `Pool Teacher ${i + 1}` });
      teachers.push(res.body.data.plannerTeacherId);
    }
    const group = (await asAdmin('post', `${BASE}/class-groups`).send({ name: 'Grade 6' })).body.data.classGroupId;
    const course = (candidateTeacherIds) =>
      asAdmin('post', `${BASE}/class-groups/${group}/courses`).send({ name: 'Math', sessionsPerWeek: 2, candidateTeacherIds });

    const tooMany = await course(teachers);
    expect(tooMany.status).toBe(400);
    expect(tooMany.body).toEqual({ status: 'failed', message: 'A course can have up to 20 teachers to choose from.' });
    const made = await course(teachers.slice(0, 20));
    expect(made.status).toBe(201);
    const grown = await asAdmin('patch', `${BASE}/courses/${made.body.data.courseId}`).send({ candidateTeacherIds: teachers });
    expect(grown.status).toBe(400);
    expect(grown.body.message).toBe('A course can have up to 20 teachers to choose from.');
  });
});

describe('GET /my-schedule/pdf', () => {
  it('is limited per person: the 31st download in an hour is refused', async () => {
    for (let i = 0; i < 30; i += 1) {
      const res = await asAdmin('get', `${BASE}/my-schedule/pdf`);
      expect(res.status).not.toBe(429);
    }
    const res = await asAdmin('get', `${BASE}/my-schedule/pdf`);
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('RATE_LIMITED');
    expect(res.headers['retry-after']).toBe(String(res.body.retryAfterSeconds));
    const other = await asAdmin('get', `${BASE}/my-schedule/pdf`, { userId: '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d', email: 'other.admin@example.test' });
    expect(other.status).not.toBe(429);
  });
});
