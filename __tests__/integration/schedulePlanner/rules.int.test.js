// Integration: the Schedule Planner's Must and Prefer rules
// (GET/POST/PATCH/DELETE /api/schedule-planner/rules), combined and split
// courses (classGroupIds, parallelGroup), what deleting a teacher, room,
// class or course does to the rules and courses that name it, and the
// migration that adds all of it.

const fs = require('fs');
const path = require('path');
const { authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');

const BASE = '/api/schedule-planner';
const MIGRATION = path.join(__dirname, '../../../database/migrations/schedule_planner_v9_rules_migration.sql');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const asAdmin = (method, url) => authenticatedRequest(method, url);
const OTHER_ADMIN = {
  school: 'PLAYGROUND',
  userId: '6f1e2d3c-4b5a-4968-8776-655443322110',
  email: 'admin@maple.example.test',
  username: 'Maple Admin',
};
const asOther = (method, url) => authenticatedRequest(method, url, OTHER_ADMIN);

// A made-up school through the API: two teachers, two classes, a gym, Math
// for Grade 4 and PE for Grades 4 and 5 together, Monday and Tuesday open.
async function plannerSchool() {
  const t1 = (await asAdmin('post', `${BASE}/teachers`).send({ displayName: 'Test Teacher' })).body.data.plannerTeacherId;
  const t2 = (await asAdmin('post', `${BASE}/teachers`).send({ displayName: 'Other Teacher' })).body.data.plannerTeacherId;
  const g4 = (await asAdmin('post', `${BASE}/class-groups`).send({ name: 'Grade 4', sortOrder: 1 })).body.data.classGroupId;
  const g5 = (await asAdmin('post', `${BASE}/class-groups`).send({ name: 'Grade 5', sortOrder: 2 })).body.data.classGroupId;
  const gym = (await asAdmin('post', `${BASE}/rooms`).send({ name: 'Gym' })).body.data.roomId;
  const math = (await asAdmin('post', `${BASE}/class-groups/${g4}/courses`).send({
    name: 'Math', sessionsPerWeek: 2, maxPerDay: 1, assignedTeacherId: t1,
  })).body.data.courseId;
  const pe = (await asAdmin('post', `${BASE}/class-groups/${g4}/courses`).send({
    name: 'PE', sessionsPerWeek: 1, assignedTeacherId: t2, requiredRoomId: gym, classGroupIds: [g4, g5],
  })).body.data.courseId;
  await asAdmin('put', `${BASE}/day-templates`).send({
    days: [
      { dayOfWeek: 1, fillableRanges: [{ startMin: 510, endMin: 900 }] },
      { dayOfWeek: 2, fillableRanges: [{ startMin: 510, endMin: 900 }] },
    ],
  });
  return { t1, t2, g4, g5, gym, math, pe };
}

async function otherSchool() {
  await getTestPool().query(
    `INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Maple Grove Academy') ON CONFLICT (school_code) DO NOTHING`
  );
  const teacher = (await asOther('post', `${BASE}/teachers`).send({ displayName: 'Maple Teacher' })).body.data.plannerTeacherId;
  const group = (await asOther('post', `${BASE}/class-groups`).send({ name: 'Maple Grade 1' })).body.data.classGroupId;
  return { teacher, group };
}

const create = (body) => asAdmin('post', `${BASE}/rules`).send(body);
const listRules = async () => (await asAdmin('get', `${BASE}/rules`)).body.data;
const ruleById = async (id) => (await listRules()).find((r) => r.ruleId === id);
const notAvailableWednesday = (teacherIds) => ({
  kind: 'availability',
  strength: 'must',
  target: { teacherIds },
  params: { mode: 'never', windows: [{ day: 3, startMin: 510, endMin: 900 }] },
});

describe('Integration: planner rules, create, list, edit and delete', () => {
  it('creates rules and lists them back, each kind read exactly as the web sends it', async () => {
    const s = await plannerSchool();
    const made = await create({ ...notAvailableWednesday([s.t1]), text: 'Test Teacher: not available on Wednesday' });
    expect(made.status).toBe(201);
    expect(made.body.status).toBe('success');
    expect(made.body.data).toEqual({
      ruleId: expect.stringMatching(UUID),
      kind: 'availability',
      strength: 'must',
      weight: null,
      target: { teacherIds: [s.t1] },
      params: { mode: 'never', windows: [{ day: 3, startMin: 510, endMin: 900 }] },
      source: null,
      text: 'Test Teacher: not available on Wednesday',
    });

    const bodies = [
      { kind: 'window', strength: 'prefer', weight: 25, target: { courseIds: [s.math] }, params: { mode: 'only', windows: [{ startMin: 510, endMin: 685 }] } },
      { kind: 'spread', strength: 'must', target: { courseIds: [s.math] }, params: { maxPerDay: 1, maxDaysWithRepeats: 0, notConsecutiveDays: true } },
      { kind: 'consecutive', strength: 'prefer', target: { teacherIds: [s.t2], roomIds: [s.gym] }, params: { maxInRow: 3, breakMinutes: 15 } },
      { kind: 'load', strength: 'must', target: { teacherIds: [s.t1], classGroupIds: [s.g4] }, params: { maxPerDay: 5, maxPerWeek: 20, maxDaysPerWeek: 4 } },
      { kind: 'same_time', strength: 'prefer', target: { courseIds: [s.math] }, params: {} },
      { kind: 'order', strength: 'must', target: { courseIds: [s.pe] }, params: { beforeActivityIds: [s.math] } },
      { kind: 'window', strength: 'must', target: {}, params: { mode: 'never', windows: [{ day: 1, startMin: 510, endMin: 550 }] } },
    ];
    for (const body of bodies) {
      const res = await create(body);
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ kind: body.kind, strength: body.strength, target: body.target, params: body.params });
    }

    const listed = await listRules();
    expect(listed).toHaveLength(8);
    expect(listed[0].ruleId).toBe(made.body.data.ruleId);
    expect(listed.map((r) => r.kind)).toEqual(['availability', 'window', 'spread', 'consecutive', 'load', 'same_time', 'order', 'window']);
    expect(listed[1].weight).toBe(25);
    const heaviest = await create({ ...notAvailableWednesday([s.t2]), strength: 'prefer', weight: 100 });
    expect(heaviest.status).toBe(201);
    expect(heaviest.body.data.weight).toBe(100);
    // A Must never carries a weight, and a rule made in the app has no source.
    expect(listed[2]).toMatchObject({ weight: null, source: null, text: null });
  });

  it('edits a rule with PATCH and the whole rule, the way the web sends it', async () => {
    const s = await plannerSchool();
    const { ruleId } = (await create(notAvailableWednesday([s.t1]))).body.data;

    const res = await asAdmin('patch', `${BASE}/rules/${ruleId}`).send({
      kind: 'availability',
      strength: 'prefer',
      weight: 10,
      target: { teacherIds: [s.t1, s.t2] },
      params: { mode: 'never', windows: [{ day: 2, startMin: 510, endMin: 600 }] },
      text: 'Test Teacher and Other Teacher: not available on Tuesday from 8:30 to 10:00',
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      ruleId,
      kind: 'availability',
      strength: 'prefer',
      weight: 10,
      target: { teacherIds: [s.t1, s.t2] },
      params: { mode: 'never', windows: [{ day: 2, startMin: 510, endMin: 600 }] },
      source: null,
      text: 'Test Teacher and Other Teacher: not available on Tuesday from 8:30 to 10:00',
    });
    expect(await ruleById(ruleId)).toEqual(res.body.data);

    // Back to Must: the weight goes.
    const back = await asAdmin('patch', `${BASE}/rules/${ruleId}`).send({ ...res.body.data, strength: 'must' });
    expect(back.status).toBe(200);
    expect(back.body.data).toMatchObject({ strength: 'must', weight: null });
  });

  it('deletes a rule, and a second delete is a 404', async () => {
    const s = await plannerSchool();
    const { ruleId } = (await create(notAvailableWednesday([s.t1]))).body.data;
    const gone = await asAdmin('delete', `${BASE}/rules/${ruleId}`);
    expect(gone.status).toBe(200);
    expect(gone.body.status).toBe('success');
    expect(await listRules()).toEqual([]);
    expect((await asAdmin('delete', `${BASE}/rules/${ruleId}`)).status).toBe(404);
    expect((await asAdmin('patch', `${BASE}/rules/${ruleId}`).send(notAvailableWednesday([s.t1]))).status).toBe(404);
    expect((await asAdmin('delete', `${BASE}/rules/not-a-rule`)).status).toBe(404);
  });

  it("keeps rules to their school: another school's admin gets 404 and never sees them", async () => {
    const s = await plannerSchool();
    const { ruleId } = (await create(notAvailableWednesday([s.t1]))).body.data;
    await otherSchool();

    expect((await asOther('get', `${BASE}/rules`)).body.data).toEqual([]);
    const patched = await asOther('patch', `${BASE}/rules/${ruleId}`).send(notAvailableWednesday([s.t1]));
    expect(patched.status).toBe(404);
    expect((await asOther('delete', `${BASE}/rules/${ruleId}`)).status).toBe(404);
    expect(await ruleById(ruleId)).toMatchObject({ params: notAvailableWednesday([s.t1]).params });
  });

  it('keeps rules to their school year', async () => {
    const s = await plannerSchool();
    const { ruleId } = (await create(notAvailableWednesday([s.t1]))).body.data;
    const pool = getTestPool();
    const { rows } = await pool.query(
      `INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active)
       SELECT 'ALHAADIACADEMY', school_id, '2024-2025', '2024-09-01', '2025-06-30', FALSE
       FROM schools WHERE school_code = 'ALHAADIACADEMY' RETURNING school_year_id`
    );
    const lastYear = rows[0].school_year_id;
    const inLastYear = (method, url) => asAdmin(method, url).set('X-School-Year', lastYear);

    expect((await inLastYear('get', `${BASE}/rules`)).body.data).toEqual([]);
    expect((await inLastYear('patch', `${BASE}/rules/${ruleId}`).send(notAvailableWednesday([s.t1]))).status).toBe(404);
    expect((await inLastYear('delete', `${BASE}/rules/${ruleId}`)).status).toBe(404);
    // This year's teacher isn't last year's.
    const wrongYear = await inLastYear('post', `${BASE}/rules`).send(notAvailableWednesday([s.t1]));
    expect(wrongYear.status).toBe(400);
    expect((await listRules())).toHaveLength(1);
  });
});

describe('Integration: planner rules that are refused, with a plain 400', () => {
  const refused = async (body, message) => {
    const res = await create(body);
    expect(res.status).toBe(400);
    expect(res.body.status).toBe('failed');
    if (message) expect(res.body.message).toBe(message);
    else expect(res.body.message).toEqual(expect.any(String));
    return res.body.message;
  };

  it('refuses what validateSetup refuses for one rule', async () => {
    const s = await plannerSchool();
    await refused({ ...notAvailableWednesday([s.t1]), kind: 'sometimes' }, 'A rule is of a kind we don\'t know.');
    await refused({ ...notAvailableWednesday([s.t1]), strength: 'maybe' }, 'A rule must be Must or Prefer.');
    await refused({ ...notAvailableWednesday([s.t1]), strength: 'prefer', weight: 0 }, 'A rule needs a weight of 1 or more.');
    // The database keeps a weight in a small number: past the most a weight can be is a plain 400, not a 500.
    await refused({ ...notAvailableWednesday([s.t1]), strength: 'prefer', weight: 40000 }, 'A rule can have a weight of at most 100.');
    await refused({ ...notAvailableWednesday([s.t1]), strength: 'prefer', weight: 101 }, 'A rule can have a weight of at most 100.');
    await refused({ ...notAvailableWednesday([s.t1]), params: { mode: 'never', windows: [] } }, 'A rule needs at least one time.');
    await refused(
      { ...notAvailableWednesday([s.t1]), params: { mode: 'never', windows: [{ day: 3, startMin: 600, endMin: 510 }] } },
      'A rule has a time that must end after it starts, within the day.'
    );
    await refused({ kind: 'availability', strength: 'must', target: { courseIds: [s.math] }, params: { mode: 'never', windows: [{ startMin: 510, endMin: 600 }] } },
      'A rule is about teachers, classes or rooms, so it can\'t name subjects.');
    await refused({ kind: 'order', strength: 'must', target: { courseIds: [s.pe] }, params: { beforeActivityIds: [] } },
      'A rule needs the subject that comes first.');
    await refused({ kind: 'order', strength: 'must', target: { courseIds: [s.pe] }, params: { beforeActivityIds: [s.pe] } },
      'A rule can\'t put a subject before itself.');
    await refused({ kind: 'same_time', strength: 'must', target: {}, params: {} }, 'A rule needs at least one subject.');
    await refused({ kind: 'spread', strength: 'must', target: { courseIds: [s.math] }, params: {} }, 'A rule needs a limit.');
    await refused({ kind: 'consecutive', strength: 'must', target: { teacherIds: [s.t1] }, params: { maxInRow: 0 } },
      'A rule needs how many in a row, 1 or more.');
    await refused({ kind: 'load', strength: 'must', target: { roomIds: [s.gym] }, params: { maxPerDay: 2 } },
      'A rule is about teachers or classes, so it can\'t name rooms.');
    await refused({ ...notAvailableWednesday([s.t1]), params: { mode: 'never', windows: [{ day: 3, startMin: 510, endMin: 900 }], extra: 1 } },
      'A rule has a setting we don\'t know: extra.');
    await refused({ ...notAvailableWednesday([s.t1]), target: { peopleIds: [s.t1] } }, 'A rule has a target we don\'t know.');
    // The rule's own words name it in the message.
    await refused({ ...notAvailableWednesday([s.t1]), strength: 'maybe', text: 'Test Teacher: not available on Wednesday' },
      'The rule "Test Teacher: not available on Wednesday" must be Must or Prefer.');
    expect(await listRules()).toEqual([]);
  });

  it('refuses ids that are not this school year\'s, and days that are not weekdays', async () => {
    const s = await plannerSchool();
    const maple = await otherSchool();
    await refused(notAvailableWednesday([maple.teacher]), 'A rule names a teacher that isn\'t in your list.');
    await refused(notAvailableWednesday(['3f2504e0-4f89-41d3-9a0c-0305e82c3301']), 'A rule names a teacher that isn\'t in your list.');
    await refused(notAvailableWednesday(['not-an-id']), 'A rule names a teacher that isn\'t in your list.');
    await refused({ ...notAvailableWednesday([s.t1]), target: { classGroupIds: [maple.group] } }, 'A rule names a class that isn\'t in your list.');
    await refused({ kind: 'same_time', strength: 'must', target: { courseIds: ['3f2504e0-4f89-41d3-9a0c-0305e82c3301'] }, params: {} },
      'A rule names a subject that isn\'t in your list.');
    await refused({ ...notAvailableWednesday([s.t1]), params: { mode: 'never', windows: [{ day: 8, startMin: 510, endMin: 900 }] } },
      'A rule names a day that isn\'t in your list.');
    await refused({ ...notAvailableWednesday([s.t1]), params: { mode: 'never', windows: [{ dayId: 'wed', startMin: 510, endMin: 900 }] } },
      'A rule names a day that isn\'t in your list.');
    expect(await listRules()).toEqual([]);
  });

  it('refuses the two kinds the planner keeps elsewhere', async () => {
    const s = await plannerSchool();
    await refused({ kind: 'load', strength: 'must', target: { teacherIds: [s.t1] }, params: { maxSparesPerDay: 1 } },
      'Set spares a day on the teacher, in the Teachers tab.');
    await refused({ kind: 'avoid_after', strength: 'must', target: { courseIds: [s.math] }, params: { breakId: 'lunch' } },
      'In the planner, say this with "When lessons can happen": pick the time right after the break.');
  });

  it('leaves a rule as it was when an edit is refused', async () => {
    const s = await plannerSchool();
    const { ruleId } = (await create(notAvailableWednesday([s.t1]))).body.data;
    const res = await asAdmin('patch', `${BASE}/rules/${ruleId}`).send({ ...notAvailableWednesday([s.t1]), strength: 'never' });
    expect(res.status).toBe(400);
    expect(await ruleById(ruleId)).toMatchObject({ strength: 'must', params: notAvailableWednesday([s.t1]).params });
  });
});

describe('Integration: combined and split courses', () => {
  it('saves every class a course is for, the owning class first, and lists them in the config', async () => {
    const s = await plannerSchool();
    const config = (await asAdmin('get', `${BASE}/config`)).body.data;
    const g4 = config.classGroups.find((g) => g.classGroupId === s.g4);
    const pe = g4.courses.find((c) => c.courseId === s.pe);
    expect(pe).toMatchObject({ classGroupId: s.g4, classGroupIds: [s.g4, s.g5], parallelGroup: null });
    const math = g4.courses.find((c) => c.courseId === s.math);
    // A course saved without classGroupIds (an older app) is for its own class.
    expect(math).toMatchObject({ classGroupId: s.g4, classGroupIds: [s.g4], parallelGroup: null });
    // A course from before this change has no list at all: it is for its own class.
    await getTestPool().query('UPDATE planner_courses SET class_group_ids = NULL WHERE course_id = $1', [s.math]);
    const legacy = (await asAdmin('get', `${BASE}/config`)).body.data.classGroups[0].courses.find((c) => c.courseId === s.math);
    expect(legacy.classGroupIds).toEqual([s.g4]);

    const narrowed = await asAdmin('patch', `${BASE}/courses/${s.pe}`).send({ classGroupIds: [s.g4] });
    expect(narrowed.status).toBe(200);
    expect(narrowed.body.data).toMatchObject({ classGroupId: s.g4, classGroupIds: [s.g4] });

    // The class in the address leads, and a class listed twice counts once.
    const art = await asAdmin('post', `${BASE}/class-groups/${s.g5}/courses`).send({
      name: 'Art', sessionsPerWeek: 1, assignedTeacherId: s.t2, classGroupIds: [s.g4, s.g5, s.g4],
    });
    expect(art.status).toBe(201);
    expect(art.body.data).toMatchObject({ classGroupId: s.g5, classGroupIds: [s.g5, s.g4] });

    // Moving it to another owner keeps class_group_id in step.
    const moved = await asAdmin('patch', `${BASE}/courses/${art.body.data.courseId}`).send({ classGroupIds: [s.g4, s.g5] });
    expect(moved.body.data).toMatchObject({ classGroupId: s.g4, classGroupIds: [s.g4, s.g5] });
    const { rows } = await getTestPool().query('SELECT class_group_id, class_group_ids FROM planner_courses WHERE course_id = $1', [art.body.data.courseId]);
    expect(rows[0]).toEqual({ class_group_id: s.g4, class_group_ids: [s.g4, s.g5] });
  });

  it('refuses a class from another school, another year, or that does not exist', async () => {
    const s = await plannerSchool();
    const maple = await otherSchool();
    for (const bad of [[s.g4, maple.group], [s.g4, '3f2504e0-4f89-41d3-9a0c-0305e82c3301'], [s.g4, 'nope'], 'g4', []]) {
      const res = await asAdmin('post', `${BASE}/class-groups/${s.g4}/courses`).send({
        name: 'Science', sessionsPerWeek: 1, assignedTeacherId: s.t1, classGroupIds: bad,
      });
      expect(res.status).toBe(400);
      expect(res.body.message).toEqual(expect.any(String));
    }
    const edit = await asAdmin('patch', `${BASE}/courses/${s.pe}`).send({ classGroupIds: [maple.group] });
    expect(edit.status).toBe(400);
    const { rows } = await getTestPool().query('SELECT class_group_id, class_group_ids FROM planner_courses WHERE course_id = $1', [s.pe]);
    expect(rows[0]).toEqual({ class_group_id: s.g4, class_group_ids: [s.g4, s.g5] });
  });

  it('saves split lessons under one name, and refuses a partner that does not match', async () => {
    const s = await plannerSchool();
    const course = (name, body) => asAdmin('post', `${BASE}/class-groups/${s.g5}/courses`).send({
      name, sessionsPerWeek: 2, durationMinutes: 40, assignedTeacherId: s.t1, ...body,
    });
    const band = await course('Band', { parallelGroup: '  Options ' });
    expect(band.status).toBe(201);
    expect(band.body.data.parallelGroup).toBe('Options');
    const choir = await course('Choir', { parallelGroup: 'options', assignedTeacherId: s.t2 });
    expect(choir.status).toBe(201);
    expect(choir.body.data.parallelGroup).toBe('Options');

    const drama = await course('Drama', { parallelGroup: 'Options', sessionsPerWeek: 3 });
    expect(drama.status).toBe(400);
    expect(drama.body.message).toBe(
      'Lessons at the same time need the same lessons a week and the same length. Band for Grade 5 is 2 a week, 40 minutes each.'
    );

    const cleared = await asAdmin('patch', `${BASE}/courses/${choir.body.data.courseId}`).send({ parallelGroup: null });
    expect(cleared.body.data.parallelGroup).toBeNull();
    const blank = await asAdmin('patch', `${BASE}/courses/${band.body.data.courseId}`).send({ parallelGroup: '   ' });
    expect(blank.body.data.parallelGroup).toBeNull();
  });
});

describe('Integration: deleting what a rule names', () => {
  it('takes a deleted teacher off every rule, and a rule left about no one goes', async () => {
    const s = await plannerSchool();
    const both = (await create({ ...notAvailableWednesday([s.t1, s.t2]), text: 'Test Teacher and Other Teacher: not available on Wednesday' })).body.data;
    const onlyT1 = (await create({ kind: 'load', strength: 'must', target: { teacherIds: [s.t1] }, params: { maxPerDay: 4 } })).body.data;
    // A lesson rule narrowed to a teacher would widen to everyone's Math without them: it goes.
    const narrowed = (await create({
      kind: 'window', strength: 'prefer', target: { courseIds: [s.math], teacherIds: [s.t1] },
      params: { mode: 'only', windows: [{ startMin: 510, endMin: 685 }] },
    })).body.data;
    const other = (await create({ kind: 'load', strength: 'must', target: { teacherIds: [s.t2] }, params: { maxPerDay: 4 } })).body.data;

    expect((await asAdmin('delete', `${BASE}/teachers/${s.t1}`)).status).toBe(200);

    const rules = await listRules();
    expect(rules.map((r) => r.ruleId).sort()).toEqual([both.ruleId, other.ruleId].sort());
    // The stored words named the deleted teacher; the sentence is worded fresh.
    expect(rules.find((r) => r.ruleId === both.ruleId)).toMatchObject({ target: { teacherIds: [s.t2] }, text: null });
    expect(rules.find((r) => r.ruleId === other.ruleId)).toEqual(other);
    expect(rules.find((r) => r.ruleId === onlyT1.ruleId)).toBeUndefined();
    expect(rules.find((r) => r.ruleId === narrowed.ruleId)).toBeUndefined();
  });

  it('takes a deleted course off rules, the lessons an order rule puts first included', async () => {
    const s = await plannerSchool();
    const sameTime = (await create({ kind: 'same_time', strength: 'must', target: { courseIds: [s.math, s.pe] }, params: {} })).body.data;
    const order = (await create({ kind: 'order', strength: 'must', target: { courseIds: [s.pe] }, params: { beforeActivityIds: [s.math] } })).body.data;

    expect((await asAdmin('delete', `${BASE}/courses/${s.math}`)).status).toBe(200);

    const rules = await listRules();
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ ruleId: sameTime.ruleId, target: { courseIds: [s.pe] } });
    expect(rules.find((r) => r.ruleId === order.ruleId)).toBeUndefined();
  });

  it("takes a deleted class off other classes' combined courses and off rules, and its own courses go with it", async () => {
    const s = await plannerSchool();
    const art = (await asAdmin('post', `${BASE}/class-groups/${s.g5}/courses`).send({
      name: 'Art', sessionsPerWeek: 1, assignedTeacherId: s.t2,
    })).body.data.courseId;
    const spread = (await create({ kind: 'spread', strength: 'must', target: { classGroupIds: [s.g4, s.g5] }, params: { maxPerDay: 1 } })).body.data;
    const artTime = (await create({ kind: 'same_time', strength: 'prefer', target: { courseIds: [art] }, params: {} })).body.data;
    const g5Load = (await create({ kind: 'load', strength: 'must', target: { classGroupIds: [s.g5] }, params: { maxPerDay: 6 } })).body.data;

    expect((await asAdmin('delete', `${BASE}/class-groups/${s.g5}`)).status).toBe(200);

    const { rows } = await getTestPool().query('SELECT course_id, class_group_ids FROM planner_courses ORDER BY name');
    expect(rows).toEqual([
      { course_id: s.math, class_group_ids: [s.g4] },
      { course_id: s.pe, class_group_ids: [s.g4] },
    ]);
    const rules = await listRules();
    expect(rules.map((r) => r.ruleId)).toEqual([spread.ruleId]);
    expect(rules[0].target).toEqual({ classGroupIds: [s.g4] });
    expect(rules.find((r) => r.ruleId === artTime.ruleId || r.ruleId === g5Load.ruleId)).toBeUndefined();
  });

  it('takes a deleted room off rules', async () => {
    const s = await plannerSchool();
    const rule = (await create({ kind: 'consecutive', strength: 'must', target: { teacherIds: [s.t2], roomIds: [s.gym] }, params: { maxInRow: 2 } })).body.data;
    expect((await asAdmin('delete', `${BASE}/rooms/${s.gym}`)).status).toBe(200);
    expect(await ruleById(rule.ruleId)).toMatchObject({ target: { teacherIds: [s.t2] } });
  });
});

describe('Integration: schedule_planner_v9_rules_migration.sql', () => {
  it('runs twice on a database that already has it, changing nothing', async () => {
    const pool = getTestPool();
    const sql = fs.readFileSync(MIGRATION, 'utf8');
    await pool.query(sql);
    await pool.query(sql);

    const { rows: columns } = await pool.query(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
       WHERE (table_name = 'planner_courses' AND column_name IN ('class_group_ids', 'parallel_group'))
          OR (table_name = 'planner_schedule_sessions' AND column_name IN ('class_group_ids', 'class_group_names'))
          OR table_name = 'planner_rules'
       ORDER BY table_name, column_name`
    );
    expect(columns.map((c) => `${c.table_name}.${c.column_name}`)).toEqual([
      'planner_courses.class_group_ids',
      'planner_courses.parallel_group',
      'planner_rules.created_at',
      'planner_rules.kind',
      'planner_rules.params',
      'planner_rules.rule_id',
      'planner_rules.school',
      'planner_rules.school_id',
      'planner_rules.school_year_id',
      'planner_rules.source',
      'planner_rules.strength',
      'planner_rules.target',
      'planner_rules.text',
      'planner_rules.updated_at',
      'planner_rules.weight',
      'planner_schedule_sessions.class_group_ids',
      'planner_schedule_sessions.class_group_names',
    ]);
    expect(columns.filter((c) => c.column_name.startsWith('class_group_')).every((c) => c.data_type === 'ARRAY')).toBe(true);
    const { rows: indexes } = await pool.query(`SELECT indexdef FROM pg_indexes WHERE tablename = 'planner_rules'`);
    expect(indexes.some((i) => /\(school, school_year_id\)/.test(i.indexdef))).toBe(true);
    const { rows: rls } = await pool.query(`SELECT relrowsecurity FROM pg_class WHERE relname = 'planner_rules'`);
    expect(rls[0].relrowsecurity).toBe(true);
    // Every statement is guarded, so a third run is as quiet as the first two.
    expect(sql).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(sql).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
    expect(sql).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
  });
});
