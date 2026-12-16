// A Student View worked out on a real Postgres: who qualifies and with what
// average, and that reading every class in one query gives exactly the rows
// the per-class query gives (the evaluator used to run that one per class).

jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({}) } })),
}));

const { getTestPool } = require('../setup/setupTestDB');
const q = require('../../../queries/studentView.queries');
const { evaluateView } = require('../../../services/studentViewEvaluator');

const SCHOOL = 'ALHAADIACADEMY';
const TEACHER_ID = '550e8400-e29b-41d4-a716-446655440000';

let pool;
let yearId;
let termOne;
let termTwo;
const classIds = {};
const studentIds = {};

beforeAll(() => { pool = getTestPool(); });

beforeEach(async () => {
  await pool.query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, 'teacher.sv@example.test', 'Teacher SV', '!', 'Test', 'Teacher', $2, 'ADMIN', true, true) ON CONFLICT DO NOTHING`,
    [TEACHER_ID, SCHOOL],
  );
  yearId = (await pool.query(`SELECT school_year_id FROM school_years WHERE school = $1 AND is_active`, [SCHOOL])).rows[0].school_year_id;
  const term = async (name, start, end, active) => (await pool.query(
    `INSERT INTO terms (school, name, start_date, end_date, academic_year, is_active, school_year_id)
     VALUES ($1, $2, $3, $4, '2025-2026', $5, $6) RETURNING term_id`,
    [SCHOOL, name, start, end, active, yearId],
  )).rows[0].term_id;
  termOne = await term('Term 1', '2025-09-01', '2026-01-31', true);
  termTwo = await term('Term 2', '2026-02-01', '2026-06-30', false);

  const student = async (name, grade) => (await pool.query(
    `INSERT INTO students (name, school, grade, school_year_id) VALUES ($1, $2, $3, $4) RETURNING student_id`,
    [name, SCHOOL, grade, yearId],
  )).rows[0].student_id;
  studentIds.high = await student('Hana High', '5');
  studentIds.mid = await student('Musa Middle', '5');
  studentIds.low = await student('Layla Low', '5');
  studentIds.kinder = await student('Kareem Kinder', 'SK');

  // Each class: one assessment out of 100, worth everything.
  const klass = async (key, subject, grade, termId, termName, scores) => {
    const classId = (await pool.query(
      `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, term_id, term_name, school_year_id)
       VALUES ($1, $2, $3, 'T', $4, $5, $6, $7) RETURNING class_id`,
      [SCHOOL, grade, subject, TEACHER_ID, termId, termName, yearId],
    )).rows[0].class_id;
    classIds[key] = classId;
    const assessmentId = (await pool.query(
      `INSERT INTO assessments (class_id, name, weight_points, max_score) VALUES ($1, 'Unit test', 100, 100) RETURNING assessment_id`,
      [classId],
    )).rows[0].assessment_id;
    for (const [who, score] of Object.entries(scores)) {
      await pool.query(`INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)`, [classId, studentIds[who]]);
      if (score !== null) {
        await pool.query(
          `INSERT INTO student_assessments (student_id, assessment_id, score, status) VALUES ($1, $2, $3, 'graded')`,
          [studentIds[who], assessmentId, score],
        );
      }
    }
  };
  await klass('math1', 'Math', '5', termOne, 'Term 1', { high: 96, mid: 88, low: 60 });
  await klass('science1', 'Science', '5', termOne, 'Term 1', { high: 92, mid: 80, low: null });
  await klass('math2', 'Math', '5', termTwo, 'Term 2', { high: 90, mid: 95, low: 70 });
  // Kindergarten classes never count.
  await klass('sk1', 'Math', 'SK', termOne, 'Term 1', { kinder: 100 });
});

const view = (criteria) => ({ view_id: 'v', school: SCHOOL, name: 'View', description: '', criteria });
const names = (students) => students.map((s) => s.studentName).sort();

describe('evaluateView', () => {
  it('finds who is at or above the bar in the active term, with their average', async () => {
    const students = await evaluateView(view({ termScope: 'active', thresholdPercent: 85, aggregationMode: 'overall_avg' }));
    expect(names(students)).toEqual(['Hana High']);
    expect(students[0].displayMetric).toBeCloseTo(94, 5);
    expect(students[0].grade).toBe('5');

    // A lower bar lets the middle student in: (88 + 80) / 2.
    const lower = await evaluateView(view({ termScope: 'active', thresholdPercent: 84, aggregationMode: 'overall_avg' }));
    expect(names(lower)).toEqual(['Hana High', 'Musa Middle']);
    expect(lower.find((s) => s.studentName === 'Musa Middle').displayMetric).toBeCloseTo(84, 5);
  });

  it('reads several terms and keeps to the subjects asked for', async () => {
    const both = await evaluateView(view({
      termScope: 'every_listed', termIds: [termOne, termTwo], thresholdPercent: 85, aggregationMode: 'overall_avg', subjects: ['Math'],
    }));
    // Math only: Hana 96 and 90, Musa 88 and 95; Layla 60 and 70.
    expect(names(both)).toEqual(['Hana High', 'Musa Middle']);
  });

  it('answers nobody for a school with no classes in the term', async () => {
    await pool.query(`DELETE FROM classes WHERE school = $1`, [SCHOOL]);
    expect(await evaluateView(view({ termScope: 'active', thresholdPercent: 50, aggregationMode: 'overall_avg' }))).toEqual([]);
  });
});

describe('one read for every class', () => {
  it('gives exactly the rows the per-class query gives', async () => {
    const ids = [classIds.math1, classIds.science1, classIds.math2, classIds.sk1];
    const { rows: together } = await pool.query(q.selectScoresForClasses, [ids]);
    const key = (r) => [r.student_id, r.assessment_id, r.score, r.status, r.is_excluded, r.is_modified, r.student_name, r.student_grade, r.weight_points, r.max_score].join('|');
    for (const classId of ids) {
      const { rows: alone } = await pool.query(q.selectScoresForClass, [classId]);
      const fromTogether = together.filter((r) => r.class_id === classId);
      expect(fromTogether.map(key).sort()).toEqual(alone.map(key).sort());
      expect(alone.length).toBeGreaterThan(0);
    }
    expect(together).toHaveLength(ids.reduce((n, id) => n + together.filter((r) => r.class_id === id).length, 0));
  });
});
