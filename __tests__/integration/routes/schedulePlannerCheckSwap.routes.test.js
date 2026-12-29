// Integration: POST /api/schedule-planner/check-swap, a hand swap checked
// against the planner as it is now, with the planner's names.

const request = require('supertest');
const { authenticatedRequest, getApp } = require('../setup/integrationApp');

const asAdmin = (method, url) => authenticatedRequest(method, url);

async function setupSchool() {
  const t1 = await asAdmin('post', '/api/schedule-planner/teachers').send({ displayName: 'Ms. X' });
  const t2 = await asAdmin('post', '/api/schedule-planner/teachers').send({ displayName: 'Mr. Y' });
  const g1 = await asAdmin('post', '/api/schedule-planner/class-groups').send({ name: 'Grade 1' });
  const group = g1.body.data.classGroupId;
  const math = await asAdmin('post', `/api/schedule-planner/class-groups/${group}/courses`).send({
    name: 'Math', sessionsPerWeek: 2, maxPerDay: 1, assignedTeacherId: t1.body.data.plannerTeacherId,
  });
  const english = await asAdmin('post', `/api/schedule-planner/class-groups/${group}/courses`).send({
    name: 'English', sessionsPerWeek: 2, maxPerDay: 1, assignedTeacherId: t2.body.data.plannerTeacherId,
  });
  await asAdmin('put', '/api/schedule-planner/day-templates').send({
    days: [
      { dayOfWeek: 1, fillableRanges: [{ startMin: 480, endMin: 560 }] },
      { dayOfWeek: 2, fillableRanges: [{ startMin: 480, endMin: 560 }] },
    ],
  });
  const lesson = (course, teacherId, sessionIndex, day, startMin) => ({
    courseId: course.body.data.courseId, sessionIndex, classGroupId: group, courseName: course.body.data.name,
    day, startMin, endMin: startMin + 40, teacherId, roomId: null, pinned: false,
  });
  const T1 = t1.body.data.plannerTeacherId;
  const T2 = t2.body.data.plannerTeacherId;
  const week = [
    lesson(math, T1, 0, 1, 480), lesson(math, T1, 1, 2, 480),
    lesson(english, T2, 0, 1, 520), lesson(english, T2, 1, 2, 520),
  ];
  return { week, mathId: math.body.data.courseId, englishId: english.body.data.courseId };
}

const swap = (week, a, b) => {
  const k = (s) => `${s.courseId}:${s.sessionIndex}`;
  const A = week.find((s) => k(s) === a);
  const B = week.find((s) => k(s) === b);
  return week.map((s) => {
    if (s === A) return { ...s, day: B.day, startMin: B.startMin, endMin: B.endMin };
    if (s === B) return { ...s, day: A.day, startMin: A.startMin, endMin: A.endMin };
    return s;
  });
};

describe('POST /api/schedule-planner/check-swap', () => {
  it('says ok for a clean swap and refuses one that puts a subject twice on a day', async () => {
    const { week, mathId, englishId } = await setupSchool();
    const ok = await asAdmin('post', '/api/schedule-planner/check-swap')
      .send({ sessions: swap(week, `${mathId}:0`, `${englishId}:0`), a: `${mathId}:0`, b: `${englishId}:0` });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('success');
    expect(ok.body.data).toMatchObject({ tone: 'ok', message: 'Swapped. Everything still fits.' });

    const bad = await asAdmin('post', '/api/schedule-planner/check-swap')
      .send({ sessions: swap(week, `${mathId}:0`, `${englishId}:1`), a: `${mathId}:0`, b: `${englishId}:1` });
    expect(bad.status).toBe(200);
    expect(bad.body.data.tone).toBe('error');
    expect(bad.body.data.message).toBe("Can't move Math to Tuesday: Math would come twice on Tuesday.");
    expect(bad.body.data.sessions).toEqual(week);
  });

  it("answers 400 for lessons it can't read, and 401 without a sign-in", async () => {
    await setupSchool();
    const res = await asAdmin('post', '/api/schedule-planner/check-swap').send({ sessions: 'x', a: 'a:0', b: 'b:0' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'failed', message: "Those lessons can't be read. Reload the page and try again." });
    expect((await request(getApp()).post('/api/schedule-planner/check-swap').send({})).status).toBe(401);
  });
});
