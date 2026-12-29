const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');

const SCHOOL = 'ALHAADIACADEMY';
const T_A = '550e8400-e29b-41d4-a716-4466554400a1';
const T_B = '550e8400-e29b-41d4-a716-4466554400b2';
const T_C = '550e8400-e29b-41d4-a716-4466554400c3';

describe('prepare next term', () => {
  let pool, year, term1, term2, kids;
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const names = async (classId) => (await pool.query(
    `SELECT s.name FROM class_students cs JOIN students_all s USING (student_id) WHERE class_id = $1 ORDER BY s.name`, [classId])).rows.map((r) => r.name);
  const addClass = async (term, grade, subject, teacher, students = [], extra = {}) => {
    const { class_id } = await one(
      `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, term_id, term_name, school_year_id, copied_from_class_id, color, archived_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING class_id`,
      [SCHOOL, grade, subject, `Name ${teacher.slice(-2)}`, teacher, term.term_id, term.name, year, extra.copiedFrom ?? null, extra.color ?? null, extra.archivedAt ?? null]);
    for (const s of students) await pool.query(`INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)`, [class_id, kids[s]]);
    return class_id;
  };
  const preview = (query = '') => authenticatedRequest('get', `/api/terms/next-term/preview${query}`);
  const apply = (body, token) => authenticatedRequest('post', '/api/terms/next-term/apply', token)
    .send({ fromTermId: term1.term_id, toTermId: term2.term_id, ...body });
  const place = (classId, kid) => ({ classId, studentId: kids[kid] });

  beforeAll(() => { getApp(); pool = getTestPool(); });

  beforeEach(async () => {
    const { school_id } = await one(`SELECT school_id FROM schools WHERE school_code = $1`, [SCHOOL]);
    await pool.query(`DELETE FROM school_years WHERE school = $1`, [SCHOOL]);
    year = (await one(
      `INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active)
       VALUES ($1, $2, '2026-2027', '2026-09-01', '2027-06-30', TRUE) RETURNING school_year_id`, [SCHOOL, school_id])).school_year_id;
    const term = (name, start, end, active) => one(
      `INSERT INTO terms (school, school_id, name, start_date, end_date, academic_year, is_active, school_year_id)
       VALUES ($1, $2, $3, $4, $5, '2026-2027', $6, $7) RETURNING term_id, name`, [SCHOOL, school_id, name, start, end, active, year]);
    term1 = await term('Term 1', '2026-09-01', '2027-01-31', true);
    term2 = await term('Term 2', '2027-02-01', '2027-06-30', false);
    for (const [id, n] of [[T_A, 'a'], [T_B, 'b'], [T_C, 'c']]) {
      await pool.query(
        `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
         VALUES ($1, $2, $3, 'hashed', 'Teacher', $3, $4, 'TEACHER', true, true)`, [id, `teacher-${n}@test.com`, n.toUpperCase(), SCHOOL]);
    }
    kids = {};
    for (const n of ['Amal', 'Basim', 'Celine', 'Dawud', 'Left']) {
      kids[n] = (await one(
        `INSERT INTO students (name, grade, school, school_year_id, is_archived) VALUES ($1, '1', $2, $3, $4) RETURNING student_id`,
        [n, SCHOOL, year, n === 'Left'])).student_id;
    }
  });

  it('creates a missing class with its look, comment bank, co-teachers, current students and stats exclusions', async () => {
    const source = await addClass(term1, '1', 'Arabic', T_A, ['Amal', 'Basim', 'Left'], { color: 'purple' });
    await pool.query(`INSERT INTO class_teachers (class_id, teacher_id) VALUES ($1, $2)`, [source, T_B]);
    await pool.query(`INSERT INTO class_stats_exclusions (class_id, student_id) VALUES ($1, $2)`, [source, kids.Basim]);

    const seen = await preview();
    expect(seen.status).toBe(200);
    expect(seen.body.data).toMatchObject({
      reason: null, from: { name: 'Term 1', isActive: true }, to: { name: 'Term 2', startDate: '2027-02-01', isActive: false },
      plan: { newClasses: [{ classId: source, subject: 'Arabic', studentCount: 2 }], fromCount: 1, toCount: 0 },
    });

    const res = await apply({ newClassIds: [source] });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ classesCreated: 1, studentsAdded: 0, assessmentsCopied: 0 });
    const made = await one(`SELECT * FROM classes WHERE term_id = $1`, [term2.term_id]);
    expect(made).toMatchObject({ subject: 'Arabic', teacher_id: T_A, term_name: 'Term 2', school_year_id: year, color: 'purple', copied_from_class_id: source });
    expect(await names(made.class_id)).toEqual(['Amal', 'Basim']);
    expect((await one(`SELECT teacher_id FROM class_teachers WHERE class_id = $1`, [made.class_id])).teacher_id).toBe(T_B);
    expect((await one(`SELECT student_id FROM class_stats_exclusions WHERE class_id = $1`, [made.class_id])).student_id).toBe(kids.Basim);
    // The earlier term is as it was, and still the active one.
    expect(await names(source)).toEqual(['Amal', 'Basim', 'Left']);
    expect((await one(`SELECT name FROM terms WHERE is_active AND school = $1`, [SCHOOL])).name).toBe('Term 1');
  });

  it('pressing twice, or at the same moment, makes each class once', async () => {
    const a = await addClass(term1, '5', 'Arabic', T_A, ['Amal']);
    const b = await addClass(term1, '5', 'Arabic', T_A, ['Basim']);
    const both = await Promise.all([apply({ newClassIds: [a, b] }), apply({ newClassIds: [a, b] })]);
    expect(both.map((r) => r.body.data.classesCreated).sort()).toEqual([0, 2]);
    expect((await apply({ newClassIds: [a, b] })).body.data.classesCreated).toBe(0);
    const { rows } = await pool.query(`SELECT copied_from_class_id FROM classes WHERE term_id = $1`, [term2.term_id]);
    expect(rows.map((r) => r.copied_from_class_id).sort()).toEqual([a, b].sort());
    // Two sections, same subject and teacher: each is still paired with its own.
    const { plan } = (await preview()).body.data;
    expect(plan).toMatchObject({ newClasses: [], studentsToAdd: [], extraStudents: [] });
  });

  it('adds only the picked students, and leaves teachers and extra students unless they are picked', async () => {
    const from = await addClass(term1, '1', 'French', T_A, ['Amal', 'Basim', 'Celine']);
    const to = await addClass(term2, '1', 'french ', T_B, ['Amal', 'Dawud']);
    const { plan } = (await preview()).body.data;
    expect(plan.studentsToAdd.map((s) => s.studentName)).toEqual(['Basim', 'Celine']);
    expect(plan.extraStudents).toMatchObject([{ studentName: 'Dawud', hasMarks: false }]);
    expect(plan.teacherChanges).toMatchObject([{ classId: to, from: { teacherId: T_A }, current: { teacherId: T_B } }]);

    const first = await apply({ students: [place(to, 'Basim')] });
    expect(first.body.data).toMatchObject({ studentsAdded: 1, placesAdded: 1, teachersChanged: 0, studentsRemoved: 0 });
    expect(await names(to)).toEqual(['Amal', 'Basim', 'Dawud']);
    expect((await one(`SELECT teacher_id FROM classes WHERE class_id = $1`, [to])).teacher_id).toBe(T_B);

    // B helps in Term 1, so handing the class to A leaves B a co-teacher.
    await pool.query(`INSERT INTO class_teachers (class_id, teacher_id) VALUES ($1, $2)`, [from, T_B]);
    await pool.query(`INSERT INTO class_teachers (class_id, teacher_id) VALUES ($1, $2)`, [to, T_A]);
    const second = await apply({ teacherClassIds: [to], removals: [place(to, 'Dawud')] });
    expect(second.body.data).toMatchObject({ teachersChanged: 1, studentsRemoved: 1 });
    expect(await one(`SELECT teacher_id, teacher_name FROM classes WHERE class_id = $1`, [to])).toEqual({ teacher_id: T_A, teacher_name: 'Name a1' });
    const { rows } = await pool.query(`SELECT teacher_id FROM class_teachers WHERE class_id = $1`, [to]);
    expect(rows.map((r) => r.teacher_id)).toEqual([T_B]);
    expect(await names(to)).toEqual(['Amal', 'Basim']);
  });

  it('acts only on differences that are really there', async () => {
    const from = await addClass(term1, '1', 'Math', T_A, ['Amal']);
    const to = await addClass(term2, '1', 'Math', T_A, ['Amal', 'Dawud']);
    const { assessment_id } = await one(`INSERT INTO assessments (class_id, name) VALUES ($1, 'Quiz') RETURNING assessment_id`, [to]);
    await pool.query(`INSERT INTO student_assessments (student_id, assessment_id, score) VALUES ($1, $2, 8)`, [kids.Dawud, assessment_id]);
    const res = await apply({
      newClassIds: [from], students: [place(to, 'Celine'), place(from, 'Basim')], teacherClassIds: [to],
      removals: [place(to, 'Amal'), place(to, 'Dawud')], coTeachers: [{ classId: to, teacherId: T_C }],
    });
    expect(res.status).toBe(200);
    expect(Object.values(res.body.data).every((n) => n === 0)).toBe(true);
    expect(await names(to)).toEqual(['Amal', 'Dawud']);
    expect(await names(from)).toEqual(['Amal']);
  });

  it('keeps a student whose work is only drafted or handed in, and leaves their statistics alone', async () => {
    const from = await addClass(term1, '1', 'Math', T_A, ['Amal']);
    const french = await addClass(term1, '1', 'French', T_A, ['Amal', 'Basim']);
    const to = await addClass(term2, '1', 'Math', T_A, ['Amal', 'Basim', 'Celine', 'Dawud']);
    const frenchNext = await addClass(term2, '1', 'French', T_A, ['Amal']);
    const item = async (kind) => (await one(`INSERT INTO classwork_items (class_id, kind, title) VALUES ($1, $2, 'Work') RETURNING item_id`, [to, kind])).item_id;
    await pool.query(`INSERT INTO classwork_submissions (item_id, student_id, draft_score) VALUES ($1, $2, 7)`, [await item('assignment'), kids.Basim]);
    await pool.query(`INSERT INTO quiz_attempts (item_id, student_id) VALUES ($1, $2)`, [await item('quiz'), kids.Celine]);
    // Amal's exclusion was lifted in Term 2; adding Basim must not bring it back.
    for (const c of [french, from]) await pool.query(`INSERT INTO class_stats_exclusions (class_id, student_id) VALUES ($1, $2)`, [c, kids.Amal]);
    const { plan } = (await preview()).body.data;
    expect(Object.fromEntries(plan.extraStudents.map((s) => [s.studentName, s.hasMarks]))).toEqual({ Basim: true, Celine: true, Dawud: false });
    const res = await apply({ students: [place(frenchNext, 'Basim')], removals: ['Basim', 'Celine', 'Dawud'].map((k) => place(to, k)) });
    expect(res.body.data).toMatchObject({ studentsAdded: 1, studentsRemoved: 1 });
    expect(await names(to)).toEqual(['Amal', 'Basim', 'Celine']);
    expect((await one(`SELECT COUNT(*)::int AS n FROM class_stats_exclusions WHERE class_id = ANY($1)`, [[to, frenchNext]])).n).toBe(0);
  });

  it('reads a whole school of picks in one request', async () => {
    const source = await addClass(term1, '1', 'Arabic', T_A, ['Amal']);
    const students = Array.from({ length: 5000 }, () => place(source, 'Basim'));
    const res = await apply({ newClassIds: [source], students });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ classesCreated: 1, studentsAdded: 0 });
  });

  it('copies assessments without marks or dates into new classes and empty gradebooks only', async () => {
    const art = await addClass(term1, '1', 'Art', T_A, ['Amal']);
    const math = await addClass(term1, '1', 'Math', T_A, ['Amal']);
    const gym = await addClass(term1, '1', 'Gym', T_A, ['Amal']);
    const mathNext = await addClass(term2, '1', 'Math', T_A, ['Amal']);
    const gymNext = await addClass(term2, '1', 'Gym', T_A, ['Amal']);
    await pool.query(`INSERT INTO assessments (class_id, name) VALUES ($1, 'Own work')`, [gymNext]);
    for (const c of [art, math, gym]) {
      const { assessment_id: parent } = await one(`INSERT INTO assessments (class_id, name, is_parent, weight_points) VALUES ($1, 'Tests', TRUE, 40) RETURNING assessment_id`, [c]);
      const { assessment_id: quiz } = await one(
        `INSERT INTO assessments (class_id, name, parent_assessment_id, max_score, sort_order, date) VALUES ($1, 'Quiz 1', $2, 20, 3, '2026-10-01') RETURNING assessment_id`, [c, parent]);
      await pool.query(`INSERT INTO student_assessments (student_id, assessment_id, score) VALUES ($1, $2, 18)`, [kids.Amal, quiz]);
    }
    const res = await apply({ newClassIds: [art], copyAssessments: true });
    expect(res.body.data).toMatchObject({ classesCreated: 1, assessmentsCopied: 4, gradebooksFilled: 2 });
    const { rows } = await pool.query(
      `SELECT a.name, p.name AS parent, p.class_id = a.class_id AS own_parent, a.weight_points::float AS points, a.max_score::float AS max, a.sort_order, a.date
         FROM assessments a LEFT JOIN assessments p ON p.assessment_id = a.parent_assessment_id WHERE a.class_id = $1 ORDER BY a.name`, [mathNext]);
    expect(rows).toEqual([
      { name: 'Quiz 1', parent: 'Tests', own_parent: true, points: null, max: 20, sort_order: 3, date: null },
      { name: 'Tests', parent: null, own_parent: null, points: 40, max: null, sort_order: 0, date: null },
    ]);
    expect((await one(`SELECT COUNT(*)::int AS n FROM assessments WHERE class_id = $1`, [gymNext])).n).toBe(1);
    expect((await one(`SELECT COUNT(*)::int AS n FROM student_assessments sa JOIN assessments a USING (assessment_id) JOIN classes c USING (class_id) WHERE c.term_id = $1`, [term2.term_id])).n).toBe(0);
    // Again: the gradebooks have something in them now.
    expect((await apply({ copyAssessments: true })).body.data.assessmentsCopied).toBe(0);
  });

  it('can prepare a term that was already made active, and says why it has nothing to compare', async () => {
    const source = await addClass(term1, '1', 'Arabic', T_A, ['Amal']);
    await pool.query(`UPDATE terms SET is_active = (term_id = $1) WHERE school = $2`, [term2.term_id, SCHOOL]);
    expect((await preview()).body.data).toMatchObject({ reason: 'no_next_term', plan: null });
    const chosen = await preview(`?to=${term2.term_id}`);
    expect(chosen.body.data).toMatchObject({ reason: null, plan: { newClasses: [{ classId: source }] } });
    expect((await preview(`?to=${term1.term_id}`)).body.data.reason).toBe('first_term');
    expect((await preview(`?to=${T_A}`)).status).toBe(404);
    expect((await preview('?to=nope')).status).toBe(400);
    expect((await apply({ newClassIds: [source] })).body.data.classesCreated).toBe(1);
  });

  it('refuses when the terms are not the ones previewed, or the body is wrong', async () => {
    const source = await addClass(term1, '1', 'Arabic', T_A);
    expect((await apply({ fromTermId: term2.term_id, newClassIds: [source] })).status).toBe(409);
    expect((await apply({ newClassIds: ['x'] })).status).toBe(400);
    expect((await apply({ students: [{ classId: source }] })).status).toBe(400);
    expect((await apply({ copyAssessments: 'yes' })).status).toBe(400);
    expect((await one(`SELECT COUNT(*)::int AS n FROM classes WHERE term_id = $1`, [term2.term_id])).n).toBe(0);
  });

  it('is for people who set the school up, in their own school', async () => {
    const source = await addClass(term1, '1', 'Arabic', T_A);
    const teacher = { userId: T_A, role: 'TEACHER' };
    expect((await authenticatedRequest('get', '/api/terms/next-term/preview', teacher)).status).toBe(403);
    expect((await apply({ newClassIds: [source] }, teacher)).status).toBe(403);
    const other = { school: 'PLAYGROUND' };
    const res = await authenticatedRequest('get', `/api/terms/next-term/preview?to=${term2.term_id}`, other);
    expect([400, 404]).toContain(res.status);
  });
});
