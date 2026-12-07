const mockSend = jest.fn().mockResolvedValue({ data: { id: 'email_1' } });
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));

const db = require('../../../config/database'); // mapped to the mock by jest.unit.config
const supabase = require('../../../config/supabaseClient'); // mapped to the mock
const { authenticatedRequest } = require('../../helpers/testApp');
const { mockParentUser, mockTeacherUser, mockAdminUser, mockStaffUser } = require('../../helpers/mockAuth');

const SCHOOL = 'ALHAADIACADEMY';
const ADMIN = '550e8400-e29b-41d4-a716-446655440000';
const TEACHER = '550e8400-e29b-41d4-a716-446655440001';
const PARENT = '550e8400-e29b-41d4-a716-446655440002';
const CLASS = '22222222-2222-4222-8222-222222222222';
const ANN = '44444444-4444-4444-8444-444444444444';
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '12121212-1212-4121-8121-121212121212';

const accessRow = (over = {}) => ({
  announcement_id: ANN, school: SCHOOL, school_year_id: 'y1', scope: 'class', class_id: CLASS, grade: null, title: 'Forms due Friday',
  body: 'Please return the form.', author_id: TEACHER, author_role: 'TEACHER', author_name: 'Teacher User',
  published_at: '2026-10-08T12:00:00Z', pinned_until: null, is_pinned: false, edited_at: null, deleted_at: null,
  created_at: '2026-10-08T12:00:00Z', class_subject: 'Math', class_grade: '6', attachment_count: 0,
  ack_requested: false, acked_at: null, student_count: 0, student_names_preview: [],
  is_author: true, is_guardian: true, is_class_teacher: true, ...over,
});

/**
 * A tiny in-memory "database": each test declares the rows a query fragment
 * returns, and every call is recorded so assertions can check what ran.
 */
function makeRouter(overrides = {}) {
  const calls = [];
  const defaults = {
    'AS is_class_teacher': [accessRow()],
    'INSERT INTO announcements': [{ announcement_id: ANN, published_at: '2026-10-08T12:00:00Z' }],
    'FROM classes cl WHERE cl.class_id = $1': [{ school: SCHOOL, subject: 'Math', grade: '6', allowed: true }],
    'AS allowed': [{ allowed: false }],
    'FROM announcement_attachments WHERE announcement_id = $1 ORDER BY': [],
    'AS sent,': [{ sent: 0, pending: 2, failed: 0, signup: 1, invite: 0 }],
    'AS state': [],
    'INSERT INTO announcement_reads': [{ read_at: '2026-10-08T12:30:00Z' }],
  };
  const table = [...Object.entries(overrides), ...Object.entries(defaults).filter(([k]) => !(k in overrides))];
  const impl = (sql, params) => {
    calls.push({ sql, params });
    for (const [frag, rows] of table) {
      if (sql.includes(frag)) return Promise.resolve({ rows: typeof rows === 'function' ? rows(params) : rows, rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  };
  db.query.mockImplementation((sql, params) => {
    if (sql.includes('FROM school_years')) return Promise.resolve({ rows: [{ school_year_id: 'y1', school: SCHOOL, is_active: true }] });
    return impl(sql, params);
  });
  db._mockClient.query.mockImplementation(impl);
  return { calls, ran: (frag) => calls.filter((c) => c.sql.includes(frag)) };
}

const post = (token) => authenticatedRequest('post', '/api/announcements', token);
// A real image: uploaded photos are decoded (re-review N2).
const { TINY_PNG: png } = require('../../helpers/imageFixtures');

describe('announcement controller', () => {
  beforeEach(() => { db._reset(); supabase._reset(); });

  describe('POST /', () => {
    it('teacher posts to a class they teach: inserts, enqueues with the 2-minute delay, 201', async () => {
      const r = makeRouter();
      const res = await post(mockTeacherUser()).field('scope', 'class').field('classId', CLASS).field('title', 'Forms due Friday').field('body', 'Please return the form.');
      expect(res.status).toBe(201);
      const [ins] = r.ran('INSERT INTO announcements');
      expect(ins.params).toEqual([SCHOOL, 'y1', 'class', CLASS, null, 'Forms due Friday', 'Please return the form.', TEACHER, 'TEACHER', null, false, true]);
      expect(r.ran('INSERT INTO announcement_email_jobs')[0].params).toEqual([ANN, '2 minutes']);
      expect(res.body.data.scopeLabel).toBe('Gr 6 Math');
      expect(res.body.data.canEdit).toBe(true);
    });

    it('sendEmail=false stores the flag and queues nothing; only an explicit no turns email off', async () => {
      let r = makeRouter();
      let res = await post(mockTeacherUser()).field('scope', 'class').field('classId', CLASS).field('title', 't').field('body', 'b').field('sendEmail', 'false');
      expect(res.status).toBe(201);
      expect(r.ran('INSERT INTO announcements')[0].params[11]).toBe(false);
      expect(r.ran('INSERT INTO announcement_email_jobs')).toHaveLength(0);
      expect(res.body.data.sendEmail).toBe(false);
      for (const value of ['true', '1', 'yes']) {
        r = makeRouter();
        res = await post(mockTeacherUser()).field('scope', 'class').field('classId', CLASS).field('title', 't').field('body', 'b').field('sendEmail', value);
        expect(r.ran('INSERT INTO announcements')[0].params[11]).toBe(true);
        expect(r.ran('INSERT INTO announcement_email_jobs')).toHaveLength(1);
      }
    });

    it('teacher cannot post to a class they do not teach (403) or another school (404)', async () => {
      makeRouter({ 'FROM classes cl WHERE cl.class_id = $1': [{ school: SCHOOL, allowed: false }] });
      expect((await post(mockTeacherUser()).field('scope', 'class').field('classId', CLASS).field('title', 't').field('body', 'b')).status).toBe(403);
      makeRouter({ 'FROM classes cl WHERE cl.class_id = $1': [{ school: 'PLAYGROUND', allowed: true }] });
      expect((await post(mockTeacherUser()).field('scope', 'class').field('classId', CLASS).field('title', 't').field('body', 'b')).status).toBe(404);
    });

    it('grade: homeroom teacher allowed, other teacher 403, admin allowed without the check', async () => {
      let r = makeRouter({ 'AS allowed': [{ allowed: true }] });
      expect((await post(mockTeacherUser()).field('scope', 'grade').field('grade', '6').field('title', 't').field('body', 'b')).status).toBe(201);
      expect(r.ran('AS allowed')[0].params).toEqual(['6', TEACHER, SCHOOL, 'y1']);
      makeRouter({ 'AS allowed': [{ allowed: false }] });
      expect((await post(mockTeacherUser()).field('scope', 'grade').field('grade', '6').field('title', 't').field('body', 'b')).status).toBe(403);
      r = makeRouter();
      expect((await post(mockAdminUser()).field('scope', 'grade').field('grade', '6').field('title', 't').field('body', 'b')).status).toBe(201);
      expect(r.ran('AS allowed')).toHaveLength(0);
    });

    it('school scope is admin only; STAFF role cannot post; parents 403', async () => {
      makeRouter();
      expect((await post(mockTeacherUser()).field('scope', 'school').field('title', 't').field('body', 'b')).status).toBe(403);
      expect((await post(mockStaffUser()).field('scope', 'school').field('title', 't').field('body', 'b')).status).toBe(403);
      expect((await post(mockParentUser()).field('scope', 'school').field('title', 't').field('body', 'b')).status).toBe(403);
      expect((await post(mockAdminUser()).field('scope', 'school').field('title', 't').field('body', 'b')).status).toBe(201);
    });

    it('validates title, body, scope and pin date', async () => {
      makeRouter();
      expect((await post(mockAdminUser()).field('scope', 'school').field('title', '  ').field('body', 'b')).status).toBe(400);
      expect((await post(mockAdminUser()).field('scope', 'school').field('title', 'x'.repeat(121)).field('body', 'b')).status).toBe(400);
      expect((await post(mockAdminUser()).field('scope', 'school').field('title', 't').field('body', '')).status).toBe(400);
      expect((await post(mockAdminUser()).field('scope', 'bogus').field('title', 't').field('body', 'b')).status).toBe(400);
      expect((await post(mockAdminUser()).field('scope', 'school').field('title', 't').field('body', 'b').field('pinnedUntil', '2020-01-01')).status).toBe(400);
      expect((await post(mockAdminUser()).field('scope', 'school').field('title', 't').field('body', 'b').field('pinnedUntil', 'next week')).status).toBe(400);
    });

    it('uploads files before COMMIT under the announcements prefix and rolls back on a storage failure', async () => {
      const r = makeRouter();
      let res = await post(mockAdminUser()).field('scope', 'school').field('title', 't').field('body', 'b').attach('files', png, { filename: 'a.png', contentType: 'image/png' });
      expect(res.status).toBe(201);
      const uploadPath = supabase._mockStorage.upload.mock.calls[0][0];
      expect(uploadPath).toMatch(new RegExp(`^${SCHOOL}/announcements/${ANN}/[0-9a-f-]+\\.png$`));
      expect(r.ran('INSERT INTO announcement_attachments')).toHaveLength(1);

      supabase._mockStorage.upload.mockResolvedValueOnce({ data: null, error: { message: 'bucket down' } });
      res = await post(mockAdminUser()).field('scope', 'school').field('title', 't').field('body', 'b').attach('files', png, { filename: 'a.png', contentType: 'image/png' });
      expect(res.status).toBe(500);
      expect(db._mockClient.query).toHaveBeenCalledWith('ROLLBACK');
    });
  });

  describe('custom audiences', () => {
    const pickable = (in_school, pickable) => ({ 'AS pickable': [{ in_school, pickable }] });
    const customPost = (who, extra = (r) => r) => extra(post(who).field('scope', 'custom').field('title', 'Reading group').field('body', 'Starts Monday'));

    it('inserts the picked students inside the transaction, stores the ack flag, enqueues after commit', async () => {
      const r = makeRouter(pickable(2, 2));
      const res = await customPost(mockTeacherUser(), (q) => q.field('studentIds', S1).field('studentIds', S2).field('ackRequested', '1'));
      expect(res.status).toBe(201);
      expect(r.ran('AS pickable')[0].params).toEqual([[S1, S2], SCHOOL, 'y1', TEACHER, 'TEACHER']);
      expect(r.ran('INSERT INTO announcements')[0].params).toEqual([SCHOOL, 'y1', 'custom', null, null, 'Reading group', 'Starts Monday', TEACHER, 'TEACHER', null, true, true]);
      expect(r.ran('INSERT INTO announcement_students')[0].params).toEqual([ANN, [S1, S2]]);
      // Rows are written by the transaction client, before COMMIT, so the enqueue sees them.
      const order = db._mockClient.query.mock.calls.map((c) => (typeof c[0] === 'string' ? c[0].slice(0, 32) : ''));
      expect(order.findIndex((x) => x.startsWith('INSERT INTO announcement_students') || x.includes('announcement_students'))).toBeLessThan(order.indexOf('COMMIT'));
      expect(r.ran('INSERT INTO announcement_email_jobs')[0].params).toEqual([ANN, '2 minutes']);
      expect(res.body.data).toMatchObject({ scope: 'custom', scopeLabel: 'Selected families', ackRequested: true, studentCount: 2 });
    });

    it('accepts a JSON array string and dedupes repeated or upper-cased ids', async () => {
      const r = makeRouter(pickable(2, 2));
      const res = await customPost(mockAdminUser(), (q) => q.field('studentIds', JSON.stringify([S1, S1.toUpperCase(), S2])));
      expect(res.status).toBe(201);
      expect(r.ran('INSERT INTO announcement_students')[0].params).toEqual([ANN, [S1, S2]]);
    });

    it('rejects an empty list, more than 500 ids and malformed ids before touching the database', async () => {
      const r = makeRouter(pickable(0, 0));
      expect((await customPost(mockTeacherUser())).status).toBe(400);
      expect((await customPost(mockTeacherUser(), (q) => q.field('studentIds', 'nope'))).status).toBe(400);
      const many = Array.from({ length: 501 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      expect((await customPost(mockTeacherUser(), (q) => q.field('studentIds', JSON.stringify(many)))).status).toBe(400);
      expect(r.ran('AS pickable')).toHaveLength(0);
      expect(r.ran('INSERT INTO announcements')).toHaveLength(0);
    });

    it('a student outside the school/year is 404; a student the teacher does not teach is 403; admins only need the school check', async () => {
      makeRouter(pickable(1, 1));
      expect((await customPost(mockTeacherUser(), (q) => q.field('studentIds', S1).field('studentIds', S2))).status).toBe(404);
      makeRouter(pickable(2, 1));
      expect((await customPost(mockTeacherUser(), (q) => q.field('studentIds', S1).field('studentIds', S2))).status).toBe(403);
      const r = makeRouter(pickable(2, 2));
      expect((await customPost(mockAdminUser(), (q) => q.field('studentIds', S1).field('studentIds', S2))).status).toBe(201);
      expect(r.ran('AS pickable')[0].params[4]).toBe('ADMIN');
    });

    it('update: a new selection re-enqueues (only new addresses get jobs) and cancels jobs outside the audience; the ack flag is editable', async () => {
      const r = makeRouter({
        'AS is_class_teacher': [accessRow({ scope: 'custom', class_id: null, class_subject: null, class_grade: null, student_count: 2 })],
        ...pickable(2, 2),
        'UPDATE announcements SET title': [{ edited_at: null }],
      });
      const res = await authenticatedRequest('patch', `/api/announcements/${ANN}`, mockTeacherUser())
        .field('studentIds', S1).field('studentIds', S2).field('ackRequested', 'true');
      expect(res.status).toBe(200);
      // The selection is checked against the post's own year (accessRow has school_year_id 'y1'), not the browser's.
      expect(r.ran('AS pickable')[0].params).toEqual([[S1, S2], SCHOOL, 'y1', TEACHER, 'TEACHER']);
      expect(r.ran('UPDATE announcements SET title')[0].params).toEqual([ANN, 'Forms due Friday', 'Please return the form.', null, true]);
      // Cancel-outside-audience runs before the re-enqueue, each in its own guard.
      const order = r.calls.map((c) => c.sql);
      expect(order.findIndex((x) => x.includes("last_error = 'removed from audience'"))).toBeLessThan(order.findIndex((x) => x.includes('INSERT INTO announcement_email_jobs')));
      expect(r.ran('INSERT INTO announcement_students')[0].params).toEqual([ANN, [S1, S2]]);
      expect(r.ran('DELETE FROM announcement_students')[0].params).toEqual([ANN, [S1, S2]]);
      expect(r.ran('INSERT INTO announcement_email_jobs')[0].params).toEqual([ANN, '2 minutes']);
      expect(r.ran("last_error = 'removed from audience'")[0].params).toEqual([ANN]);
      expect(res.body.data.ackRequested).toBe(true);
    });

    it('update: a post made without email is not emailed when its selection changes', async () => {
      const r = makeRouter({
        'AS is_class_teacher': [accessRow({ scope: 'custom', class_id: null, send_email: false })],
        ...pickable(2, 2),
        'UPDATE announcements SET title': [{ edited_at: null }],
      });
      const res = await authenticatedRequest('patch', `/api/announcements/${ANN}`, mockTeacherUser()).field('studentIds', S1).field('studentIds', S2);
      expect(res.status).toBe(200);
      expect(res.body.data.sendEmail).toBe(false);
      expect(r.ran('INSERT INTO announcement_email_jobs')).toHaveLength(0);
    });

    it('update rejects an untaught student (403) and studentIds on a non-custom post (400); a plain edit never re-enqueues', async () => {
      makeRouter({ 'AS is_class_teacher': [accessRow({ scope: 'custom', class_id: null })], ...pickable(2, 1) });
      expect((await authenticatedRequest('patch', `/api/announcements/${ANN}`, mockTeacherUser()).field('studentIds', S1).field('studentIds', S2)).status).toBe(403);
      let r = makeRouter();
      expect((await authenticatedRequest('patch', `/api/announcements/${ANN}`, mockTeacherUser()).field('studentIds', S1)).status).toBe(400);
      r = makeRouter({ 'UPDATE announcements SET title': [{ edited_at: 'x' }] });
      expect((await authenticatedRequest('patch', `/api/announcements/${ANN}`, mockTeacherUser()).field('title', 'Typo')).status).toBe(200);
      expect(r.ran('INSERT INTO announcement_email_jobs')).toHaveLength(0);
      expect(r.ran("last_error = 'removed from audience'")).toHaveLength(0);
    });

    it('preview via POST carries the ids as the array parameter; GET keeps working for the other scopes', async () => {
      const r = makeRouter({ ...pickable(2, 2), 'AS guardians_with_account': [{ students: 2, guardians_with_account: 3, guardians_invite_pending: 0, guardians_email_only: 1, students_without_email: [] }] });
      const res = await authenticatedRequest('post', '/api/announcements/preview', mockTeacherUser()).send({ scope: 'custom', studentIds: [S1, S2] });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ students: 2, guardiansWithAccount: 3, guardiansInvitePending: 0, guardiansEmailOnly: 1, studentsWithoutEmail: [], studentsWithAccount: 0 });
      expect(r.ran('AS guardians_with_account')[0].params).toEqual([SCHOOL, 'custom', null, null, 'y1', [S1, S2]]);
      const get = await authenticatedRequest('get', `/api/announcements/preview?scope=class&classId=${CLASS}`, mockTeacherUser());
      expect(get.status).toBe(200);
      expect(r.ran('AS guardians_with_account')[1].params).toEqual([SCHOOL, 'class', CLASS, null, 'y1', null]);
    });

    it('GET /students returns the pickable roster; GET /targets says canCustom and who replies land with', async () => {
      const r = makeRouter({
        'AS has_email': [{ student_id: S1, name: 'Amina Test', grade: '6', classes: [{ classId: CLASS, subject: 'Math' }], guardian_names: ['Layla Test'], has_email: true }],
        'AS student_count\n    FROM classes cl': [{ class_id: CLASS, subject: 'Math', grade: '6', student_count: 22 }],
        'HAVING $3': [],
        'FROM schools': [{ school_code: SCHOOL, name: 'Al Haadi Academy', email_sending_domain: 'alhaadiacademy.ca', email_reply_to: ['majida@example.org', 'office@example.org'], email: 'info@example.org' }],
        'LOWER(email) = ANY($2::text[])': [{ email: 'majida@example.org', name: 'Majida Test' }],
      });
      const students = await authenticatedRequest('get', '/api/announcements/students', mockTeacherUser());
      expect(students.status).toBe(200);
      expect(students.body.data).toEqual([{ studentId: S1, name: 'Amina Test', grade: '6', classes: [{ classId: CLASS, subject: 'Math' }], guardianNames: ['Layla Test'], hasEmail: true }]);
      // No active term in this router: no term filter ($5/$6 null).
      expect(r.ran('AS has_email')[0].params).toEqual([TEACHER, SCHOOL, 'TEACHER', 'y1', null, null]);
      expect((await authenticatedRequest('get', '/api/announcements/students', mockParentUser())).status).toBe(403);

      const targets = await authenticatedRequest('get', '/api/announcements/targets', mockTeacherUser());
      expect(targets.body.data.canCustom).toBe(true);
      expect(targets.body.data.sender).toEqual({
        from: 'messages@alhaadiacademy.ca',
        replyTo: [{ email: 'majida@example.org', name: 'Majida Test' }, { email: 'office@example.org', name: null }, { email: 'info@example.org', name: null }],
        includesAuthor: true,
        canEdit: false,
      });
      const admin = await authenticatedRequest('get', '/api/announcements/targets', mockAdminUser());
      expect(admin.body.data.sender).toMatchObject({ includesAuthor: false, canEdit: true });
      // An admin who also teaches is in Reply-To, like a teacher.
      require('../../helpers/mockAccess').setRow(ADMIN, { also_teaches: true });
      const teachingAdmin = await authenticatedRequest('get', '/api/announcements/targets', mockAdminUser());
      expect(teachingAdmin.body.data.sender).toMatchObject({ includesAuthor: true, canEdit: true });
    });
  });

  describe('POST/DELETE /:id/ack', () => {
    it('a guardian in the audience acks (and is marked read); undo deletes the row', async () => {
      const r = makeRouter({
        'AS is_class_teacher': [accessRow({ ack_requested: true, is_guardian: true, is_author: false, is_class_teacher: false })],
        'INSERT INTO announcement_acks': [{ acked_at: '2026-10-10T12:00:00Z' }],
      });
      let res = await authenticatedRequest('post', `/api/announcements/${ANN}/ack`, mockParentUser());
      expect(res.status).toBe(200);
      expect(res.body.data.ackedAt).toBe('2026-10-10T12:00:00Z');
      expect(r.ran('INSERT INTO announcement_reads')[0].params).toEqual([ANN, PARENT]);
      expect(r.ran('INSERT INTO announcement_acks')[0].params).toEqual([ANN, PARENT]);
      res = await authenticatedRequest('delete', `/api/announcements/${ANN}/ack`, mockParentUser());
      expect(res.status).toBe(200);
      expect(res.body.data.ackedAt).toBeNull();
      expect(r.ran('DELETE FROM announcement_acks')[0].params).toEqual([ANN, PARENT]);
    });

    it('guardian in any role may ack; non-guardians 403; not requested 409', async () => {
      // A teacher-parent who does not teach the class: no staff view, but the guardian link lets them ack.
      makeRouter({ 'AS is_class_teacher': [accessRow({ ack_requested: true, is_guardian: true, is_author: false, is_class_teacher: false })], 'INSERT INTO announcement_acks': [{ acked_at: 'x' }] });
      expect((await authenticatedRequest('get', `/api/announcements/${ANN}`, mockTeacherUser())).status).toBe(403);
      expect((await authenticatedRequest('post', `/api/announcements/${ANN}/ack`, mockTeacherUser())).status).toBe(200);
      expect((await authenticatedRequest('delete', `/api/announcements/${ANN}/ack`, mockTeacherUser())).status).toBe(200);
      makeRouter({ 'AS is_class_teacher': [accessRow({ ack_requested: true, is_guardian: false })] });
      expect((await authenticatedRequest('post', `/api/announcements/${ANN}/ack`, mockAdminUser())).status).toBe(403);
      makeRouter({ 'AS is_class_teacher': [accessRow({ ack_requested: false, is_guardian: true, is_author: false, is_class_teacher: false })] });
      const res = await authenticatedRequest('post', `/api/announcements/${ANN}/ack`, mockParentUser());
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('ACK_NOT_REQUESTED');
    });

    it('list items and the detail carry the ack state and counts', async () => {
      makeRouter({
        'AS student_seen_count\n    FROM announcements a': [{ student_audience_count: 3, student_seen_count: 2 }],
        'AS ack_count': [{ ...accessRow({ is_author: false }), read: true, audience_count: 2, seen_count: 1, ack_count: 1, acked_at: '2026-10-10T12:00:00Z', children: [] }],
        'AS state': [{ user_id: PARENT, name: 'Layla Test', relation: 'Mother', student_names: ['Amina Test'], read_at: '2026-10-10T11:00:00Z', acked_at: '2026-10-10T12:00:00Z', state: 'seen' }],
        'AS is_class_teacher': [accessRow({ ack_requested: true, acked_at: null })],
        'FROM announcement_students x JOIN students s': [{ student_id: S1, name: 'Amina Test', grade: '6' }],
      });
      const list = await authenticatedRequest('get', '/api/announcements', mockTeacherUser());
      expect(list.body.data[0]).toMatchObject({ ackCount: 1, acked: true, ackedAt: '2026-10-10T12:00:00Z' });
      const detail = await authenticatedRequest('get', `/api/announcements/${ANN}`, mockTeacherUser());
      expect(detail.body.data).toMatchObject({ ackRequested: true, acked: false, ackCount: 1 });
      expect(detail.body.data).toMatchObject({ studentAudienceCount: 3, studentSeenCount: 2 });
      expect(detail.body.data.receipts.seen[0].ackedAt).toBe('2026-10-10T12:00:00Z');
      expect(detail.body.data.students).toBeUndefined(); // class scope: no hand-picked list
    });
  });

  describe('POST /preview-email', () => {
    beforeEach(() => mockSend.mockClear());

    it('emails the author one copy as a parent would get it; nothing is posted', async () => {
      const r = makeRouter({ 'FROM schools': [{ school_code: SCHOOL, name: 'Al Haadi Academy', email_sending_domain: 'alhaadiacademy.ca', email_reply_to: ['office@example.org'], email: 'info@example.org' }] });
      const res = await authenticatedRequest('post', '/api/announcements/preview-email', mockTeacherUser())
        .send({ scope: 'class', classId: CLASS, title: 'Forms due Friday', body: 'Please return the form.', attachmentCount: 1 });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ sentTo: ['teacher@test.com'] });

      expect(mockSend).toHaveBeenCalledTimes(1);
      const msg = mockSend.mock.calls[0][0];
      expect(msg.to).toEqual(['teacher@test.com']);
      // A preview goes to staff, so replies stay with the office list; the author is NOT prepended here.
      expect(msg.replyTo).toEqual(['office@example.org', 'info@example.org']);
      expect(msg.subject).toBe('[Preview] Gr 6 Math: Forms due Friday');
      expect(msg.html).toContain('Please return the form.');
      expect(msg.html).toContain('1 attachment');
      expect(msg.html).toContain('Gr 6 Math');

      expect(r.ran('INSERT INTO announcements')).toHaveLength(0);
      expect(r.ran('INSERT INTO announcement_email_jobs')).toHaveLength(0);
    });

    it('validates like a real post and keeps the scope rules', async () => {
      makeRouter();
      const t = mockTeacherUser();
      expect((await authenticatedRequest('post', '/api/announcements/preview-email', t).send({ scope: 'class', classId: CLASS, title: '', body: 'x' })).status).toBe(400);
      expect((await authenticatedRequest('post', '/api/announcements/preview-email', t).send({ scope: 'school', title: 'T', body: 'x' })).status).toBe(403);
      expect((await authenticatedRequest('post', '/api/announcements/preview-email', mockParentUser()).send({ scope: 'class', classId: CLASS, title: 'T', body: 'x' })).status).toBe(403);
      makeRouter({ 'FROM classes cl WHERE cl.class_id = $1': [{ school: SCHOOL, subject: 'Math', grade: '6', allowed: false }] });
      expect((await authenticatedRequest('post', '/api/announcements/preview-email', t).send({ scope: 'class', classId: CLASS, title: 'T', body: 'x' })).status).toBe(403);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('POST /preview-email to others', () => {
    beforeEach(() => mockSend.mockClear());
    const body = { scope: 'class', classId: CLASS, title: 'Forms due Friday', body: 'Please return the form.' };

    it('sends one copy per address, de-duplicated and lower-cased, and reports who got it', async () => {
      makeRouter();
      const res = await authenticatedRequest('post', '/api/announcements/preview-email', mockTeacherUser())
        .send({ ...body, to: [' Principal@Example.com ', 'vp@example.com', 'principal@example.com'] });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ sentTo: ['principal@example.com', 'vp@example.com'] });
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend.mock.calls.map((c) => c[0].to)).toEqual([['principal@example.com'], ['vp@example.com']]);
      expect(mockSend.mock.calls[0][0].subject).toBe('[Preview] Gr 6 Math: Forms due Friday');
    });

    it('an empty list means the author; more than 5 or a malformed address is refused before anything is sent', async () => {
      makeRouter();
      const t = mockTeacherUser();
      let res = await authenticatedRequest('post', '/api/announcements/preview-email', t).send({ ...body, to: [] });
      expect(res.body.data).toEqual({ sentTo: ['teacher@test.com'] });
      mockSend.mockClear();
      res = await authenticatedRequest('post', '/api/announcements/preview-email', t).send({ ...body, to: ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com', 'f@example.com'] });
      expect(res.status).toBe(400);
      res = await authenticatedRequest('post', '/api/announcements/preview-email', t).send({ ...body, to: ['not an email'] });
      expect(res.status).toBe(400);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('GET /:id, PATCH, DELETE, read', () => {
    it('returns the item with signed attachments and staff receipts; parents get no receipts', async () => {
      makeRouter({
        'FROM announcement_attachments WHERE announcement_id = $1 ORDER BY': [{ attachment_id: 'at1', announcement_id: ANN, file_path: 'p/a.pdf', file_name: 'a.pdf', mime_type: 'application/pdf', size_bytes: 10 }],
        'AS state': [{ user_id: PARENT, name: 'Layla Test', relation: 'Mother', student_names: ['Amina Test'], read_at: null, state: 'emailed' }],
      });
      let res = await authenticatedRequest('get', `/api/announcements/${ANN}`, mockTeacherUser());
      expect(res.status).toBe(200);
      expect(res.body.data.attachments[0].url).toBe('https://mock-signed-url.com/p/a.pdf');
      expect(res.body.data.receipts.notYet[0].state).toBe('emailed');
      expect(res.body.data.emails.signup).toBe(1);
      makeRouter({ 'AS is_class_teacher': [accessRow({ is_author: false, is_class_teacher: false })] });
      res = await authenticatedRequest('get', `/api/announcements/${ANN}`, mockParentUser());
      expect(res.status).toBe(200);
      expect(res.body.data.receipts).toBeUndefined();
      expect(res.body.data.canEdit).toBe(false);
    });

    it('PATCH: author edits title/body/pin, removes an attachment, adds a file; a non-author teacher is refused', async () => {
      const r = makeRouter({
        'RETURNING file_path': [{ file_path: 'p/old.pdf' }],
        'UPDATE announcements SET title': [{ edited_at: '2026-10-08T12:10:00Z' }],
      });
      let res = await authenticatedRequest('patch', `/api/announcements/${ANN}`, mockTeacherUser())
        .field('title', 'Forms due Monday').field('body', 'Changed').field('pinnedUntil', '2099-01-01').field('removeAttachmentIds', 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1');
      expect(res.status).toBe(200);
      expect(r.ran('UPDATE announcements SET title')[0].params).toEqual([ANN, 'Forms due Monday', 'Changed', '2099-01-01', false]);
      expect(supabase._mockStorage.remove).toHaveBeenCalledWith(['p/old.pdf']);
      expect(r.ran('INSERT INTO announcement_email_jobs')).toHaveLength(0);
      makeRouter({ 'AS is_class_teacher': [accessRow({ is_author: false, is_class_teacher: true })] });
      res = await authenticatedRequest('patch', `/api/announcements/${ANN}`, mockTeacherUser()).field('title', 'x');
      expect(res.status).toBe(403);
    });

    it('PATCH keeps an unchanged (even expired) pin, but refuses a new date in the past', async () => {
      const r = makeRouter({ 'AS is_class_teacher': [accessRow({ pinned_until: '2020-01-01' })], 'UPDATE announcements SET title': [{ edited_at: '2026-10-08T12:10:00Z' }] });
      let res = await authenticatedRequest('patch', `/api/announcements/${ANN}`, mockTeacherUser()).field('title', 'Typo fixed').field('pinnedUntil', '2020-01-01');
      expect(res.status).toBe(200);
      expect(r.ran('UPDATE announcements SET title')[0].params[3]).toBe('2020-01-01');
      res = await authenticatedRequest('patch', `/api/announcements/${ANN}`, mockTeacherUser()).field('title', 'Typo fixed').field('pinnedUntil', '2021-01-01');
      expect(res.status).toBe(400);
    });

    it('DELETE soft-deletes, cancels pending jobs, removes objects; admin may delete anyone’s', async () => {
      const r = makeRouter({
        'AS is_class_teacher': [accessRow({ is_author: false })],
        'SELECT file_path FROM announcement_attachments': [{ file_path: 'p/a.pdf' }],
        'SET deleted_at = NOW()': [{ deleted_at: '2026-10-08T13:00:00Z' }],
      });
      const res = await authenticatedRequest('delete', `/api/announcements/${ANN}`, mockAdminUser());
      expect(res.status).toBe(200);
      expect(r.ran("SET status = 'skipped', last_error = 'announcement removed'")[0].params).toEqual([ANN]);
      expect(supabase._mockStorage.remove).toHaveBeenCalledWith(['p/a.pdf']);
      expect(r.ran('SET deleted_at = NOW()')[0].params).toEqual([ANN, ADMIN]);
    });

    it('POST /:id/read upserts the caller’s read row', async () => {
      const r = makeRouter({ 'AS is_class_teacher': [accessRow({ is_author: false, is_class_teacher: false, is_guardian: true })] });
      const res = await authenticatedRequest('post', `/api/announcements/${ANN}/read`, mockParentUser());
      expect(res.status).toBe(200);
      expect(r.ran('INSERT INTO announcement_reads')[0].params).toEqual([ANN, PARENT]);
    });

    it('POST /:id/emails/retry is admin only', async () => {
      const r = makeRouter({ "SET status = 'pending', attempts = 0": [{ job_id: 'j1' }, { job_id: 'j2' }] });
      expect((await authenticatedRequest('post', `/api/announcements/${ANN}/emails/retry`, mockTeacherUser())).status).toBe(403);
      const res = await authenticatedRequest('post', `/api/announcements/${ANN}/emails/retry`, mockAdminUser());
      expect(res.body.data.requeued).toBe(2);
      expect(r.ran("SET status = 'pending', attempts = 0")[0].params).toEqual([ANN]);
    });
  });

  describe('GET /, /targets, /preview', () => {
    it('lists with role, year and filters; staff items carry seen/audience, parent items carry children', async () => {
      const r = makeRouter({ 'AS children': [{ ...accessRow(), read: false, audience_count: 22, seen_count: 14, children: [{ studentId: 's1', name: 'Amina Test' }] }] });
      let res = await authenticatedRequest('get', `/api/announcements?classId=${CLASS}&mine=1&q=forms`, mockTeacherUser());
      expect(res.status).toBe(200);
      expect(r.ran('AS children')[0].params).toEqual([TEACHER, SCHOOL, 'TEACHER', 'y1', CLASS, null, null, null, true, false, 'forms', null, 100]);
      expect(res.body.data[0]).toMatchObject({ seenCount: 14, audienceCount: 22, read: false, isPinned: false, studentAudienceCount: 0, studentSeenCount: 0, sendEmail: true });
      expect(res.body.data[0].children).toBeUndefined();
      res = await authenticatedRequest('get', '/api/announcements?studentId=11111111-1111-4111-8111-111111111111', mockParentUser());
      expect(res.body.data[0].children).toEqual([{ studentId: 's1', name: 'Amina Test' }]);
      expect(res.body.data[0].seenCount).toBeUndefined();
      expect((await authenticatedRequest('get', '/api/announcements?classId=nope', mockParentUser())).status).toBe(400);
    });

    it('targets: a teacher gets their classes and homeroom grades, canSchool false; admin canSchool true', async () => {
      makeRouter({
        'AS student_count\n    FROM classes cl': [{ class_id: CLASS, subject: 'Math', grade: '6', student_count: 22 }],
        'GROUP BY s.grade': [{ grade: '6', student_count: 48 }],
      });
      let res = await authenticatedRequest('get', '/api/announcements/targets', mockTeacherUser());
      expect(res.body.data).toMatchObject({ classes: [{ classId: CLASS, subject: 'Math', grade: '6', studentCount: 22 }], grades: [{ grade: '6', studentCount: 48 }], canSchool: false, canCustom: true });
      // No school row in this router: the platform address, no reply-to list.
      expect(res.body.data.sender).toMatchObject({ replyTo: [], includesAuthor: true, canEdit: false });
      expect(res.body.data.sender.from).toMatch(/^messages@/);
      res = await authenticatedRequest('get', '/api/announcements/targets', mockAdminUser());
      expect(res.body.data.canSchool).toBe(true);
      expect((await authenticatedRequest('get', '/api/announcements/targets', mockParentUser())).status).toBe(403);
    });

    it('targets and the pickable roster only offer current-term classes', async () => {
      const r = makeRouter({
        'is_active = TRUE': [{ term_id: 'term-1', name: 'Term 1' }],
        'AS student_count\n    FROM classes cl': [{ class_id: CLASS, subject: 'Math', grade: '6', student_count: 22 }],
        'AS has_email': [],
      });
      await authenticatedRequest('get', '/api/announcements/targets', mockTeacherUser());
      expect(r.ran('AS student_count\n    FROM classes cl')[0].params).toEqual([TEACHER, SCHOOL, 'TEACHER', 'y1', 'term-1', 'Term 1']);
      await authenticatedRequest('get', '/api/announcements/students', mockTeacherUser());
      expect(r.ran('AS has_email')[0].params).toEqual([TEACHER, SCHOOL, 'TEACHER', 'y1', 'term-1', 'Term 1']);
    });

    it('preview: counts for an allowed scope, 403 otherwise', async () => {
      const r = makeRouter({ 'AS students_without_email': [{ students: 22, guardians_with_account: 38, guardians_invite_pending: 1, guardians_email_only: 4, students_without_email: [{ studentId: 's9', name: 'Zayd Test' }], students_with_account: 17 }] });
      const res = await authenticatedRequest('get', `/api/announcements/preview?scope=class&classId=${CLASS}`, mockTeacherUser());
      expect(res.body.data).toEqual({ students: 22, guardiansWithAccount: 38, guardiansInvitePending: 1, guardiansEmailOnly: 4, studentsWithoutEmail: [{ studentId: 's9', name: 'Zayd Test' }], studentsWithAccount: 17 });
      expect(r.ran('AS students_without_email')[0].params).toEqual([SCHOOL, 'class', CLASS, null, 'y1', null]);
      expect((await authenticatedRequest('get', '/api/announcements/preview?scope=school', mockTeacherUser())).status).toBe(403);
    });
  });
});
