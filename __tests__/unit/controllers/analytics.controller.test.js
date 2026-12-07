const request = require('supertest');
const { getApp } = require('../../helpers/testApp');
const { mockAdminUser, mockTeacherUser, mockParentUser } = require('../../helpers/mockAuth');
const { mockQueryResponse, mockMatrixRows, mockQueryError } = require('../../helpers/mockDb');
const engine = require('../../../services/analyticsEngine');

let app;
beforeAll(() => {
  app = getApp();
});

beforeEach(() => {
  engine.invalidateCache();
});

const authHeader = () => ({ Authorization: `Bearer ${mockAdminUser()}` });

function matrixRow(overrides = {}) {
  return {
    class_id: 'c1',
    class_grade: '5',
    subject: 'Math',
    teacher_name: 'Ms. Test',
    term_id: 't1',
    student_id: 's1',
    student_name: 'Alice',
    student_grade: '5',
    homeroom_teacher_id: 'hr1',
    assessment_id: 'a1',
    assessment_name: 'Quiz 1',
    weight_percent: 100,
    weight_points: 100,
    max_score: 100,
    is_parent: false,
    parent_assessment_id: null,
    assessment_date: '2025-10-01',
    sort_order: 1,
    score: 85,
    is_excluded: false,
    ...overrides,
  };
}

const sampleRows = [
  matrixRow(),
  matrixRow({ student_id: 's2', student_name: 'Bob', score: 65 }),
];

// ─── GET /api/analytics/overview ────────────────────────────────
describe('GET /api/analytics/overview', () => {
  const url = '/api/analytics/overview';

  it('returns overview data with grade and subject roll-ups', async () => {
    mockMatrixRows(sampleRows); // matrix
    mockQueryResponse([{ term_id: 't1', name: 'Term 1', is_active: true }]); // terms

    const res = await request(app).get(url).set(authHeader()).query({ termId: 't1' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.engine).toBe('graded_only');
    expect(res.body.data.school.stats.avg).toBe(75);
    expect(res.body.data.byGrade).toHaveLength(1);
    expect(res.body.data.byGrade[0].grade).toBe('5');
    expect(res.body.data.byGrade[0].students).toHaveLength(2);
    expect(res.body.data.bySubject[0].subject).toBe('Math');
    expect(res.body.data.termDiff).toBeUndefined();
  });

  it('includes termDiff when compareTerm is provided', async () => {
    mockMatrixRows(sampleRows); // current matrix
    mockMatrixRows([matrixRow({ term_id: 't0', score: 70 })]); // compare matrix
    mockQueryResponse([]); // terms

    const res = await request(app)
      .get(url)
      .set(authHeader())
      .query({ termId: 't1', compareTerm: 't0' });

    expect(res.status).toBe(200);
    expect(res.body.data.compareTermId).toBe('t0');
    expect(res.body.data.termDiff.byGrade[0]).toMatchObject({
      grade: '5',
      currentAvg: 75,
      previousAvg: 70,
      avgDiff: 5,
    });
    expect(res.body.data.termDiff.school).toEqual({ currentAvg: 75, previousAvg: 70, avgDiff: 5 });
  });

  it('returns 400 when termId is missing', async () => {
    const res = await request(app).get(url).set(authHeader());
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('termId');
  });

  it('ignores a legacy engine selector instead of rejecting it', async () => {
    mockMatrixRows(sampleRows); // matrix
    mockQueryResponse([{ term_id: 't1', name: 'Term 1', is_active: true }]); // terms
    const res = await request(app)
      .get(url)
      .set(authHeader())
      .query({ termId: 't1', engine: 'null_zero' });
    expect(res.status).toBe(200);
    expect(res.body.data.engine).toBe('graded_only');
  });

  it('returns 500 on database error', async () => {
    mockQueryError('DB down');
    const res = await request(app).get(url).set(authHeader()).query({ termId: 't1' });
    expect(res.status).toBe(500);
    expect(res.body.status).toBe('failed');
  });

  it('returns 401 without a token', async () => {
    const res = await request(app).get(url).query({ termId: 't1' });
    expect(res.status).toBe(401);
  });

  it('allows teachers (school-wide access)', async () => {
    mockMatrixRows(sampleRows);
    mockQueryResponse([]);
    const res = await request(app)
      .get(url)
      .set({ Authorization: `Bearer ${mockTeacherUser()}` })
      .query({ termId: 't1' });
    expect(res.status).toBe(200);
  });
});

// ─── GET /api/analytics/class/:classId ──────────────────────────
describe('GET /api/analytics/class/:classId', () => {
  it('returns class detail with rankings and assessment stats', async () => {
    mockMatrixRows(sampleRows); // matrix (termId provided, no class lookup)

    const res = await request(app)
      .get('/api/analytics/class/c1')
      .set(authHeader())
      .query({ termId: 't1' });

    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.classId).toBe('c1');
    expect(d.summary.stats.median).toBe(75);
    expect(d.students[0]).toMatchObject({ studentName: 'Alice', finalPct: 85, rank: 1 });
    expect(d.students[1]).toMatchObject({ studentName: 'Bob', finalPct: 65, rank: 2 });
    expect(d.assessments).toHaveLength(1);
    expect(d.assessments[0].completionRate).toBe(1);
    expect(d.trend).toHaveLength(1);
  });

  it('resolves the term when termId is omitted', async () => {
    mockQueryResponse([{ term_id: 't1', subject: 'Math', grade: '5', teacher_name: 'Ms. Test' }]); // selectTermIdForClass
    mockMatrixRows(sampleRows); // matrix

    const res = await request(app).get('/api/analytics/class/c1').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.data.termId).toBe('t1');
  });

  it('404s for a class not in the matrix', async () => {
    mockMatrixRows(sampleRows);
    const res = await request(app)
      .get('/api/analytics/class/nope')
      .set(authHeader())
      .query({ termId: 't1' });
    expect(res.status).toBe(404);
  });

  it('404s when the class lookup finds nothing', async () => {
    mockQueryResponse([]); // selectTermIdForClass empty
    const res = await request(app).get('/api/analytics/class/nope').set(authHeader());
    expect(res.status).toBe(404);
  });

  it('returns 500 on database error', async () => {
    mockQueryError('DB down');
    const res = await request(app)
      .get('/api/analytics/class/c1')
      .set(authHeader())
      .query({ termId: 't1' });
    expect(res.status).toBe(500);
  });
});

// ─── GET /api/analytics/student/:studentId ──────────────────────
describe('GET /api/analytics/student/:studentId', () => {
  it('returns student detail with percentiles, attendance and missing work', async () => {
    const rows = [
      ...sampleRows,
      matrixRow({ assessment_id: 'a2', assessment_name: 'Quiz 2', score: null, status: 'missing', weight_points: 50 }),
      matrixRow({
        student_id: 's2',
        student_name: 'Bob',
        assessment_id: 'a2',
        assessment_name: 'Quiz 2',
        score: 50,
        weight_points: 50,
      }),
    ];
    mockMatrixRows(rows); // matrix
    mockQueryResponse([
      { student_id: 's1', present_days: 48, total_days: 50, attendance_pct: '96.0' },
    ]); // attendance

    const res = await request(app)
      .get('/api/analytics/student/s1')
      .set(authHeader())
      .query({ termId: 't1' });

    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.studentName).toBe('Alice');
    expect(d.attendance.pct).toBe(96);
    expect(d.overall.avg).toBeCloseTo(56.7, 1); // Quiz 2 flagged missing -> counts as 0 (85*100 + 0*50)/150
    expect(d.classes).toHaveLength(1);
    expect(d.missingWork).toHaveLength(1);
    expect(d.missingWork[0].assessmentName).toBe('Quiz 2');
    expect(d.termTrajectory).toBeUndefined();
  });

  it('includes termTrajectory when compareTerm is provided', async () => {
    mockMatrixRows(sampleRows); // current matrix
    mockQueryResponse([]); // attendance
    mockMatrixRows([matrixRow({ term_id: 't0', score: 75 })]); // compare matrix

    const res = await request(app)
      .get('/api/analytics/student/s1')
      .set(authHeader())
      .query({ termId: 't1', compareTerm: 't0' });

    expect(res.status).toBe(200);
    expect(res.body.data.termTrajectory).toMatchObject({
      currentAvg: 85,
      compareAvg: 75,
      diff: 10,
    });
  });

  it('returns 400 when termId is missing', async () => {
    const res = await request(app).get('/api/analytics/student/s1').set(authHeader());
    expect(res.status).toBe(400);
  });

  it('404s for an unknown student', async () => {
    mockMatrixRows(sampleRows);
    mockQueryResponse([]);
    const res = await request(app)
      .get('/api/analytics/student/nope')
      .set(authHeader())
      .query({ termId: 't1' });
    expect(res.status).toBe(404);
  });

  it('returns 500 on database error', async () => {
    mockQueryError('DB down');
    mockQueryError('DB down');
    const res = await request(app)
      .get('/api/analytics/student/s1')
      .set(authHeader())
      .query({ termId: 't1' });
    expect(res.status).toBe(500);
  });
});

// ─── GET /api/analytics/snapshot ────────────────────────────────
describe('GET /api/analytics/snapshot', () => {
  it('returns the compact AI snapshot', async () => {
    mockMatrixRows(sampleRows); // matrix
    mockQueryResponse([]); // attendance

    const res = await request(app)
      .get('/api/analytics/snapshot')
      .set(authHeader())
      .query({ termId: 't1' });

    expect(res.status).toBe(200);
    expect(res.body.data.students).toHaveLength(2);
    expect(res.body.data.students[0]).toHaveProperty('overallAvg');
    expect(res.body.data.students[0]).toHaveProperty('missingCount');
  });

  it('returns 400 when termId is missing', async () => {
    const res = await request(app).get('/api/analytics/snapshot').set(authHeader());
    expect(res.status).toBe(400);
  });
});

// ─── GET /api/analytics/term-comparison ─────────────────────────
describe('GET /api/analytics/term-comparison', () => {
  const url = '/api/analytics/term-comparison'

  it('aligns a student across two terms with a delta', async () => {
    // Same student (s1) in Math Grade 5 across t1 (80) and t2 (90).
    mockMatrixRows([
      matrixRow({ class_id: 'c1', term_id: 't1', subject: 'Math', class_grade: '5', student_id: 's1', student_name: 'Alice', score: 80 }),
      matrixRow({ class_id: 'c2', term_id: 't2', subject: 'Math', class_grade: '5', student_id: 's1', student_name: 'Alice', assessment_id: 'a2', score: 90 }),
    ]) // all-terms matrix
    mockQueryResponse([
      { term_id: 't1', name: 'Term 1' },
      { term_id: 't2', name: 'Term 2' },
    ]) // terms

    const res = await request(app)
      .get(url)
      .set(authHeader())
      .query({ subject: 'Math', grade: '5' })

    expect(res.status).toBe(200)
    expect(res.body.data.terms).toHaveLength(2)
    expect(res.body.data.terms[0].termName).toBe('Term 1')
    expect(res.body.data.combined.avg).toBe(85)
    const alice = res.body.data.students.find((s) => s.studentName === 'Alice')
    expect(alice.byTerm.t1).toBe(80)
    expect(alice.byTerm.t2).toBe(90)
    expect(alice.delta).toBe(10)
  })

  it('returns 400 when subject or grade is missing', async () => {
    const res = await request(app).get(url).set(authHeader()).query({ subject: 'Math' })
    expect(res.status).toBe(400)
  })

  it('404s when no classes match', async () => {
    mockMatrixRows([matrixRow({ subject: 'Math', class_grade: '5' })])
    mockQueryResponse([{ term_id: 't1', name: 'Term 1' }])
    const res = await request(app).get(url).set(authHeader()).query({ subject: 'Science', grade: '9' })
    expect(res.status).toBe(404)
  })
})

// ─── POST /api/analytics/invalidate-cache ───────────────────────
describe('POST /api/analytics/invalidate-cache', () => {
  it('invalidates and returns success', async () => {
    const res = await request(app)
      .post('/api/analytics/invalidate-cache')
      .set(authHeader())
      .send({ termId: 't1' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
  });
});

// ─── GET /api/analytics/classes-health ──────────────────────────
describe('GET /api/analytics/classes-health', () => {
  const url = '/api/analytics/classes-health';

  // Class c1 (Math): two students, three assessments —
  //   a1 published, both scored; a2 unpublished, only s1 scored; a3 nobody scored.
  // Class c2 (Science): one student, one published scored assessment.
  const healthRows = [
    matrixRow({ assessment_id: 'a1', is_published: true, score: 85 }),
    matrixRow({ assessment_id: 'a2', assessment_name: 'Quiz 2', is_published: false, score: 70, assessment_date: '2025-10-08' }),
    matrixRow({ assessment_id: 'a3', assessment_name: 'Quiz 3', is_published: false, score: null, assessment_date: '2025-10-15' }),
    matrixRow({ student_id: 's2', student_name: 'Bob', assessment_id: 'a1', is_published: true, score: 65 }),
    matrixRow({ student_id: 's2', student_name: 'Bob', assessment_id: 'a2', assessment_name: 'Quiz 2', is_published: false, score: null, assessment_date: '2025-10-08' }),
    matrixRow({ student_id: 's2', student_name: 'Bob', assessment_id: 'a3', assessment_name: 'Quiz 3', is_published: false, score: null, assessment_date: '2025-10-15' }),
    matrixRow({ class_id: 'c2', subject: 'Science', assessment_id: 'a4', assessment_name: 'Lab 1', is_published: true, score: 90 }),
  ];

  it('gives admins every class with work-status roll-ups', async () => {
    mockMatrixRows(healthRows); // matrix

    const res = await request(app).get(url).set(authHeader()).query({ termId: 't1' });

    expect(res.status).toBe(200);
    expect(res.body.data.scope).toBe('school');
    expect(res.body.data.classes).toHaveLength(2);

    const math = res.body.data.classes.find((c) => c.classId === 'c1');
    expect(math).toMatchObject({
      subject: 'Math',
      grade: '5',
      studentCount: 2,
      assessmentCount: 3,
      ungradedAssessments: 1, // a3
      unpublishedGraded: 1, // a2
      missingCount: 0, // blank cells are "not yet graded", not missing
      notYetGradedCount: 3, // s1: a3; s2: a2 + a3
      lastGradedDate: '2025-10-08',
    });
    expect(math.classAvg).toBeCloseTo(71.3, 1); // (77.5 + 65) / 2
    expect(math.studentIds.sort()).toEqual(['s1', 's2']);

    const sci = res.body.data.classes.find((c) => c.classId === 'c2');
    expect(sci).toMatchObject({ studentCount: 1, ungradedAssessments: 0, unpublishedGraded: 0, missingCount: 0 });
  });

  it('limits teachers to the classes they own or co-teach', async () => {
    mockMatrixRows(healthRows); // matrix
    mockQueryResponse([{ class_id: 'c2' }]); // teacher's class ids

    const res = await request(app)
      .get(url)
      .set({ Authorization: `Bearer ${mockTeacherUser()}` })
      .query({ termId: 't1' });

    expect(res.status).toBe(200);
    expect(res.body.data.scope).toBe('mine');
    expect(res.body.data.classes.map((c) => c.classId)).toEqual(['c2']);
  });

  it("gives an admin only their own classes when asked (?scope=mine: an admin who also teaches)", async () => {
    mockMatrixRows(healthRows); // matrix
    mockQueryResponse([{ class_id: 'c1' }]); // their own class ids

    const res = await request(app)
      .get(url)
      .set({ Authorization: `Bearer ${mockAdminUser()}` })
      .query({ termId: 't1', scope: 'mine' });

    expect(res.status).toBe(200);
    expect(res.body.data.scope).toBe('mine');
    expect(res.body.data.classes.map((c) => c.classId)).toEqual(['c1']);
  });

  it('refuses parents', async () => {
    const res = await request(app)
      .get(url)
      .set({ Authorization: `Bearer ${mockParentUser()}` })
      .query({ termId: 't1' });
    expect(res.status).toBe(403);
  });

  it('returns 400 when termId is missing', async () => {
    const res = await request(app).get(url).set(authHeader());
    expect(res.status).toBe(400);
  });

  it('returns 500 on database error', async () => {
    mockQueryError(new Error('boom'));
    const res = await request(app).get(url).set(authHeader()).query({ termId: 't1' });
    expect(res.status).toBe(500);
  });
});

// ─── Students left out of a class's statistics ──────────────────
describe('students left out of class statistics', () => {
  // Alice 85, Bob 65, Cara 25 (left out of the whole class).
  const rows = [
    ...sampleRows,
    matrixRow({ student_id: 's3', student_name: 'Cara', score: 25, stats_left_out_class: true }),
  ];

  it('class detail: counted stats, the figure with everyone beside them, and Cara not ranked', async () => {
    mockMatrixRows(rows);

    const res = await request(app).get('/api/analytics/class/c1').set(authHeader()).query({ termId: 't1' });

    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.summary.stats).toMatchObject({ count: 2, avg: 75 });
    expect(d.summary).toMatchObject({ avgAll: 58.3, medianAll: 65, leftOutCount: 1 });
    expect(d.students.map((s) => [s.studentName, s.finalPct, s.rank, s.leftOut])).toEqual([
      ['Alice', 85, 1, false],
      ['Bob', 65, 2, false],
      ['Cara', 25, null, true],
    ]);
    expect(d.students[2].percentileInClass).toBeNull();
    expect(d.assessments[0]).toMatchObject({ avgAll: 58.3, leftOutCount: 1, completionRate: 1 });
    expect(d.assessments[0].stats.avg).toBe(75);
  });

  it('overview: the class row is counted, the subject and school figures count everyone', async () => {
    mockMatrixRows(rows);
    mockQueryResponse([{ term_id: 't1', name: 'Term 1', is_active: true }]);

    const res = await request(app).get('/api/analytics/overview').set(authHeader()).query({ termId: 't1' });

    expect(res.status).toBe(200);
    const math = res.body.data.bySubject[0];
    expect(math.classes[0]).toMatchObject({ classAvg: 75, classAvgAll: 58.3, leftOutCount: 1, studentCount: 3 });
    expect(math.stats.avg).toBe(58.3);
    expect(res.body.data.school.stats.avg).toBe(58.3);
  });

  it('classes health: counted average with the figure with everyone', async () => {
    mockMatrixRows(rows);

    const res = await request(app).get('/api/analytics/classes-health').set(authHeader()).query({ termId: 't1' });

    expect(res.status).toBe(200);
    expect(res.body.data.classes[0]).toMatchObject({ classAvg: 75, classMedian: 75, classAvgAll: 58.3, leftOutCount: 1 });
  });

  it("student detail: Cara's own grade, the counted class average, and not ranked", async () => {
    mockMatrixRows(rows); // matrix
    mockQueryResponse([]); // attendance

    const res = await request(app).get('/api/analytics/student/s3').set(authHeader()).query({ termId: 't1' });

    expect(res.status).toBe(200);
    expect(res.body.data.classes[0]).toMatchObject({
      finalPct: 25, classAvg: 75, classAvgAll: 58.3, percentileInClass: null, leftOut: true,
    });
    // The grade cohort counts everyone: Cara is below both classmates.
    expect(res.body.data.overall.percentileInGrade).toBe(0);
  });
});
