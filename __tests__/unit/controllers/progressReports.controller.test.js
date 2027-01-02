jest.mock('puppeteer', () => ({
  launch: jest.fn().mockResolvedValue({
    newPage: jest.fn().mockResolvedValue({
      setJavaScriptEnabled: jest.fn(),
      setRequestInterception: jest.fn(),
      on: jest.fn(),
      setContent: jest.fn(),
      pdf: jest.fn().mockResolvedValue(Buffer.from('fake-pdf')),
      close: jest.fn(),
    }),
    close: jest.fn(),
  }),
}));

const request = require('supertest');
const { getApp } = require('../../helpers/testApp');
const { mockAdminUser, TEST_SCHOOL } = require('../../helpers/mockAuth');
const { mockQueryResponse, mockQueryError } = require('../../helpers/mockDb');

// RBAC: class feedback routes look the class up first (requireGradebookAccess);
// the counts cover every id a test names.
const mockGradebookGuard = () => require('../../helpers/mockDb').mockQueryResponse([{
  class_id: '11111111-1111-4111-8111-111111111111', school: 'ALHAADIACADEMY', teacher_id: require('../../helpers/mockAuth').TEST_TEACHER_USER_ID,
  is_co_teacher: false, classes_found: 99, assessments_found: 99,
}]);

const {
  buildProgressReportFeedbackRow,
  buildProgressReportRow,
  buildStudentRow,
} = require('../../helpers/factories');

const app = getApp();

describe('Progress Reports Controller', () => {
  // ─── GET /api/progress-reports/feedback/student/:studentId/class/:classId ──
  describe('GET /feedback/student/:studentId/class/:classId', () => {
    it('should return feedback for a student in a class', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      const row = buildProgressReportFeedbackRow();
      mockQueryResponse([{ term: row.term }]); // resolveClassTerm
      mockQueryResponse([row]);                // getProgressReportFeedback

      const res = await request(app)
        .get(`/api/progress-reports/feedback/student/${row.student_id}/class/${row.class_id}`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data).not.toBeNull();
      expect(res.body.data.studentId).toBe(row.student_id);
      expect(res.body.data.coreStandards).toBe(row.core_standards);
    });

    it('should return null data when feedback not found', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      mockQueryResponse([{ term: 'Term 1' }]); // resolveClassTerm
      mockQueryResponse([]);                    // no feedback

      const res = await request(app)
        .get('/api/progress-reports/feedback/student/sid/class/cid')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toBeNull();
    });

    it('derives the term from the class (no term param needed)', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      const row = buildProgressReportFeedbackRow();
      mockQueryResponse([{ term: row.term }]); // resolveClassTerm
      mockQueryResponse([row]);                // getProgressReportFeedback

      const res = await request(app)
        .get(`/api/progress-reports/feedback/student/${row.student_id}/class/${row.class_id}`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
    });

    it('should return 500 on database error', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      mockQueryError('DB failure');

      const res = await request(app)
        .get('/api/progress-reports/feedback/student/sid/class/cid')
        .set('Authorization', `Bearer ${token}`)
        .query({ term: 'Term 1' });

      expect(res.status).toBe(500);
      expect(res.body.status).toBe('error');
    });
  });

  // ─── POST /api/progress-reports/feedback/student/:studentId/class/:classId ─
  describe('POST /feedback/student/:studentId/class/:classId', () => {
    it('should upsert feedback successfully (term derived from class)', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      const row = buildProgressReportFeedbackRow();
      mockQueryResponse([{ term: row.term }]); // resolveClassTerm
      mockQueryResponse([row]);                // upsert

      const res = await request(app)
        .post(`/api/progress-reports/feedback/student/${row.student_id}/class/${row.class_id}`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          term: 'Term 2 2025-2026', // ignored — class term wins
          coreStandards: 'Meeting expectations',
          workHabit: 'Good',
          behavior: 'Excellent',
          comment: 'Great work',
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.message).toBe('Progress report feedback saved successfully');
    });

    it('should return 500 on database error', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      mockQueryError('DB failure');

      const res = await request(app)
        .post('/api/progress-reports/feedback/student/sid/class/cid')
        .set('Authorization', `Bearer ${token}`)
        .send({ term: 'Term 1', coreStandards: 'Good' });

      expect(res.status).toBe(500);
    });
  });

  // ─── GET /api/progress-reports/feedback/student/:studentId ─────
  describe('GET /feedback/student/:studentId', () => {
    it('should return all feedback for a student', async () => {
      const token = mockAdminUser();
      const rows = [
        buildProgressReportFeedbackRow({ subject: 'Math' }),
        buildProgressReportFeedbackRow({ subject: 'Science' }),
      ];
      mockQueryResponse(rows);

      const res = await request(app)
        .get('/api/progress-reports/feedback/student/some-student-id')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data).toHaveLength(2);
    });

    it('should return 500 on database error', async () => {
      const token = mockAdminUser();
      mockQueryError('DB failure');

      const res = await request(app)
        .get('/api/progress-reports/feedback/student/sid')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(500);
    });
  });

  // ─── GET /api/progress-reports/feedback/class/:classId ─────────
  describe('GET /feedback/class/:classId', () => {
    it('should return all feedback for a class (term derived from class)', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      const rows = [buildProgressReportFeedbackRow()];
      mockQueryResponse([{ term: 'Term 1' }]); // resolveClassTerm
      mockQueryResponse(rows);                  // getClassProgressReportFeedback

      const res = await request(app)
        .get('/api/progress-reports/feedback/class/some-class-id')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(Array.isArray(res.body.data)).toBe(true);
    });

    it('should return 500 on database error', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      mockQueryError('DB failure');

      const res = await request(app)
        .get('/api/progress-reports/feedback/class/cid')
        .set('Authorization', `Bearer ${token}`)
        .query({ term: 'Term 1' });

      expect(res.status).toBe(500);
    });
  });

  // ─── DELETE /api/progress-reports/feedback/student/:studentId/class/:classId
  describe('DELETE /feedback/student/:studentId/class/:classId', () => {
    it('should delete feedback successfully', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      mockQueryResponse([], 1); // rowCount=1

      const res = await request(app)
        .delete('/api/progress-reports/feedback/student/sid/class/cid')
        .set('Authorization', `Bearer ${token}`)
        .query({ term: 'Term 1' });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
    });

    it('should return 404 when feedback not found', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      mockQueryResponse([], 0); // rowCount=0

      const res = await request(app)
        .delete('/api/progress-reports/feedback/student/sid/class/cid')
        .set('Authorization', `Bearer ${token}`)
        .query({ term: 'Term 1' });

      expect(res.status).toBe(404);
      expect(res.body.status).toBe('error');
    });

    it('should return 500 on database error', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      mockQueryError('DB failure');

      const res = await request(app)
        .delete('/api/progress-reports/feedback/student/sid/class/cid')
        .set('Authorization', `Bearer ${token}`)
        .query({ term: 'Term 1' });

      expect(res.status).toBe(500);
    });
  });

  // ─── POST /api/progress-reports/feedback/bulk ──────────────────
  describe('POST /feedback/bulk', () => {
    const url = '/api/progress-reports/feedback/bulk';

    it('should bulk upsert feedback in a transaction (term derived from class)', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      const db = require('../../__mocks__/config/database');

      // resolveClassTerm (once per distinct class: c1)
      db.query.mockResolvedValueOnce({ rows: [{ term: 'Term 1' }] });
      // BEGIN
      db.query.mockResolvedValueOnce({});
      // Two upsert queries
      db.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });
      db.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });
      // COMMIT
      db.query.mockResolvedValueOnce({});

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({
          feedbackEntries: [
            { studentId: 's1', classId: 'c1', term: 'Term 2', coreStandards: 'Good' },
            { studentId: 's2', classId: 'c1', workHabit: 'Excellent' },
          ],
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.updated).toBe(2);
    });

    it('should return 400 when feedbackEntries is empty', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({ feedbackEntries: [] });

      expect(res.status).toBe(400);
    });

    it('should return 400 when entries have validation errors', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({
          feedbackEntries: [{ classId: 'c1', term: 'Term 1' }], // missing studentId
        });

      expect(res.status).toBe(400);
      expect(res.body.data.errors).toHaveLength(1);
    });

    it('should rollback transaction on failure', async () => {
      mockGradebookGuard();
      const token = mockAdminUser();
      const db = require('../../__mocks__/config/database');

      db.query.mockResolvedValueOnce({ rows: [{ term: 'Term 1' }] }); // resolveClassTerm
      db.query.mockResolvedValueOnce({}); // BEGIN
      db.query.mockRejectedValueOnce(new Error('DB failure'));
      db.query.mockResolvedValueOnce({}); // ROLLBACK

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({
          feedbackEntries: [{ studentId: 's1', classId: 'c1' }],
        });

      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ─── POST /api/progress-reports/reports ────────────────────────
  describe('POST /reports', () => {
    const url = '/api/progress-reports/reports';

    it('should create a progress report record', async () => {
      const token = mockAdminUser();
      const row = buildProgressReportRow();
      mockQueryResponse([row]);

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({
          studentId: row.student_id,
          term: row.term,
          studentName: row.student_name,
          grade: row.grade,
          filePath: row.file_path,
          school: row.school,
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
    });

    it('should return 400 when studentId is missing', async () => {
      const token = mockAdminUser();

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({ term: 'Term 1' });

      expect(res.status).toBe(400);
    });

    it('should return 400 when term is missing', async () => {
      // The route first checks the student is in the caller's school.
      require('../../helpers/mockDb').mockQueryResponse([{ student_id: 'sid', school: 'ALHAADIACADEMY', taught: true }]);
      const token = mockAdminUser();

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({ studentId: 'sid' });

      expect(res.status).toBe(400);
    });
  });

  // ─── GET /api/progress-reports/reports/student/:studentId ──────
  describe('GET /reports/student/:studentId', () => {
    it('should return progress reports for a student', async () => {
      const token = mockAdminUser();
      const rows = [buildProgressReportRow()];
      mockQueryResponse(rows);

      const res = await request(app)
        .get('/api/progress-reports/reports/student/some-id')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data).toHaveLength(1);
    });
  });

  // ─── GET /api/progress-reports/reports/term/:term/school/:school
  describe('GET /reports/term/:term/school/:school', () => {
    it('should return progress reports by term and school', async () => {
      const token = mockAdminUser();
      const rows = [buildProgressReportRow()];
      mockQueryResponse(rows);

      const res = await request(app)
        .get(`/api/progress-reports/reports/term/Term%201/school/${TEST_SCHOOL}`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
    });
  });

  // ─── POST /api/progress-reports/generate ───────────────────────
  describe('POST /generate', () => {
    const url = '/api/progress-reports/generate';

    it('should return 400 when studentId is missing', async () => {
      const token = mockAdminUser();

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({ term: 'Term 1' });

      expect(res.status).toBe(400);
      expect(res.body.status).toBe('error');
    });

    it('should return 400 when term is missing', async () => {
      // The route first checks the student is in the caller's school.
      require('../../helpers/mockDb').mockQueryResponse([{ student_id: 'sid', school: 'ALHAADIACADEMY', taught: true }]);
      const token = mockAdminUser();

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({ studentId: 'sid' });

      expect(res.status).toBe(400);
    });
  });

  // A student with no classes in the term is a skip the caller is told
  // about, not a server fault: a warning, never an error (errors feed the
  // Observe alerts).
  describe('a student with no classes in the term', () => {
    const logger = require('../../../logger');
    const notEnrolled = () => {
      const { mockQueryResponse: q } = require('../../helpers/mockDb');
      q([{ grade: '5' }]); // not in high school
      q([buildStudentRow({ student_id: 's1', grade: '5', homeroom_teacher_id: null })]); // the student
      q([]); // homeroom teacher
      q([{ term_id: 't1', name: 'Term 1' }]); // the term
      q([]); // classes in the term: none
    };

    it('POST /generate answers 422 with the reason', async () => {
      const warn = jest.spyOn(logger, 'warn');
      const error = jest.spyOn(logger, 'error');
      require('../../helpers/mockDb').mockQueryResponse([{ student_id: 's1', school: 'ALHAADIACADEMY', taught: true }]);
      notEnrolled();
      const res = await request(app).post('/api/progress-reports/generate').set('Authorization', `Bearer ${mockAdminUser()}`).send({ studentId: 's1', term: 'Term 1' });
      expect(res.status).toBe(422);
      expect(res.body.message).toBe('Student not enrolled in any classes for Term 1');
      expect(warn).toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    });

    it('POST /generate/bulk lists it as failed and only warns', async () => {
      const warn = jest.spyOn(logger, 'warn');
      const error = jest.spyOn(logger, 'error');
      require('../../helpers/mockDb').mockQueryResponse([{ student_id: 's1', school: 'ALHAADIACADEMY', taught: true }]);
      notEnrolled();
      const res = await request(app).post('/api/progress-reports/generate/bulk').set('Authorization', `Bearer ${mockAdminUser()}`).send({ studentIds: ['s1'], term: 'Term 1' });
      expect(res.status).toBe(200);
      expect(res.body.failed).toEqual([{ studentId: 's1', error: 'Student not enrolled in any classes for Term 1' }]);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ studentId: 's1' }), expect.stringContaining('Skipped'));
      expect(error).not.toHaveBeenCalled();
    });
  });

  // ─── POST /api/progress-reports/generate/bulk ──────────────────
  describe('POST /generate/bulk', () => {
    const url = '/api/progress-reports/generate/bulk';

    it('should return 400 when studentIds is not an array', async () => {
      const token = mockAdminUser();

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({ studentIds: 'not-array', term: 'Term 1' });

      expect(res.status).toBe(400);
    });

    it('should return 400 when term is missing', async () => {
      // The route first checks the student is in the caller's school.
      require('../../helpers/mockDb').mockQueryResponse([{ student_id: 's1', school: 'ALHAADIACADEMY', taught: true }]);
      const token = mockAdminUser();

      const res = await request(app)
        .post(url)
        .set('Authorization', `Bearer ${token}`)
        .send({ studentIds: ['s1'] });

      expect(res.status).toBe(400);
    });
  });

  // ─── DELETE /api/progress-reports/delete ───────────────────────
  describe('DELETE /delete', () => {
    const url = '/api/progress-reports/delete';

    it('should delete a progress report', async () => {
      const token = mockAdminUser();
      // supabase remove already mocked to succeed
      mockQueryResponse([], 1); // db DELETE

      const res = await request(app)
        .delete(url)
        .set('Authorization', `Bearer ${token}`)
        .query({ filePath: 'ALHAADIACADEMY/test.pdf' });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
    });

    it('should return 400 when filePath is missing', async () => {
      const token = mockAdminUser();

      const res = await request(app)
        .delete(url)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(400);
    });

    it('should return 500 when supabase delete fails', async () => {
      const token = mockAdminUser();
      const supabase = require('../../__mocks__/config/supabaseClient');
      supabase._mockStorage.remove.mockResolvedValueOnce({
        data: null,
        error: { message: 'Storage error' },
      });

      const res = await request(app)
        .delete(url)
        .set('Authorization', `Bearer ${token}`)
        .query({ filePath: 'ALHAADIACADEMY/path.pdf' });

      expect(res.status).toBe(500);
    });
  });

  // ─── GET /api/progress-reports/signed-url ──────────────────────
  describe('GET /signed-url', () => {
    const url = '/api/progress-reports/signed-url';

    it('should return a signed URL', async () => {
      const token = mockAdminUser();
      mockQueryResponse([{ ok: 1 }]); // ownership: path is a report row of the admin's school

      const res = await request(app)
        .get(url)
        .set('Authorization', `Bearer ${token}`)
        .query({ path: 'ALHAADIACADEMY/test.pdf' });

      expect(res.status).toBe(200);
      expect(res.body.url).toBe('https://mock-signed-url.com');
    });

    it('should return 400 when path is missing', async () => {
      const token = mockAdminUser();

      const res = await request(app)
        .get(url)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(400);
    });
  });
});
