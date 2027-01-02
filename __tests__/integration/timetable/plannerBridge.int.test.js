// Integration: the Schedule Planner read and saved as a timetable setup
// (GET /api/schedule-planner/setup, POST /apply-setup), the checked fixes a
// failed generate offers, and a free generator workspace brought into a
// school's planner from Observe (POST /api/observe/timetable-workspaces/:id/import,
// GET /api/observe/schools/:code/school-years). Every name is made up.

const fs = require('fs');
const path = require('path');
const { authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { validateSetup } = require('../../../services/timetable/setupSchema');
const { applyPatch, rebasePatch } = require('../../../services/timetable/patch');
const { generateSchedules } = require('../../../services/scheduleSolver');
const { withoutIds } = require('../../helpers/setupIds');
const { k8Setup, mapleSetup, everythingSetup } = require('../../unit/services/timetable/setupFixtures');

const SCHOOL = 'ALHAADIACADEMY';
const BASE = '/api/schedule-planner';
const MIGRATION = path.join(__dirname, '../../../database/migrations/timetable_bridge_migration.sql');
const OWNER = { email: 'owner@example.test', userId: '3e9b1c2d-4a5f-4e6a-9b8c-7d6e5f4a3b2c', username: 'Platform Owner' };
const LINKED_USER = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

const asAdmin = (method, url) => authenticatedRequest(method, url);
const asOwner = (method, url) => authenticatedRequest(method, url, OWNER);
const asTeacher = (method, url) =>
  authenticatedRequest(method, url, { role: 'TEACHER', userId: '5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e', email: 'teacher@example.test' });

const readSetup = async () => {
  const res = await asAdmin('get', `${BASE}/setup`);
  expect(res.status).toBe(200);
  return res.body.data.setup;
};
const apply = (setup) => asAdmin('post', `${BASE}/apply-setup`).send({ setup });
const applied = async (setup) => {
  const res = await apply(setup);
  if (res.status !== 200) throw new Error(`apply-setup: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
};
const post = async (url, body) => {
  const res = await asAdmin('post', `${BASE}${url}`).send(body);
  if (res.status >= 300) throw new Error(`${url}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
};
const activeYear = async () =>
  (await getTestPool().query(`SELECT school_year_id FROM school_years WHERE school = $1 AND is_active`, [SCHOOL])).rows[0].school_year_id;

let savedOwners;
beforeAll(() => {
  savedOwners = process.env.PLATFORM_OWNER_EMAILS;
  process.env.PLATFORM_OWNER_EMAILS = OWNER.email;
});
afterAll(() => {
  if (savedOwners === undefined) delete process.env.PLATFORM_OWNER_EMAILS;
  else process.env.PLATFORM_OWNER_EMAILS = savedOwners;
});

describe('Integration: the planner as a setup, read and saved', () => {
  it('reads an empty planner as an empty school week', async () => {
    expect(await readSetup()).toEqual({
      version: 1, template: 'school', defaultMinutes: 40, days: [], groups: [], people: [], places: [], activities: [], rules: [],
    });
  });

  it('saves the K-8 example and reads it back the same, ids aside', async () => {
    const setup = k8Setup();
    expect(await applied(setup)).toEqual({ created: 118, updated: 0, removed: 0, keptByAccount: [] });
    const back = await readSetup();
    expect(validateSetup(back)).toEqual({ ok: true, errors: [] });
    expect(withoutIds(back)).toEqual(withoutIds(setup));
    // Its ids are the planner's own.
    const { rows } = await getTestPool().query('SELECT planner_teacher_id FROM planner_teachers ORDER BY created_at');
    expect(back.people.map((p) => p.id)).toEqual(rows.map((r) => r.planner_teacher_id));
    // And saving what it read changes nothing.
    expect(await applied(back)).toEqual({ created: 0, updated: 0, removed: 0, keptByAccount: [] });
    expect(await readSetup()).toEqual(back);
  });

  it('keeps every rule kind, combined and split lessons, avoid_after, spares and limits', async () => {
    const setup = everythingSetup();
    await applied(setup);
    expect(withoutIds(await readSetup())).toEqual(withoutIds(setup));
    // The rules API lists what was saved; avoid_after is there, the form still refuses one.
    const listed = (await asAdmin('get', `${BASE}/rules`)).body.data;
    expect(listed.map((r) => r.kind)).toContain('avoid_after');
    const refused = await asAdmin('post', `${BASE}/rules`).send({ kind: 'avoid_after', strength: 'prefer', target: {}, params: { breakId: 'lunch' } });
    expect(refused.status).toBe(400);
    // Nor can the form change one into anything: it is changed in words, on the describe page.
    const stored = listed.find((r) => r.kind === 'avoid_after');
    const patched = await asAdmin('patch', `${BASE}/rules/${stored.ruleId}`).send({ strength: 'must' });
    expect(patched.status).toBe(400);
    expect(patched.body.message).toEqual(expect.any(String));
    expect((await asAdmin('get', `${BASE}/rules`)).body.data.find((r) => r.ruleId === stored.ruleId)).toEqual(stored);
  });

  it("reads a teacher's days, hours and spares and a course's repeat days as rules, and saves them back", async () => {
    const t = await post('/teachers', { displayName: 'Test Teacher', allowedDays: [1], excludedWindows: [{ day: 2, startMin: 510, endMin: 540 }], maxSparesPerDay: 1 });
    const g = await post('/class-groups', { name: 'Grade 4', sortOrder: 1 });
    const c = await post(`/class-groups/${g.classGroupId}/courses`, { name: 'Math', sessionsPerWeek: 2, maxPerDay: 1, assignedTeacherId: t.plannerTeacherId, maxRepeatDays: 0 });
    await asAdmin('put', `${BASE}/day-templates`).send({
      days: [1, 2].map((dayOfWeek) => ({ dayOfWeek, fillableRanges: [{ startMin: 510, endMin: 900 }] })),
    });
    const setup = await readSetup();
    expect(validateSetup(setup).ok).toBe(true);
    expect(setup.rules.map((r) => r.id)).toEqual([
      `teacher-days:${t.plannerTeacherId}`, `teacher-times:${t.plannerTeacherId}`, `teacher-spares:${t.plannerTeacherId}`, `course-repeats:${c.courseId}`,
    ]);
    expect(await applied(setup)).toEqual({ created: 0, updated: 0, removed: 0, keptByAccount: [] });
    const teacher = (await asAdmin('get', `${BASE}/teachers`)).body.data[0];
    expect(teacher).toMatchObject({ allowedDays: [1], excludedWindows: [{ day: 2, startMin: 510, endMin: 540 }], maxSparesPerDay: 1 });
    expect((await asAdmin('get', `${BASE}/rules`)).body.data).toEqual([]);
  });

  it("keeps ids and a teacher's staff account when the same school is saved again", async () => {
    const pool = getTestPool();
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, 'amina.test@example.test', 'aminatest', 'x', 'Amina', 'Test', $2, 'TEACHER', true, true)`,
      [LINKED_USER, SCHOOL]
    );
    await applied(mapleSetup());
    const [first] = (await pool.query(`SELECT planner_teacher_id FROM planner_teachers WHERE display_name = 'Test Teacher'`)).rows;
    expect((await asAdmin('patch', `${BASE}/teachers/${first.planner_teacher_id}`).send({ userId: LINKED_USER })).status).toBe(200);

    // A renamed teacher, by id.
    const read = await readSetup();
    read.people.find((p) => p.id === first.planner_teacher_id).name = 'Ms. Test Teacher';
    expect(await applied(read)).toEqual({ created: 0, updated: 1, removed: 0, keptByAccount: [] });
    // A fresh setup that calls them by their account's name: still the same teacher.
    const fresh = mapleSetup();
    fresh.people[0] = { id: 't1', name: 'Sr. Amina' };
    expect(await applied(fresh)).toEqual({
      created: 0, updated: 1, removed: 0,
      keptByAccount: [{ id: first.planner_teacher_id, name: 'Sr. Amina', was: 'Ms. Test Teacher' }],
    });
    const { rows } = await pool.query(`SELECT planner_teacher_id, display_name, user_id FROM planner_teachers ORDER BY created_at`);
    expect(rows[0]).toEqual({ planner_teacher_id: first.planner_teacher_id, display_name: 'Sr. Amina', user_id: LINKED_USER });
    // The course still has its teacher.
    const { rows: courses } = await pool.query(`SELECT assigned_teacher_id FROM planner_courses WHERE name = 'Math'`);
    expect(courses).toEqual([{ assigned_teacher_id: first.planner_teacher_id }]);
  });

  it("never gives a new teacher someone else's staff account because one name is the same", async () => {
    const pool = getTestPool();
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, 'fatima.ahmed@example.test', 'fatimaahmed', 'x', 'Fatima', 'Ahmed', $2, 'TEACHER', true, true)`,
      [LINKED_USER, SCHOOL]
    );
    const setup = mapleSetup();
    setup.people[0].name = 'Sr. Fatima Ahmed';
    await applied(setup);
    const [old] = (await pool.query(`SELECT planner_teacher_id FROM planner_teachers WHERE display_name = 'Sr. Fatima Ahmed'`)).rows;
    expect((await asAdmin('patch', `${BASE}/teachers/${old.planner_teacher_id}`).send({ userId: LINKED_USER })).status).toBe(200);

    // Fatima Ahmed leaves and Fatima Khan joins.
    const next = mapleSetup();
    next.people[0] = { id: 'new-hire', name: 'Ms. Fatima Khan' };
    next.activities[0].peopleIds = ['new-hire'];
    expect(await applied(next)).toEqual({ created: 1, updated: 1, removed: 1, keptByAccount: [] });
    const { rows } = await pool.query(`SELECT planner_teacher_id, display_name, user_id, staff_id FROM planner_teachers ORDER BY display_name`);
    expect(rows.map((r) => [r.display_name, r.user_id, r.staff_id])).toEqual([['Ms. Fatima Khan', null, null], ['Other Teacher', null, null]]);
    expect(rows.map((r) => r.planner_teacher_id)).not.toContain(old.planner_teacher_id);
  });

  it("renames a kept class, teacher or room to the name of one that goes", async () => {
    const start = mapleSetup();
    start.places.push({ id: 'pool', name: 'Pool' });
    await applied(start);
    const read = await readSetup();
    const id = (list, name) => read[list].find((x) => x.name === name).id;
    const [g4, g5, t1, t2, gym, pool] = [
      id('groups', 'Grade 4'), id('groups', 'Grade 5'), id('people', 'Test Teacher'), id('people', 'Other Teacher'), id('places', 'Gym'), id('places', 'Pool'),
    ];
    // Grade 4 is now called Grade 5, Test Teacher is Other Teacher, the Gym is the Pool; the old ones go.
    read.groups = [{ id: g4, name: 'Grade 5' }];
    read.people = [{ id: t1, name: 'Other Teacher' }];
    read.places = [{ id: gym, name: 'Pool' }];
    const pe = read.activities.find((a) => a.name === 'PE');
    pe.groupIds = [g4];
    pe.peopleIds = [t1];
    const res = await apply(read);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ created: 0, updated: 4, removed: 3, keptByAccount: [] });
    const back = await readSetup();
    expect(back.groups).toEqual([{ id: g4, name: 'Grade 5' }]);
    expect(back.people).toEqual([{ id: t1, name: 'Other Teacher' }]);
    expect(back.places).toEqual([{ id: gym, name: 'Pool' }]);
    for (const gone of [g5, t2, pool]) expect(JSON.stringify(back)).not.toContain(gone);
  });

  it("keeps each day's name when the planner's own form saves the days, unless it sends one", async () => {
    await applied(everythingSetup());
    const before = await readSetup();
    const days = before.days.map((d) => ({ dayOfWeek: d.iso, fillableRanges: d.ranges }));
    expect((await asAdmin('put', `${BASE}/day-templates`).send({ days })).status).toBe(200);
    expect((await readSetup()).days.map((d) => d.label)).toEqual(before.days.map((d) => d.label));
    expect(before.days[0].label).toBe('Mon');

    const named = days.map((d, i) => (i === 0 ? { ...d, label: 'Day 1' } : d));
    const res = await asAdmin('put', `${BASE}/day-templates`).send({ days: named });
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ dayOfWeek: before.days[0].iso, label: 'Day 1' });
    expect((await readSetup()).days[0].label).toBe('Day 1');
  });

  it('takes out what the setup leaves out, period rules with their teacher', async () => {
    await applied(mapleSetup());
    const setup = await readSetup();
    const other = setup.people.find((p) => p.name === 'Other Teacher');
    const g5 = setup.groups.find((g) => g.name === 'Grade 5');
    await post('/period-rules', { teacherId: other.id, classGroupId: g5.id, kind: 'teach', startMin: 510, endMin: 550, minPerWeek: 1 });
    expect(await applied(setup)).toEqual({ created: 0, updated: 0, removed: 0, keptByAccount: [] });
    expect((await asAdmin('get', `${BASE}/period-rules`)).body.data).toHaveLength(1);

    setup.people = setup.people.filter((p) => p.id !== other.id);
    setup.activities = setup.activities.filter((a) => a.name !== 'PE');
    // Other Teacher, PE, and Other Teacher's period rule.
    expect(await applied(setup)).toEqual({ created: 0, updated: 0, removed: 3, keptByAccount: [] });
    expect((await asAdmin('get', `${BASE}/period-rules`)).body.data).toEqual([]);
  });

  it('never touches a published schedule', async () => {
    await applied(mapleSetup());
    const read = await readSetup();
    const math = read.activities.find((a) => a.name === 'Math');
    const saved = await post('/schedules', {
      name: 'Fall timetable',
      sessions: [{ courseId: math.id, sessionIndex: 0, classGroupId: math.groupIds[0], courseName: 'Math', day: 1, startMin: 510, endMin: 550, teacherId: math.peopleIds[0], roomId: null, pinned: false }],
    });
    expect((await asAdmin('post', `${BASE}/schedules/${saved.scheduleId}/publish`)).status).toBe(200);
    const pool = getTestPool();
    const snapshot = async () => ({
      schedule: (await pool.query('SELECT * FROM planner_schedules WHERE schedule_id = $1', [saved.scheduleId])).rows,
      sessions: (await pool.query('SELECT * FROM planner_schedule_sessions WHERE schedule_id = $1', [saved.scheduleId])).rows,
      blocks: (await pool.query('SELECT * FROM planner_schedule_fixed_blocks WHERE schedule_id = $1 ORDER BY snapshot_block_id', [saved.scheduleId])).rows,
    });
    const before = await snapshot();

    read.people[0].name = 'Ms. Test Teacher';
    read.groups.push({ id: 'g6', name: 'Grade 6' });
    read.days[0].breaks = read.days[0].breaks.slice(1);
    read.activities.find((a) => a.name === 'Math').perWeek = 3;
    await applied(read);
    expect(await snapshot()).toEqual(before);
  });

  it("keeps a published timetable's lessons, names and teacher's account when their teacher and class go", async () => {
    const pool = getTestPool();
    const gymUser = '6a5b4c3d-2e1f-4a0b-9c8d-7e6f5a4b3c2e';
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, 'other.teacher@example.test', 'otherteacher', 'x', 'Other', 'Teacher', $2, 'TEACHER', true, true)`,
      [gymUser, SCHOOL]
    );
    const plain = mapleSetup();
    plain.activities[1].groupIds = ['g5'];
    await applied(plain);
    const read = await readSetup();
    const other = read.people.find((p) => p.name === 'Other Teacher');
    const g5 = read.groups.find((g) => g.name === 'Grade 5');
    const pe = read.activities.find((a) => a.name === 'PE');
    expect((await asAdmin('patch', `${BASE}/teachers/${other.id}`).send({ userId: gymUser })).status).toBe(200);
    const saved = await post('/schedules', {
      name: 'Fall timetable',
      sessions: [{ courseId: pe.id, sessionIndex: 0, classGroupId: g5.id, courseName: 'PE', day: 1, startMin: 550, endMin: 590, teacherId: other.id, roomId: pe.placeId, pinned: false }],
    });
    expect((await asAdmin('post', `${BASE}/schedules/${saved.scheduleId}/publish`)).status).toBe(200);
    const columns = 'class_group_name, course_name, teacher_name, teacher_user_id, room_name, day_of_week, start_min, end_min';
    const published = async () => (await pool.query(`SELECT ${columns} FROM planner_schedule_sessions WHERE schedule_id = $1`, [saved.scheduleId])).rows;
    const before = await published();

    read.people = read.people.filter((p) => p.id !== other.id);
    read.groups = read.groups.filter((g) => g.id !== g5.id);
    read.activities = read.activities.filter((a) => a.id !== pe.id);
    expect(await applied(read)).toEqual({ created: 0, updated: 0, removed: 3, keptByAccount: [] });

    // What the published rows said stays; only their links to the planner's rows are emptied.
    expect(await published()).toEqual(before);
    const { rows: [links] } = await pool.query('SELECT planner_teacher_id, class_group_id FROM planner_schedule_sessions WHERE schedule_id = $1', [saved.scheduleId]);
    expect(links).toEqual({ planner_teacher_id: null, class_group_id: null });
    const mine = await authenticatedRequest('get', `${BASE}/my-schedule`, { role: 'TEACHER', userId: gymUser, email: 'other.teacher@example.test' });
    expect(mine.status).toBe(200);
    expect(mine.body.data.sessions).toEqual([expect.objectContaining({ courseName: 'PE', classGroupName: 'Grade 5', teacherName: 'Other Teacher', dayOfWeek: 1, startMin: 550, endMin: 590 })]);
  });

  it('saves all of it or none of it: a failure halfway leaves the planner as it was', async () => {
    const pool = getTestPool();
    await applied(mapleSetup());
    const before = await readSetup();
    const changed = JSON.parse(JSON.stringify(before));
    changed.people[0].name = 'Renamed Teacher';
    changed.groups.push({ id: 'g6', name: 'Grade 6' });
    changed.activities = changed.activities.filter((a) => a.name !== 'PE');
    changed.rules.push({ id: 'r-fail', kind: 'spread', strength: 'must', target: {}, params: { maxPerDay: 2 }, source: { quote: 'x' }, text: 'Fail here' });
    // The rules are written last: this one fails after the teachers, classes and courses are saved.
    await pool.query(`
      CREATE OR REPLACE FUNCTION test_fail_rule() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.text = 'Fail here' THEN RAISE EXCEPTION 'injected failure'; END IF;
        RETURN NEW;
      END $$`);
    await pool.query('CREATE TRIGGER test_fail_rule BEFORE INSERT ON planner_rules FOR EACH ROW EXECUTE FUNCTION test_fail_rule()');
    try {
      const res = await apply(changed);
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS test_fail_rule ON planner_rules');
      await pool.query('DROP FUNCTION IF EXISTS test_fail_rule()');
    }
    expect(await readSetup()).toEqual(before);
  });

  it('refuses a setup that is not right, or one the planner cannot hold, in plain words', async () => {
    const broken = mapleSetup();
    broken.activities[0].groupIds = ['nowhere'];
    const res = await apply(broken);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ status: 'failed', message: "Math names a class that isn't in your list." });
    expect(res.body.errors[0]).toEqual({ path: '/activities/0/groupIds/0', message: "Math names a class that isn't in your list." });

    const camp = await apply({ ...mapleSetup(), template: 'camp', days: mapleSetup().days.map(({ iso, ...d }) => d) });
    expect(camp.status).toBe(400);
    expect(camp.body.message).toBe('Only a school timetable can go into the Schedule Planner.');
    expect((await asAdmin('post', `${BASE}/apply-setup`).send({})).status).toBe(400);
    expect(await readSetup()).toMatchObject({ groups: [], people: [] });
  });

  it('is for people who can schedule', async () => {
    expect((await asTeacher('get', `${BASE}/setup`)).status).toBe(403);
    expect((await asTeacher('post', `${BASE}/apply-setup`).send({ setup: mapleSetup() })).status).toBe(403);
  });

  it('the migration can run again', async () => {
    const pool = getTestPool();
    const sql = fs.readFileSync(MIGRATION, 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    const { rows } = await pool.query(`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'planner_courses'::regclass AND contype = 'c' AND conname LIKE '%_range' ORDER BY conname`);
    expect(rows.map((r) => r.conname)).toEqual(['planner_courses_max_per_day_range', 'planner_courses_sessions_per_week_range']);
  });
});

describe('Integration: a failed generate offers fixes that were checked', () => {
  const originalUrl = process.env.SOLVER_URL;
  let fetchSpy = null;
  afterEach(() => {
    if (originalUrl === undefined) delete process.env.SOLVER_URL;
    else process.env.SOLVER_URL = originalUrl;
    if (fetchSpy) fetchSpy.mockRestore();
    fetchSpy = null;
  });

  // The solver service: the first generate finds nothing and names why; every
  // other build (each fix, a later generate) is the in-process scheduler's answer.
  function fakeSolver(core) {
    let first = true;
    const asked = { fixes: 0 };
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const input = JSON.parse(init.body);
      let body;
      if (first && input.config.candidateCount !== 1) {
        first = false;
        body = {
          ok: false, phase: 'search', partial: null,
          diagnostics: [{ code: 'INFEASIBLE', message: 'No schedule exists for these constraints.' }],
          meta: { requested: 20, returned: 0, elapsedMs: 5, timedOut: false, seed: 1, warnings: [] },
          explanation: { core, minimal: true },
        };
      } else {
        if (input.config.candidateCount === 1) asked.fixes += 1;
        body = generateSchedules(input);
      }
      return { ok: true, status: 200, json: async () => body };
    });
    return asked;
  }

  // Test Teacher teaches Grade 4 Math three times a week, at most once a day,
  // but works only Mondays and Tuesdays.
  async function shortWeek() {
    const t = (await post('/teachers', { displayName: 'Test Teacher', allowedDays: [1, 2] })).plannerTeacherId;
    const g = (await post('/class-groups', { name: 'Grade 4', sortOrder: 1 })).classGroupId;
    const math = (await post(`/class-groups/${g}/courses`, { name: 'Math', sessionsPerWeek: 3, durationMinutes: 40, maxPerDay: 1, assignedTeacherId: t })).courseId;
    await asAdmin('put', `${BASE}/day-templates`).send({
      days: [1, 2, 3, 4, 5].map((dayOfWeek) => ({ dayOfWeek, fillableRanges: [{ startMin: 510, endMin: 630 }] })),
    });
    return { t, g, math };
  }

  it('offers only fixes that build, worked out against the setup GET /setup reads', async () => {
    process.env.SOLVER_URL = 'http://solver.internal:8000';
    const { t, math } = await shortWeek();
    const asked = fakeSolver([{ type: 'teacher_days', teacherId: t }, { type: 'course_demand', courseId: math }]);
    const res = await asAdmin('post', `${BASE}/generate`).send({});
    expect(res.status).toBe(422);
    const { explanation } = res.body.data;
    expect(explanation.causes.length).toBeGreaterThan(0);
    expect(explanation.base).toEqual(await readSetup());
    const ids = explanation.fixes.map((f) => f.id);
    expect(ids).toHaveLength(3);
    expect(ids[0]).toMatch(new RegExp(`^widen:${t}:`));
    expect(ids).toContain(`share:${t}`);
    expect(ids).toContain(`lower:${math}`);
    // Making Test Teacher's days a preference was tried too, and doesn't build (it needs the new scheduler).
    expect(ids.some((id) => id.startsWith('soften:'))).toBe(false);
    expect(asked.fixes).toBeGreaterThan(ids.length);
    for (const fix of explanation.fixes) {
      expect(fix).toEqual({ id: expect.any(String), title: expect.any(String), detail: expect.any(String), patch: expect.any(Array) });
    }
  });

  it("'Use this fix' moves the fix onto the planner as it is now, and the week then builds", async () => {
    process.env.SOLVER_URL = 'http://solver.internal:8000';
    const { t, g, math } = await shortWeek();
    fakeSolver([{ type: 'teacher_days', teacherId: t }, { type: 'course_demand', courseId: math }]);
    const { explanation } = (await asAdmin('post', `${BASE}/generate`).send({})).body.data;
    const widen = explanation.fixes.find((f) => f.id.startsWith('widen:'));

    // Meanwhile the planner gained a rule, so Test Teacher's days are one rule further down.
    await post('/rules', { kind: 'spread', strength: 'prefer', target: { classGroupIds: [g] }, params: { maxPerDay: 2 } });
    const current = await readSetup();
    const moved = rebasePatch(widen.patch, explanation.base, current);
    expect(moved).not.toBeNull();
    const next = applyPatch(current, moved);
    expect(await applied(next)).toEqual({ created: 0, updated: 1, removed: 0, keptByAccount: [] });

    const teacher = (await asAdmin('get', `${BASE}/teachers`)).body.data[0];
    expect(teacher.allowedDays).toHaveLength(3);
    expect((await asAdmin('get', `${BASE}/rules`)).body.data).toHaveLength(1);
    // The spread rule needs the new scheduler; without it the week builds in process.
    await asAdmin('delete', `${BASE}/rules/${(await asAdmin('get', `${BASE}/rules`)).body.data[0].ruleId}`);
    const again = await asAdmin('post', `${BASE}/generate`).send({});
    expect(again.status).toBe(200);
    expect(again.body.data.candidates.length).toBeGreaterThan(0);
  });
});

describe('Integration: bringing a free timetable into a school', () => {
  const session = (courseId, classGroupId, teacherId, day, startMin, extra = {}) => ({
    courseId, courseName: courseId === 'math' ? 'Math' : 'PE', sessionIndex: 0, classGroupId, teacherId, roomId: null, day, startMin, endMin: startMin + 40, ...extra,
  });

  // A workspace with the Maple Grove setup and one build of two timetables.
  async function workspace({ moveRequested = true } = {}) {
    const pool = getTestPool();
    const { rows: [ws] } = await pool.query(
      `INSERT INTO timetable_workspaces (email, school_name, person_name, setup, move_requested_at)
       VALUES ('lead@example.test', 'Maple Grove Academy', 'Test Principal', $1::jsonb, ${moveRequested ? "now() - interval '1 day'" : 'NULL'})
       RETURNING id, move_requested_at`,
      [JSON.stringify(mapleSetup())]
    );
    const { rows: [run] } = await pool.query(
      `INSERT INTO timetable_runs (workspace_id, status, counted, setup_snapshot) VALUES ($1, 'ok', true, $2::jsonb) RETURNING id`,
      [ws.id, JSON.stringify(mapleSetup())]
    );
    const week = [
      session('math', 'g4', 't1', 1, 510),
      session('math', 'g4', 't1', 2, 510),
      session('pe', 'g4', 't2', 1, 550, { classGroupIds: ['g4', 'g5'], roomId: 'gym' }),
    ];
    for (const [i, title] of [[0, 'Option 1'], [1, 'Fewest gaps']]) {
      await pool.query(
        `INSERT INTO timetable_schedules (workspace_id, run_id, option_index, title, sessions) VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [ws.id, run.id, i, title, JSON.stringify(week)]
      );
    }
    return ws;
  }
  const importIt = (id, body) => asOwner('post', `/api/observe/timetable-workspaces/${id}/import`).send(body);

  it("saves the school's planner as it was, then brings in the setup and each timetable as a draft", async () => {
    const pool = getTestPool();
    const yearId = await activeYear();
    await post('/teachers', { displayName: 'Old Teacher' });
    const ws = await workspace();

    const res = await importIt(ws.id, { school: SCHOOL, schoolYearId: yearId });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, scheduleIds: [expect.any(String), expect.any(String)], droppedLessons: 0, keptByAccount: [] });

    const now = await readSetup();
    expect(withoutIds(now)).toEqual(withoutIds(mapleSetup()));
    const { rows: drafts } = await pool.query(
      'SELECT schedule_id, name, status, sessions, school_year_id FROM planner_schedules ORDER BY name'
    );
    expect(drafts.map((d) => [d.name, d.status])).toEqual([
      ['From free generator: Fewest gaps', 'draft'],
      ['From free generator: Option 1', 'draft'],
    ]);
    expect(drafts.map((d) => d.schedule_id).sort()).toEqual([...res.body.scheduleIds].sort());
    expect(drafts[0].school_year_id).toBe(yearId);
    const id = (list, name) => now[list].find((x) => x.name === name).id;
    const [g4, g5, t1, t2] = [id('groups', 'Grade 4'), id('groups', 'Grade 5'), id('people', 'Test Teacher'), id('people', 'Other Teacher')];
    const math = now.activities.find((a) => a.name === 'Math').id;
    const pe = now.activities.find((a) => a.name === 'PE').id;
    expect(drafts[0].sessions).toEqual([
      { ...session(math, g4, t1, 1, 510), courseName: 'Math', pinned: false },
      { ...session(math, g4, t1, 2, 510), courseName: 'Math', pinned: false },
      { ...session(pe, g4, t2, 1, 550), courseName: 'PE', classGroupIds: [g4, g5], roomId: id('places', 'Gym'), pinned: false },
    ]);

    // The backup is the planner from before: Old Teacher alone.
    const { rows: backups } = await pool.query('SELECT school, school_year_id, setup, reason, created_by FROM planner_setup_backups');
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatchObject({ school: SCHOOL, school_year_id: yearId, created_by: OWNER.userId });
    expect(backups[0].setup.people.map((p) => p.name)).toEqual(['Old Teacher']);
    expect(backups[0].reason).toContain(ws.id);

    // The workspace stays as it was, its move request with it; the school's log says what happened.
    const { rows: [after] } = await pool.query('SELECT move_requested_at FROM timetable_workspaces WHERE id = $1', [ws.id]);
    expect(after.move_requested_at).toEqual(ws.move_requested_at);
    const { rows: logged } = await pool.query(`SELECT action, entity_type, actor_user_id FROM audit_log WHERE school = $1`, [SCHOOL]);
    expect(logged).toEqual([{ action: 'timetable.workspace_import', entity_type: 'planner_setup_backup', actor_user_id: OWNER.userId }]);
  });

  it("brings in the timetables of the build made from that setup, under names that don't repeat", async () => {
    const pool = getTestPool();
    const yearId = await activeYear();
    const ws = await workspace();
    // A later build from a changed setup (Math three times a week), with one timetable.
    const changed = mapleSetup();
    changed.activities[0].perWeek = 3;
    const { rows: [later] } = await pool.query(
      `INSERT INTO timetable_runs (workspace_id, status, counted, setup_snapshot, created_at) VALUES ($1, 'ok', true, $2::jsonb, now() + interval '1 minute') RETURNING id`,
      [ws.id, JSON.stringify(changed)]
    );
    await pool.query(
      `INSERT INTO timetable_schedules (workspace_id, run_id, option_index, title, sessions, created_at) VALUES ($1, $2, 0, 'Option 1', $3::jsonb, now() + interval '1 minute')`,
      [ws.id, later.id, JSON.stringify([session('math', 'g4', 't1', 1, 510), session('math', 'g4', 't1', 2, 510), session('math', 'g4', 't1', 1, 590)])]
    );
    // The workspace's setup is the first build's: its two timetables come in, not the later one.
    const res = await importIt(ws.id, { school: SCHOOL, schoolYearId: yearId });
    expect(res.body).toMatchObject({ ok: true, droppedLessons: 0 });
    const names = async () => (await pool.query('SELECT name FROM planner_schedules ORDER BY created_at, name')).rows.map((r) => r.name).sort();
    expect(await names()).toEqual(['From free generator: Fewest gaps', 'From free generator: Option 1']);

    // Brought in again: the names don't repeat.
    expect((await importIt(ws.id, { school: SCHOOL, schoolYearId: yearId })).body).toMatchObject({ ok: true, droppedLessons: 0 });
    expect(await names()).toEqual([
      'From free generator: Fewest gaps', 'From free generator: Fewest gaps (2)', 'From free generator: Option 1', 'From free generator: Option 1 (2)',
    ]);
  });

  it('brings in the latest build when none was made from the setup, and counts the lessons left out', async () => {
    const pool = getTestPool();
    const yearId = await activeYear();
    const ws = await workspace();
    // The setup now has no PE: no build was made from it.
    const noPe = mapleSetup();
    noPe.activities = noPe.activities.filter((a) => a.id !== 'pe');
    noPe.places = [];
    await pool.query('UPDATE timetable_workspaces SET setup = $2::jsonb WHERE id = $1', [ws.id, JSON.stringify(noPe)]);
    const res = await importIt(ws.id, { school: SCHOOL, schoolYearId: yearId });
    // Both timetables of the latest build, each without its PE lesson.
    expect(res.body).toEqual({ ok: true, scheduleIds: [expect.any(String), expect.any(String)], droppedLessons: 2, keptByAccount: [] });
    const { rows } = await pool.query('SELECT sessions FROM planner_schedules');
    for (const r of rows) expect(r.sessions.map((x) => x.courseName)).toEqual(['Math', 'Math']);
  });

  it('is for the platform owner only', async () => {
    const ws = await workspace();
    const yearId = await activeYear();
    const res = await asAdmin('post', `/api/observe/timetable-workspaces/${ws.id}/import`).send({ school: SCHOOL, schoolYearId: yearId });
    expect(res.status).toBe(403);
    const { rows } = await getTestPool().query('SELECT count(*)::int AS n FROM planner_teachers');
    expect(rows[0].n).toBe(0);
  });

  it('says so in plain words when the school or year is wrong, and 404s an unknown workspace', async () => {
    const pool = getTestPool();
    const ws = await workspace();
    const yearId = await activeYear();
    await pool.query(`INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Maple Grove Academy') ON CONFLICT (school_code) DO NOTHING`);
    const { rows: [other] } = await pool.query(`SELECT school_year_id FROM school_years WHERE school = 'PLAYGROUND' AND is_active`);

    expect((await importIt(ws.id, { school: 'NOSUCHSCHOOL', schoolYearId: yearId })).body).toEqual({ ok: false, message: "There's no school with that code." });
    expect((await importIt(ws.id, { school: SCHOOL, schoolYearId: other.school_year_id })).body).toEqual({ ok: false, message: "That school year isn't one of that school's." });
    expect((await importIt(ws.id, { school: SCHOOL })).body).toEqual({ ok: false, message: 'Pick a school and a school year.' });
    const unknown = await importIt('8f7e6d5c-4b3a-4a1b-9c8d-7e6f5a4b3c2d', { school: SCHOOL, schoolYearId: yearId });
    expect(unknown.status).toBe(404);
    expect((await importIt('not-an-id', { school: SCHOOL, schoolYearId: yearId })).status).toBe(404);
    const { rows } = await pool.query('SELECT (SELECT count(*) FROM planner_schedules)::int AS drafts, (SELECT count(*) FROM planner_setup_backups)::int AS backups');
    expect(rows[0]).toEqual({ drafts: 0, backups: 0 });
  });

  it("lists a school's years for the import, newest first", async () => {
    const pool = getTestPool();
    await pool.query(
      `INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active)
       SELECT $1, school_id, v.label, v.start_date::date, v.end_date::date, FALSE
       FROM schools, (VALUES ('2024-2025', '2024-09-01', '2025-06-30'), ('2026-2027', '2026-09-01', '2027-06-30')) AS v(label, start_date, end_date)
       WHERE school_code = $1`,
      [SCHOOL]
    );
    const res = await asOwner('get', `/api/observe/schools/${SCHOOL}/school-years`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.map((y) => [y.label, y.isActive])).toEqual([['2026-2027', false], ['2025-2026', true], ['2024-2025', false]]);
    expect(res.body.data[0]).toEqual({ schoolYearId: expect.any(String), label: '2026-2027', isActive: false });
    expect((await asOwner('get', '/api/observe/schools/NOSUCHSCHOOL/school-years')).status).toBe(404);
    expect((await asAdmin('get', `/api/observe/schools/${SCHOOL}/school-years`)).status).toBe(403);
  });
});

describe("Integration: a teacher's own timetable names every class of a combined lesson", () => {
  const GYM_USER = '6a5b4c3d-2e1f-4a0b-9c8d-7e6f5a4b3c2d';
  const asGymTeacher = (method, url) =>
    authenticatedRequest(method, url, { role: 'TEACHER', userId: GYM_USER, email: 'gym.teacher@example.test', username: 'Gym Teacher' });

  it('is one row for the lesson, with its id and every class, on the page and in the calendar', async () => {
    const pool = getTestPool();
    const yearId = await activeYear();
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, 'gym.teacher@example.test', 'gymteacher', 'x', 'Gym', 'Teacher', $2, 'TEACHER', true, true)`,
      [GYM_USER, SCHOOL]
    );
    const { rows: [schedule] } = await pool.query(
      `INSERT INTO planner_schedules (school, name, status, published_at, school_year_id) VALUES ($1, 'Fall timetable', 'published', NOW(), $2) RETURNING schedule_id`,
      [SCHOOL, yearId]
    );
    const g1 = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    const g2 = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
    const insert = (course, start, ids, names) => pool.query(
      `INSERT INTO planner_schedule_sessions
         (schedule_id, school, class_group_name, course_name, teacher_user_id, teacher_name, day_of_week, start_min, end_min, school_year_id, class_group_ids, class_group_names)
       VALUES ($1, $2, 'Grade 1', $3, $4, 'Gym Teacher', 1, $5, $6, $7, $8::uuid[], $9::text[]) RETURNING session_id`,
      [schedule.schedule_id, SCHOOL, course, GYM_USER, start, start + 40, yearId, ids, names]
    );
    const { rows: [gym] } = await insert('Gym', 520, [g1, g2], ['Grade 1', 'Grade 2']);
    await insert('Health', 600, null, null);

    const res = await asGymTeacher('get', `${BASE}/my-schedule`);
    expect(res.status).toBe(200);
    expect(res.body.data.sessions).toHaveLength(2);
    expect(res.body.data.sessions[0]).toMatchObject({
      sessionId: gym.session_id, lessonId: gym.session_id, courseName: 'Gym',
      classGroupName: 'Grade 1', classGroupIds: [g1, g2], classGroupNames: ['Grade 1', 'Grade 2'],
    });
    expect(res.body.data.sessions[1]).toMatchObject({ courseName: 'Health', classGroupNames: ['Grade 1'] });

    const ics = await asGymTeacher('get', `${BASE}/my-schedule/ics`);
    expect(ics.status).toBe(200);
    expect(ics.text).toContain('SUMMARY:Gym · Grade 1 and Grade 2');
    expect(ics.text).toContain('SUMMARY:Health · Grade 1');
  });
});
