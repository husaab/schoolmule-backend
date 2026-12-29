// Integration: what POST /api/schedule-planner/generate sends the solver once
// the planner has rules, combined lessons and split lessons; the names and
// preference counts on each option; when the old in-process scheduler is
// still allowed; and the in-app swap check with a combined lesson.

const { authenticatedRequest } = require('../setup/integrationApp');

const BASE = '/api/schedule-planner';
const asAdmin = (method, url) => authenticatedRequest(method, url);
const NEEDS_CPSAT = "This timetable needs the new scheduler. It isn't switched on yet.";
const UNREACHABLE = "The new scheduler isn't reachable right now. Try again in a few minutes.";

const post = async (url, body) => {
  const res = await asAdmin('post', `${BASE}${url}`).send(body);
  if (res.status >= 300) throw new Error(`${url}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
};

// Monday and Tuesday 8:00 to 10:00. Math for Grade 1 twice a week; Gym for
// Grades 1 and 2 together; Band and Choir for Grade 2 at the same time.
async function school({ combined = true, split = true } = {}) {
  const teacher = async (displayName) => (await post('/teachers', { displayName })).plannerTeacherId;
  const t1 = await teacher('Test Teacher');
  const t2 = await teacher('Other Teacher');
  const t3 = await teacher('Band Teacher');
  const t4 = await teacher('Choir Teacher');
  const g1 = (await post('/class-groups', { name: 'Grade 1', sortOrder: 1 })).classGroupId;
  const g2 = (await post('/class-groups', { name: 'Grade 2', sortOrder: 2 })).classGroupId;
  const course = async (group, body) => (await post(`/class-groups/${group}/courses`, { durationMinutes: 40, ...body })).courseId;
  const ids = { t1, t2, t3, t4, g1, g2 };
  ids.math = await course(g1, { name: 'Math', sessionsPerWeek: 2, maxPerDay: 1, assignedTeacherId: t1 });
  if (combined) ids.gym = await course(g1, { name: 'Gym', sessionsPerWeek: 1, assignedTeacherId: t2, classGroupIds: [g1, g2] });
  if (split) {
    ids.band = await course(g2, { name: 'Band', sessionsPerWeek: 1, assignedTeacherId: t3, parallelGroup: 'Options' });
    ids.choir = await course(g2, { name: 'Choir', sessionsPerWeek: 1, assignedTeacherId: t4, parallelGroup: 'Options' });
  }
  await asAdmin('put', `${BASE}/day-templates`).send({
    days: [
      { dayOfWeek: 1, fillableRanges: [{ startMin: 480, endMin: 600 }] },
      { dayOfWeek: 2, fillableRanges: [{ startMin: 480, endMin: 600 }] },
    ],
  });
  return ids;
}

async function rules(s) {
  // Prefer: Math in the first period. No words given: the backend words it.
  const firstPeriod = await post('/rules', {
    kind: 'window', strength: 'prefer', target: { courseIds: [s.math] },
    params: { mode: 'only', windows: [{ startMin: 480, endMin: 520 }] },
  });
  const noTuesdays = await post('/rules', {
    kind: 'availability', strength: 'must', target: { teacherIds: [s.t2] },
    params: { mode: 'never', windows: [{ day: 2, startMin: 480, endMin: 600 }] },
    text: 'Other Teacher: not available on Tuesday',
  });
  return { firstPeriod: firstPeriod.ruleId, noTuesdays: noTuesdays.ruleId };
}

const lesson = (courseId, sessionIndex, classGroupId, courseName, day, startMin, teacherId, extra = {}) => ({
  courseId, sessionIndex, classGroupId, ...extra, courseName, day, startMin, endMin: startMin + 40, teacherId, roomId: null, pinned: false,
});

// A week that fits: Math on Tuesday is second period, so the Prefer rule is missed once.
const week = (s, mathTuesdayAt = 520) => [
  lesson(s.math, 0, s.g1, 'Math', 1, 480, s.t1),
  lesson(s.math, 1, s.g1, 'Math', 2, mathTuesdayAt, s.t1),
  lesson(s.gym, 0, s.g1, 'Gym', 1, 520, s.t2, { classGroupIds: [s.g1, s.g2] }),
  lesson(s.band, 0, s.g2, 'Band', 1, 480, s.t3),
  lesson(s.choir, 0, s.g2, 'Choir', 1, 480, s.t4),
];

const solverAnswer = (candidates) => ({
  ok: true,
  json: async () => ({
    ok: true,
    candidates: candidates.map((sessions, candidateIndex) => ({
      candidateIndex, sessions, metrics: { teacherLoadStdDev: 0, avgGapMinutesPerClass: 0 },
    })),
    meta: { requested: 2, returned: candidates.length, elapsedMs: 30, timedOut: false, seed: 4, nodes: 9, warnings: [] },
  }),
});

describe('Integration: generate with rules, combined and split lessons', () => {
  const originalUrl = process.env.SOLVER_URL;
  let fetchSpy = null;

  afterEach(() => {
    if (originalUrl === undefined) delete process.env.SOLVER_URL;
    else process.env.SOLVER_URL = originalUrl;
    if (fetchSpy) fetchSpy.mockRestore();
    fetchSpy = null;
  });

  it('sends the new scheduler the rules with their ids, combined classes and split partners', async () => {
    process.env.SOLVER_URL = 'http://solver.internal:8000';
    const s = await school();
    const r = await rules(s);
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(solverAnswer([week(s), week(s, 480)]));

    const res = await asAdmin('post', `${BASE}/generate`).send({ numCandidates: 2, seed: 4, timeBudgetMs: 3000 });
    expect(res.status).toBe(200);

    const sent = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sent.rules).toEqual([
      {
        ruleId: r.firstPeriod, kind: 'window', strength: 'prefer', weight: 10,
        target: { courseIds: [s.math] }, params: { mode: 'only', windows: [{ startMin: 480, endMin: 520 }] },
        text: 'Math: only from 8:00 to 8:40',
      },
      {
        ruleId: r.noTuesdays, kind: 'availability', strength: 'must',
        target: { teacherIds: [s.t2] }, params: { mode: 'never', windows: [{ day: 2, startMin: 480, endMin: 600 }] },
        text: 'Other Teacher: not available on Tuesday',
      },
    ]);
    const byId = new Map(sent.courses.map((c) => [c.courseId, c]));
    expect(byId.get(s.gym)).toMatchObject({ classGroupId: s.g1, classGroupIds: [s.g1, s.g2] });
    expect(byId.get(s.band).parallelGroup).toBe('Options');
    expect(byId.get(s.choir).parallelGroup).toBe('Options');
    // A plain course stays as the old scheduler knew it.
    expect(byId.get(s.math)).not.toHaveProperty('classGroupIds');
    expect(byId.get(s.math)).not.toHaveProperty('parallelGroup');

    // Each option is named, and says which preferences it kept.
    const [first, second] = res.body.data.candidates;
    expect(first.title).toBe('Option 1');
    expect(first.metrics).toEqual({
      teacherLoadStdDev: 0,
      avgGapMinutesPerClass: 0,
      preferences: { kept: 0, total: 1, missed: [{ ruleId: r.firstPeriod, text: 'Math: only from 8:00 to 8:40', count: 1 }] },
    });
    expect(second.title).toBe('Keeps every preference');
    expect(second.metrics.preferences).toEqual({ kept: 1, total: 1, missed: [] });
    expect(first.sessions).toEqual(week(s));
  });

  it('an empty target means every lesson, or everyone', async () => {
    process.env.SOLVER_URL = 'http://solver.internal:8000';
    const s = await school({ split: false });
    const lessons = await post('/rules', { kind: 'spread', strength: 'must', target: {}, params: { maxPerDay: 1 } });
    const everyone = await post('/rules', { kind: 'consecutive', strength: 'prefer', weight: 30, target: {}, params: { maxInRow: 3 } });
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: false, phase: 'search', diagnostics: [], partial: null, meta: null }) });

    await asAdmin('post', `${BASE}/generate`).send({ numCandidates: 1 });
    const sent = JSON.parse(fetchSpy.mock.calls[0][1].body);
    const sorted = (ids) => [...ids].sort();
    const byId = new Map(sent.rules.map((rule) => [rule.ruleId, rule]));
    expect(sorted(byId.get(lessons.ruleId).target.classGroupIds)).toEqual(sorted([s.g1, s.g2]));
    expect(Object.keys(byId.get(lessons.ruleId).target)).toEqual(['classGroupIds']);
    expect(sorted(byId.get(everyone.ruleId).target.teacherIds)).toEqual(sorted([s.t1, s.t2, s.t3, s.t4]));
    expect(sorted(byId.get(everyone.ruleId).target.classGroupIds)).toEqual(sorted([s.g1, s.g2]));
    expect(byId.get(everyone.ruleId).weight).toBe(30);
    expect(byId.get(lessons.ruleId).text).toBe('Every lesson: at most 1 a day');
    expect(byId.get(everyone.ruleId).text).toBe('Everyone: no more than 3 in a row');
  });

  it('refuses the old scheduler for a rule: 422 NEEDS_CPSAT while the new one is off', async () => {
    delete process.env.SOLVER_URL;
    const s = await school({ combined: false, split: false });
    await rules({ ...s, t2: s.t2 });
    const res = await asAdmin('post', `${BASE}/generate`).send({ numCandidates: 1, timeBudgetMs: 1000 });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ status: 'failed', code: 'NEEDS_CPSAT', message: NEEDS_CPSAT });
  });

  it('refuses the old scheduler for a combined lesson', async () => {
    delete process.env.SOLVER_URL;
    await school({ split: false });
    const res = await asAdmin('post', `${BASE}/generate`).send({ numCandidates: 1, timeBudgetMs: 1000 });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'NEEDS_CPSAT', message: NEEDS_CPSAT });
  });

  it('refuses the old scheduler for split lessons', async () => {
    delete process.env.SOLVER_URL;
    await school({ combined: false });
    const res = await asAdmin('post', `${BASE}/generate`).send({ numCandidates: 1, timeBudgetMs: 1000 });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'NEEDS_CPSAT', message: NEEDS_CPSAT });
  });

  it("answers 503 when the new scheduler is set but can't be reached, and never falls back", async () => {
    process.env.SOLVER_URL = 'http://solver.internal:8000';
    await school();
    fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    const res = await asAdmin('post', `${BASE}/generate`).send({ numCandidates: 1, timeBudgetMs: 1000 });
    expect(fetchSpy).toHaveBeenCalled();
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'failed', message: UNREACHABLE });
  });

  it('still uses the old scheduler when nothing new is set up, and names its options', async () => {
    delete process.env.SOLVER_URL;
    await school({ combined: false, split: false });
    const res = await asAdmin('post', `${BASE}/generate`).send({ numCandidates: 2, seed: 7, timeBudgetMs: 2000 });
    expect(res.status).toBe(200);
    const options = res.body.data.candidates;
    expect(options.length).toBeGreaterThanOrEqual(1);
    for (const option of options) {
      expect(option.title).toEqual(expect.any(String));
      expect(option.metrics.preferences).toEqual({ kept: 0, total: 0, missed: [] });
    }
    expect(new Set(options.map((o) => o.title)).size).toBe(options.length);
  });

  it('treats a split group with one course as a plain course, so the old scheduler still builds it', async () => {
    delete process.env.SOLVER_URL;
    const s = await school({ combined: false, split: false });
    // Band alone at "the same time" as nothing: nothing is really split.
    await post(`/class-groups/${s.g2}/courses`, {
      name: 'Band', sessionsPerWeek: 1, durationMinutes: 40, assignedTeacherId: s.t3, parallelGroup: 'Options',
    });
    const res = await asAdmin('post', `${BASE}/generate`).send({ numCandidates: 1, seed: 7, timeBudgetMs: 2000 });
    expect(res.status).toBe(200);
    expect(res.body.data.candidates[0].title).toEqual(expect.any(String));

    process.env.SOLVER_URL = 'http://solver.internal:8000';
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: false, phase: 'search', diagnostics: [], partial: null, meta: null }) });
    await asAdmin('post', `${BASE}/generate`).send({ numCandidates: 1 });
    const sent = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sent.courses.find((c) => c.name === 'Band')).not.toHaveProperty('parallelGroup');
  });
});

describe('Integration: the in-app swap check with combined lessons', () => {
  it('refuses a swap that puts a combined lesson on top of the other class', async () => {
    const s = await school();
    const sessions = week(s);
    const swapped = sessions.map((x) => {
      if (x.courseId === s.gym) return { ...x, startMin: 480, endMin: 520 };
      if (x.courseId === s.math && x.sessionIndex === 0) return { ...x, startMin: 520, endMin: 560 };
      return x;
    });
    const res = await asAdmin('post', `${BASE}/check-swap`).send({
      sessions: swapped.map(({ classGroupIds, ...rest }) => rest), // eslint-disable-line no-unused-vars
      a: `${s.gym}:0`,
      b: `${s.math}:0`,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.tone).toBe('error');
    expect(res.body.data.message).toMatch(/Grade 2/);
    // The week as it was, with the combined lesson's classes from the planner.
    expect(res.body.data.sessions).toEqual(sessions);
  });
});

describe('Integration: a combined lesson in the downloads', () => {
  const docx = async (scheduleId, classGroupId) => {
    const JSZip = require('jszip');
    const res = await asAdmin('get', `${BASE}/schedules/${scheduleId}/pdf?format=docx&classGroupId=${classGroupId}`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    return (await JSZip.loadAsync(res.body)).file('word/document.xml').async('string');
  };

  it("puts a combined lesson on every one of its classes' pages", async () => {
    const s = await school();
    const saved = await post('/schedules', { name: 'Combined Test Schedule', sessions: week(s) });
    const xml = await docx(saved.scheduleId, s.g2);
    expect(xml).toContain('Grade 2');
    expect(xml).toContain('Band');
    expect(xml).toContain('Gym');
    expect(xml).not.toContain('Math');
  });

  it('keeps a lesson saved without its classes on its own class, even after the course is combined', async () => {
    // Saved before Gym was also for Grade 2: the schedule never put it there.
    const s = await school();
    const saved = await post('/schedules', {
      name: 'Older Schedule',
      sessions: week(s).map(({ classGroupIds, ...rest }) => rest), // eslint-disable-line no-unused-vars
    });
    const grade2 = await docx(saved.scheduleId, s.g2);
    expect(grade2).toContain('Band');
    expect(grade2).not.toContain('Gym');
    const grade1 = await docx(saved.scheduleId, s.g1);
    expect(grade1).toContain('Gym');
    expect(grade1).toContain('Math');
  });
});
