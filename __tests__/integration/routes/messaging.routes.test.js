jest.mock('resend', () => ({
  Resend: jest.fn(() => ({
    emails: { send: jest.fn().mockResolvedValue({}) },
  })),
}));

const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { TINY_PNG } = require('../../helpers/imageFixtures');
const { deliverQueuedEmails, outboxRows } = require('../../helpers/emailOutbox');
const { getResend } = require('../../../utils/emailUtils');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440000';
const TEACHER_ID = '550e8400-e29b-41d4-a716-446655440001';
const CO_TEACHER_ID = '550e8400-e29b-41d4-a716-446655440003';
const MOM_ID = '550e8400-e29b-41d4-a716-446655440002';
const DAD_ID = '550e8400-e29b-41d4-a716-446655440004';
const STRANGER_ID = '550e8400-e29b-41d4-a716-446655440005';

const asTeacher = { userId: TEACHER_ID, username: 'Teacher One', email: 'teacher@example.com', role: 'TEACHER' };
const asCoTeacher = { userId: CO_TEACHER_ID, username: 'Teacher Two', email: 'co@example.com', role: 'TEACHER' };
const asMom = { userId: MOM_ID, username: 'Mom Test', email: 'mom@example.com', role: 'PARENT' };
const asDad = { userId: DAD_ID, username: 'Dad Test', email: 'dad@example.com', role: 'PARENT' };
const asStranger = { userId: STRANGER_ID, username: 'Other Parent', email: 'other@example.com', role: 'PARENT' };
const HOMEROOM_ID = '550e8400-e29b-41d4-a716-446655440006';
const asHomeroom = { userId: HOMEROOM_ID, username: 'Sana Rahman', email: 'homeroom@example.com', role: 'TEACHER' };
const PRINCIPAL_ID = '550e8400-e29b-41d4-a716-446655440007';
const asPrincipal = { userId: PRINCIPAL_ID, username: 'Pat Principal', email: 'principal@example.com', role: 'ADMIN' };

describe('Integration: Messaging routes', () => {
  let pool;
  let yearId, classId, studentId, publishedId, draftId;

  beforeAll(() => { getApp(); pool = getTestPool(); });

  const user = (id, email, username, role) => pool.query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, $2, $3, 'hashed', $4, $5, 'ALHAADIACADEMY', $6, true, true)`,
    [id, email, username, username.split(' ')[0], username.split(' ')[1], role],
  );

  beforeEach(async () => {
    const y = await pool.query(`SELECT school_year_id FROM school_years WHERE school = 'ALHAADIACADEMY' AND is_active LIMIT 1`);
    yearId = y.rows[0].school_year_id;

    await user(ADMIN_ID, 'admin@example.com', 'Admin User', 'ADMIN');
    await user(TEACHER_ID, 'teacher@example.com', 'Teacher One', 'TEACHER');
    await user(CO_TEACHER_ID, 'co@example.com', 'Teacher Two', 'TEACHER');
    await user(MOM_ID, 'mom@example.com', 'Mom Test', 'PARENT');
    await user(DAD_ID, 'dad@example.com', 'Dad Test', 'PARENT');
    await user(STRANGER_ID, 'other@example.com', 'Other Parent', 'PARENT');
    await user(HOMEROOM_ID, 'homeroom@example.com', 'Sana Rahman', 'TEACHER');
    await user(PRINCIPAL_ID, 'principal@example.com', 'Pat Principal', 'ADMIN');
    await pool.query(`UPDATE users SET staff_title = 'Principal' WHERE user_id = $1`, [PRINCIPAL_ID]);

    const c = await pool.query(
      `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id)
       VALUES ('ALHAADIACADEMY', '6', 'Math', 'Teacher One', $1, $2) RETURNING class_id`, [TEACHER_ID, yearId]);
    classId = c.rows[0].class_id;
    await pool.query(`INSERT INTO class_teachers (class_id, teacher_id) VALUES ($1, $2)`, [classId, CO_TEACHER_ID]);

    const s = await pool.query(
      `INSERT INTO students (name, grade, school, school_year_id, homeroom_teacher_id) VALUES ('Amina Test', '6', 'ALHAADIACADEMY', $1, $2) RETURNING student_id`, [yearId, HOMEROOM_ID]);
    studentId = s.rows[0].student_id;
    await pool.query(`INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)`, [classId, studentId]);
    await pool.query(
      `INSERT INTO parent_students (student_id, parent_id, parent_name, parent_email, relation, school) VALUES
       ($1, $2, 'Mom Test', 'mom@example.com', 'Mother', 'ALHAADIACADEMY'),
       ($1, $3, 'Dad Test', 'dad@example.com', 'Father', 'ALHAADIACADEMY')`, [studentId, MOM_ID, DAD_ID]);

    const a = await pool.query(
      `INSERT INTO assessments (class_id, name, max_score, weight_points, is_published, published_at) VALUES
       ($1, 'Unit 3 Quiz', 20, 10, TRUE, NOW()),
       ($1, 'Draft Test', 30, 15, FALSE, NULL)
       RETURNING assessment_id, name`, [classId]);
    publishedId = a.rows.find((r) => r.name === 'Unit 3 Quiz').assessment_id;
    draftId = a.rows.find((r) => r.name === 'Draft Test').assessment_id;
    await pool.query(`INSERT INTO student_assessments (student_id, assessment_id, score) VALUES ($1, $2, 14)`, [studentId, publishedId]);
  });

  const start = (who, assessmentId, body = 'Hello') =>
    authenticatedRequest('post', '/api/messaging/conversations', who)
      .field('studentId', studentId).field('classId', classId).field('assessmentId', assessmentId).field('body', body);

  it('a guardian starts a thread; both guardians and both teachers see it, strangers do not', async () => {
    const res = await start(asMom, publishedId, 'Can we talk about the quiz?');
    expect(res.status).toBe(201);
    const id = res.body.data.conversation.conversationId;
    expect(res.body.data.context).toMatchObject({ score: 14, maxScore: 20, pct: 70, isPublished: true });
    expect(res.body.data.participants.map((p) => p.userId).sort()).toEqual([MOM_ID, DAD_ID, TEACHER_ID, CO_TEACHER_ID].sort());

    for (const who of [asMom, asDad, asTeacher, asCoTeacher]) {
      const list = await authenticatedRequest('get', '/api/messaging/conversations', who);
      expect(list.status).toBe(200);
      expect(list.body.data.map((c) => c.conversationId)).toEqual([id]);
    }
    const teacherList = await authenticatedRequest('get', '/api/messaging/conversations', asTeacher);
    expect(teacherList.body.data[0]).toMatchObject({ needsReply: true, unreadCount: 1, studentName: 'Amina Test', title: 'Unit 3 Quiz' });

    expect((await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asStranger)).status).toBe(403);
    expect((await authenticatedRequest('get', '/api/messaging/conversations', asStranger)).body.data).toEqual([]);
  });

  it('avatars ride along: sender on each message, participants, and the lead teacher on the list and thread', async () => {
    const teacherAvatar = { style: 'long', skin: 0, bg: 2 };
    const momAvatar = { style: 'hijab', skin: 3, bg: 6 };
    await pool.query(`UPDATE users SET avatar = $2::jsonb WHERE user_id = $1`, [TEACHER_ID, JSON.stringify(teacherAvatar)]);
    await pool.query(`UPDATE users SET avatar = $2::jsonb WHERE user_id = $1`, [MOM_ID, JSON.stringify(momAvatar)]);

    const created = await start(asMom, publishedId, 'Can we talk about the quiz?');
    const id = created.body.data.conversation.conversationId;
    await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asTeacher).field('body', 'Sure');

    const thread = await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asDad);
    expect(thread.status).toBe(200);
    const byId = Object.fromEntries(thread.body.data.participants.map((p) => [p.userId, p.avatar]));
    expect(byId).toEqual({ [MOM_ID]: momAvatar, [DAD_ID]: null, [TEACHER_ID]: teacherAvatar, [CO_TEACHER_ID]: null });
    const senders = thread.body.data.messages.filter((m) => m.kind === 'message').map((m) => [m.senderName, m.senderAvatar]);
    expect(senders).toEqual([['Mom Test', momAvatar], ['Teacher One', teacherAvatar]]);
    expect(thread.body.data.conversation.leadTeacherAvatar).toEqual(teacherAvatar);

    const list = await authenticatedRequest('get', '/api/messaging/conversations', asDad);
    expect(list.body.data[0]).toMatchObject({ leadTeacherName: 'Teacher One', leadTeacherAvatar: teacherAvatar });
  });

  it("uploaded photos ride along too: each sender's, each participant's and the lead teacher's", async () => {
    await pool.query(`UPDATE users SET photo_path = 'ALHAADIACADEMY/t1/p.png' WHERE user_id = $1`, [TEACHER_ID]);
    await pool.query(`UPDATE users SET photo_path = 'ALHAADIACADEMY/mom/p.png' WHERE user_id = $1`, [MOM_ID]);
    const url = (path) => `https://mock-signed-url.com/${path}`;

    const created = await start(asMom, publishedId, 'Can we talk about the quiz?');
    const id = created.body.data.conversation.conversationId;
    await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asTeacher).field('body', 'Sure');

    const thread = await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asDad);
    expect(thread.status).toBe(200);
    const byId = Object.fromEntries(thread.body.data.participants.map((p) => [p.userId, p.photoUrl]));
    expect(byId).toEqual({
      [MOM_ID]: url('ALHAADIACADEMY/mom/p.png'), [DAD_ID]: null, [TEACHER_ID]: url('ALHAADIACADEMY/t1/p.png'), [CO_TEACHER_ID]: null,
    });
    const senders = thread.body.data.messages.filter((m) => m.kind === 'message').map((m) => [m.senderName, m.senderPhotoUrl]);
    expect(senders).toEqual([['Mom Test', url('ALHAADIACADEMY/mom/p.png')], ['Teacher One', url('ALHAADIACADEMY/t1/p.png')]]);
    expect(thread.body.data.conversation.leadTeacherPhotoUrl).toBe(url('ALHAADIACADEMY/t1/p.png'));

    const list = await authenticatedRequest('get', '/api/messaging/conversations', asDad);
    expect(list.body.data[0]).toMatchObject({ leadTeacherName: 'Teacher One', leadTeacherPhotoUrl: url('ALHAADIACADEMY/t1/p.png') });
  });

  it("a student's photo shows to staff only while the school has student photos on", async () => {
    const LOGIN_ID = '550e8400-e29b-41d4-a716-446655440099';
    await user(LOGIN_ID, 'amina.student@example.com', 'Amina Test', 'STUDENT');
    await pool.query(`UPDATE users SET photo_path = 'ALHAADIACADEMY/amina/p.png' WHERE user_id = $1`, [LOGIN_ID]);
    await pool.query(`INSERT INTO student_account_links (user_id, student_id, school_year_id) VALUES ($1, $2, $3)`, [LOGIN_ID, studentId, yearId]);
    const general = await authenticatedRequest('post', '/api/messaging/conversations', asTeacher)
      .field('studentId', studentId).field('teacherId', TEACHER_ID).field('title', 'Checking in').field('body', 'Hello');
    expect(general.status).toBe(201);
    const id = general.body.data.conversation.conversationId;

    const off = await authenticatedRequest('get', '/api/messaging/conversations', asTeacher);
    expect(off.body.data.find((c) => c.conversationId === id).studentPhotoUrl).toBeNull();
    expect((await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asTeacher)).body.data.student.studentPhotoUrl).toBeNull();

    await pool.query(`INSERT INTO school_classroom_settings (school, enabled, student_photos) VALUES ('ALHAADIACADEMY', TRUE, TRUE)`);
    const on = await authenticatedRequest('get', '/api/messaging/conversations', asTeacher);
    expect(on.body.data.find((c) => c.conversationId === id).studentPhotoUrl).toBe('https://mock-signed-url.com/ALHAADIACADEMY/amina/p.png');
    const thread = await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asTeacher);
    expect(thread.body.data.student.studentPhotoUrl).toBe('https://mock-signed-url.com/ALHAADIACADEMY/amina/p.png');
  });

  it('queues one email job per other participant and reading cancels your own', async () => {
    const created = await start(asMom, publishedId);
    const id = created.body.data.conversation.conversationId;
    let jobs = await pool.query(`SELECT recipient_id, status FROM message_email_jobs WHERE conversation_id = $1 ORDER BY recipient_id`, [id]);
    expect(jobs.rows.filter((j) => j.status === 'pending').map((j) => j.recipient_id).sort()).toEqual([DAD_ID, TEACHER_ID, CO_TEACHER_ID].sort());

    // Dad opens the thread before the window elapses: his job is cancelled.
    expect((await authenticatedRequest('post', `/api/messaging/conversations/${id}/read`, asDad)).status).toBe(200);
    jobs = await pool.query(`SELECT status FROM message_email_jobs WHERE conversation_id = $1 AND recipient_id = $2`, [id, DAD_ID]);
    expect(jobs.rows[0].status).toBe('skipped');

    // Teacher replies: mom and dad get (new) pending jobs, teacher's own is cancelled.
    const reply = await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asTeacher).field('body', 'Sure, Friday works');
    expect(reply.status).toBe(201);
    expect(reply.body.data.messages).toHaveLength(2);
    jobs = await pool.query(`SELECT recipient_id FROM message_email_jobs WHERE conversation_id = $1 AND status = 'pending'`, [id]);
    expect(jobs.rows.map((j) => j.recipient_id).sort()).toEqual([MOM_ID, DAD_ID, CO_TEACHER_ID].sort());

    const unread = await authenticatedRequest('get', '/api/messaging/conversations/unread-count', asDad);
    expect(unread.body.data).toEqual({ unreadConversations: 1, unreadMessages: 1, needsReply: 1, attentionConversations: 1, unreadAnnouncements: 0 });
  });

  it('an admin who teaches: a teacher to the family, and "My threads" is exactly what the badge counts', async () => {
    // The principal (titled) also teaches Amina Science.
    await pool.query(`UPDATE users SET also_teaches = TRUE WHERE user_id = $1`, [PRINCIPAL_ID]);
    const sci = await pool.query(
      `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id)
       VALUES ('ALHAADIACADEMY', '6', 'Science', 'Pat Principal', $1, $2) RETURNING class_id`, [PRINCIPAL_ID, yearId]);
    await pool.query(`INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)`, [sci.rows[0].class_id, studentId]);

    // Listed by what they teach the child, not as the school office.
    const targets = await authenticatedRequest('get', `/api/messaging/conversations/targets?studentId=${studentId}`, asMom);
    const principal = targets.body.data.teachers.find((t) => t.userId === PRINCIPAL_ID);
    expect(principal).toMatchObject({ via: 'Science', role: 'ADMIN', office: false });
    expect(targets.body.data.teachers.find((t) => t.userId === HOMEROOM_ID)).toMatchObject({ office: false });

    const toPrincipal = await authenticatedRequest('post', '/api/messaging/conversations', asMom)
      .field('studentId', studentId).field('teacherId', PRINCIPAL_ID).field('title', 'Science project').field('body', 'A question');
    expect(toPrincipal.status).toBe(201);
    const mine = toPrincipal.body.data.conversation.conversationId;
    const others = (await start(asMom, publishedId, 'About the quiz')).body.data.conversation.conversationId;

    const ids = async (query) =>
      (await authenticatedRequest('get', `/api/messaging/conversations${query}`, asPrincipal)).body.data.map((c) => c.conversationId).sort();
    expect(await ids('')).toEqual([mine, others].sort()); // whole school, as before
    expect(await ids('?scope=mine')).toEqual([mine]);

    const badge = await authenticatedRequest('get', '/api/messaging/conversations/unread-count', asPrincipal);
    expect(badge.body.data).toMatchObject({ unreadConversations: 1, needsReply: 1, attentionConversations: 1 });

    // A teacher is never widened by the param.
    const teacherIds = (await authenticatedRequest('get', '/api/messaging/conversations?scope=school', asTeacher)).body.data.map((c) => c.conversationId);
    expect(teacherIds).toEqual([others]);
  });

  it('refuses a parent on an unpublished assessment but lets the teacher start it, hiding the score from the parent', async () => {
    expect((await start(asMom, draftId)).status).toBe(403);
    const res = await start(asTeacher, draftId, 'Heads up before I publish');
    expect(res.status).toBe(201);
    expect(res.body.data.context.isPublished).toBe(false);
    const id = res.body.data.conversation.conversationId;
    const momView = await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asMom);
    expect(momView.status).toBe(200);
    expect(momView.body.data.context.score).toBeNull();
    expect(momView.body.data.context.name).toBe('Draft Test');
  });

  it('a second start on the same assessment lands in the existing thread', async () => {
    const first = await start(asMom, publishedId, 'First');
    const second = await start(asDad, publishedId, 'Second');
    expect(second.status).toBe(200);
    expect(second.body.data.conversation.conversationId).toBe(first.body.data.conversation.conversationId);
    expect(second.body.data.messages.map((m) => m.body)).toEqual(['First', 'Second']);
    const count = await pool.query(`SELECT COUNT(*)::int AS n FROM conversations`);
    expect(count.rows[0].n).toBe(1);
  });

  it('staff resolve, parents cannot, and a parent reply reopens', async () => {
    const id = (await start(asMom, publishedId)).body.data.conversation.conversationId;
    expect((await authenticatedRequest('patch', `/api/messaging/conversations/${id}`, asMom).send({ status: 'resolved' })).status).toBe(403);
    expect((await authenticatedRequest('patch', `/api/messaging/conversations/${id}`, asCoTeacher).send({ status: 'resolved' })).status).toBe(200);
    let row = await pool.query(`SELECT status, resolved_by FROM conversations WHERE conversation_id = $1`, [id]);
    expect(row.rows[0]).toEqual({ status: 'resolved', resolved_by: CO_TEACHER_ID });

    const resolvedList = await authenticatedRequest('get', '/api/messaging/conversations?status=resolved', asMom);
    expect(resolvedList.body.data).toHaveLength(1);
    expect((await authenticatedRequest('get', '/api/messaging/conversations', asMom)).body.data).toHaveLength(0);

    await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asMom).field('body', 'One more thing');
    row = await pool.query(`SELECT status, resolved_by FROM conversations WHERE conversation_id = $1`, [id]);
    expect(row.rows[0]).toEqual({ status: 'open', resolved_by: null });
  });

  it('a resolved thread with an unread reply still counts and shows in the default list', async () => {
    const id = (await start(asMom, publishedId)).body.data.conversation.conversationId;
    await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asTeacher).field('body', 'Here is why, and I am closing this.');
    await authenticatedRequest('patch', `/api/messaging/conversations/${id}`, asTeacher).send({ status: 'resolved' });

    const unread = await authenticatedRequest('get', '/api/messaging/conversations/unread-count', asMom);
    expect(unread.body.data).toMatchObject({ unreadConversations: 1, unreadMessages: 1, needsReply: 0 });
    const list = await authenticatedRequest('get', '/api/messaging/conversations', asMom);
    expect(list.body.data.map((c) => c.conversationId)).toEqual([id]);
    expect(list.body.data[0]).toMatchObject({ status: 'resolved', unreadCount: 1, needsReply: false });

    // Once read, the resolved thread leaves the default (open) list.
    await authenticatedRequest('post', `/api/messaging/conversations/${id}/read`, asMom);
    expect((await authenticatedRequest('get', '/api/messaging/conversations', asMom)).body.data).toEqual([]);
    expect((await authenticatedRequest('get', '/api/messaging/conversations?status=resolved', asMom)).body.data).toHaveLength(1);
  });

  it('an admin joining is announced once; edit and delete follow the rules', async () => {
    const id = (await start(asMom, publishedId, 'Original')).body.data.conversation.conversationId;
    const msgId = (await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asMom)).body.data.messages[0].messageId;

    const adminPost = await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, {}).field('body', 'Office here');
    expect(adminPost.status).toBe(201);
    const kinds = adminPost.body.data.messages.map((m) => [m.kind, m.body]);
    expect(kinds).toEqual([['message', 'Original'], ['system', 'Test Admin (Admin) joined the conversation'], ['message', 'Office here']]);
    await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, {}).field('body', 'Again');
    const systemCount = await pool.query(`SELECT COUNT(*)::int AS n FROM messages WHERE conversation_id = $1 AND kind = 'system'`, [id]);
    expect(systemCount.rows[0].n).toBe(1);

    // Mom edits her own message within the window; the teacher cannot.
    expect((await authenticatedRequest('patch', `/api/messaging/conversations/${id}/messages/${msgId}`, asTeacher).send({ body: 'nope' })).status).toBe(403);
    const edit = await authenticatedRequest('patch', `/api/messaging/conversations/${id}/messages/${msgId}`, asMom).send({ body: 'Original (edited)' });
    expect(edit.status).toBe(200);
    // Teacher cannot delete it; admin can; it then renders as removed.
    expect((await authenticatedRequest('delete', `/api/messaging/conversations/${id}/messages/${msgId}`, asTeacher)).status).toBe(403);
    expect((await authenticatedRequest('delete', `/api/messaging/conversations/${id}/messages/${msgId}`, {})).status).toBe(200);
    const after = await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asDad);
    expect(after.body.data.messages[0]).toMatchObject({ body: null, attachments: [] });
    expect(after.body.data.messages[0].deletedAt).not.toBeNull();
  });

  describe('editing a sent message', () => {
    const threadUrl = (id) => `/api/messaging/conversations/${id}`;
    const msgUrl = (id, messageId) => `${threadUrl(id)}/messages/${messageId}`;
    const ageMessage = (messageId, interval) => pool.query(`UPDATE messages SET created_at = NOW() - $2::interval WHERE message_id = $1`, [messageId, interval]);
    const threadFor = async (id, who) => (await authenticatedRequest('get', threadUrl(id), who)).body.data;
    const teacherReply = async (build = (r) => r) => {
      const id = (await start(asMom, publishedId, 'Can we talk?')).body.data.conversation.conversationId;
      const res = await build(authenticatedRequest('post', `${threadUrl(id)}/messages`, asTeacher).field('body', 'I rechecked it and'));
      expect(res.status).toBe(201);
      return { id, message: res.body.data.messages.find((m) => m.senderId === TEACHER_ID) };
    };
    const markEmailed = (id, userId, messageId) => pool.query(
      `INSERT INTO conversation_participants (conversation_id, user_id, last_emailed_at)
       SELECT $1, $2, created_at FROM messages WHERE message_id = $3
       ON CONFLICT (conversation_id, user_id) DO UPDATE SET last_emailed_at = EXCLUDED.last_emailed_at`,
      [id, userId, messageId],
    );

    it('a teacher edits a month-old message', async () => {
      const { id, message } = await teacherReply();
      await ageMessage(message.messageId, '30 days');
      const res = await authenticatedRequest('patch', msgUrl(id, message.messageId), asTeacher).send({ body: 'I rechecked it and added the point back.' });
      expect(res.status).toBe(200);

      const after = (await threadFor(id, asTeacher)).messages.find((m) => m.messageId === message.messageId);
      expect(after).toMatchObject({ body: 'I rechecked it and added the point back.', canEdit: true });
      expect(after.editedAt).not.toBeNull();
    });

    it('a parent has 30 minutes', async () => {
      const id = (await start(asMom, publishedId, 'First try')).body.data.conversation.conversationId;
      const mine = (await threadFor(id, asMom)).messages[0];
      await ageMessage(mine.messageId, '29 minutes');
      expect((await authenticatedRequest('patch', msgUrl(id, mine.messageId), asMom).send({ body: 'Second try' })).status).toBe(200);
      await ageMessage(mine.messageId, '31 minutes');
      expect((await authenticatedRequest('patch', msgUrl(id, mine.messageId), asMom).send({ body: 'Third try' })).status).toBe(403);
      expect((await threadFor(id, asMom)).messages[0]).toMatchObject({ body: 'Second try', canEdit: false });
    });

    it('swaps a wrong file for the right one and leaves the others', async () => {
      const { id, message } = await teacherReply((r) => r
        .attach('files', TINY_PNG, { filename: 'keep.png', contentType: 'image/png' })
        .attach('files', TINY_PNG, { filename: 'wrong.png', contentType: 'image/png' }));
      const wrong = message.attachments.find((a) => a.fileName === 'wrong.png');

      const res = await authenticatedRequest('patch', msgUrl(id, message.messageId), asTeacher)
        .field('body', 'I rechecked it and')
        .field('removeAttachmentIds', wrong.attachmentId)
        .attach('files', TINY_PNG, { filename: 'right.png', contentType: 'image/png' });
      expect(res.status).toBe(200);

      const after = (await threadFor(id, asTeacher)).messages.find((m) => m.messageId === message.messageId);
      expect(after.attachments.map((a) => a.fileName).sort()).toEqual(['keep.png', 'right.png']);
      expect(after.editedAt).not.toBeNull();
    });

    it('offers and sends the corrected email only to people whose email went out', async () => {
      const { id, message } = await teacherReply();
      await markEmailed(id, MOM_ID, message.messageId);

      const context = await authenticatedRequest('get', `${msgUrl(id, message.messageId)}/edit-context`, asTeacher);
      expect(context.status).toBe(200);
      expect(context.body.data.emailedTo).toEqual([{ userId: MOM_ID, name: 'Mom Test' }]);

      const res = await authenticatedRequest('patch', msgUrl(id, message.messageId), asTeacher).send({ body: 'The full, corrected message.', emailCorrection: true });
      expect(res.body.data.correctionsQueued).toBe(1);

      getResend().emails.send.mockClear();
      await deliverQueuedEmails(pool);
      const rows = await outboxRows(pool);
      expect(rows.filter((r) => r.kind === 'message_correction')).toHaveLength(1);
      expect(rows.find((r) => r.kind === 'message_correction')).toMatchObject({ recipient_email: 'mom@example.com', status: 'sent' });
      const [[sent]] = getResend().emails.send.mock.calls;
      expect(sent.to).toEqual(['mom@example.com']);
      expect(sent.subject).toMatch(/corrected a message/);
      expect(sent.html).toContain('The full, corrected message.');
    });

    it('sends no corrected email when the box is left off', async () => {
      const { id, message } = await teacherReply();
      await markEmailed(id, MOM_ID, message.messageId);
      await authenticatedRequest('patch', msgUrl(id, message.messageId), asTeacher).send({ body: 'Quietly fixed.' }).expect(200);
      expect((await outboxRows(pool)).filter((r) => r.kind === 'message_correction')).toEqual([]);
    });

    it('leaves out someone who muted the thread', async () => {
      const { id, message } = await teacherReply();
      await markEmailed(id, MOM_ID, message.messageId);
      await pool.query(`UPDATE conversation_participants SET muted = TRUE WHERE conversation_id = $1 AND user_id = $2`, [id, MOM_ID]);
      const context = await authenticatedRequest('get', `${msgUrl(id, message.messageId)}/edit-context`, asTeacher);
      expect(context.body.data.emailedTo).toEqual([]);
    });

    it('counts a guardian who only has the invite email, and gives them a way in', async () => {
      await pool.query(`INSERT INTO parent_students (student_id, parent_name, parent_email, relation, school) VALUES ($1, 'Hana Test', 'hana@example.com', 'Aunt', 'ALHAADIACADEMY')`, [studentId]);
      const { id, message } = await teacherReply();
      const { rows: [hana] } = await pool.query(`SELECT user_id FROM users WHERE email = 'hana@example.com'`);

      const context = await authenticatedRequest('get', `${msgUrl(id, message.messageId)}/edit-context`, asTeacher);
      expect(context.body.data.emailedTo).toEqual([{ userId: hana.user_id, name: 'Hana Test' }]);

      await authenticatedRequest('patch', msgUrl(id, message.messageId), asTeacher).send({ body: 'Corrected for the invite.', emailCorrection: true }).expect(200);
      getResend().emails.send.mockClear();
      await deliverQueuedEmails(pool);
      const [[sent]] = getResend().emails.send.mock.calls;
      expect(sent.to).toEqual(['hana@example.com']);
      expect(sent.html).toContain('invite=1');
      expect(sent.html).toContain('Corrected for the invite.');
    });

    it('a later message from the same teacher is not treated as covered by the invite', async () => {
      await pool.query(`INSERT INTO parent_students (student_id, parent_name, parent_email, relation, school) VALUES ($1, 'Hana Test', 'hana@example.com', 'Aunt', 'ALHAADIACADEMY')`, [studentId]);
      const { id } = await teacherReply();
      const later = (await authenticatedRequest('post', `${threadUrl(id)}/messages`, asTeacher).field('body', 'One more thing')).body.data.messages.at(-1);
      const context = await authenticatedRequest('get', `${msgUrl(id, later.messageId)}/edit-context`, asTeacher);
      expect(context.body.data.emailedTo).toEqual([]);
    });
  });

  it('an admin who only opens a thread reads it for themselves without joining it', async () => {
    const id = (await start(asMom, publishedId, 'Can we talk?')).body.data.conversation.conversationId;
    expect((await authenticatedRequest('post', `/api/messaging/conversations/${id}/read`, {})).status).toBe(200);

    // The teacher's unread is their own.
    const teacherList = await authenticatedRequest('get', '/api/messaging/conversations', asTeacher);
    expect(teacherList.body.data[0]).toMatchObject({ unreadCount: 1, needsReply: true });

    // Reading is not joining: not named in the thread, not emailed, not on the admin's badge.
    const thread = await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asMom);
    expect(thread.body.data.participants.map((p) => p.userId).sort()).toEqual([MOM_ID, DAD_ID, TEACHER_ID, CO_TEACHER_ID].sort());
    await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asMom).field('body', 'Anyone?');
    const jobs = await pool.query(`SELECT 1 FROM message_email_jobs WHERE conversation_id = $1 AND recipient_id = $2`, [id, ADMIN_ID]);
    expect(jobs.rows).toEqual([]);
    const badge = await authenticatedRequest('get', '/api/messaging/conversations/unread-count', {});
    expect(badge.body.data).toMatchObject({ needsReply: 0, attentionConversations: 0 });

    // Writing is: the join line is posted, and the admin is now in the thread.
    const post = await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, {}).field('body', 'Office here');
    expect(post.body.data.messages.filter((m) => m.kind === 'system').map((m) => m.body)).toEqual(['Test Admin (Admin) joined the conversation']);
    expect(post.body.data.participants.map((p) => p.userId)).toContain(ADMIN_ID);
  });

  it('the badge keeps a thread lit until staff reply, even once read; parents count unread only', async () => {
    const id = (await start(asMom, publishedId, 'Question')).body.data.conversation.conversationId;
    const badge = async (who) => (await authenticatedRequest('get', '/api/messaging/conversations/unread-count', who)).body.data;

    expect(await badge(asTeacher)).toMatchObject({ unreadConversations: 1, needsReply: 1, attentionConversations: 1 });
    await authenticatedRequest('post', `/api/messaging/conversations/${id}/read`, asTeacher);
    expect(await badge(asTeacher)).toMatchObject({ unreadConversations: 0, needsReply: 1, attentionConversations: 1 });

    await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asTeacher).field('body', 'Answer');
    expect(await badge(asTeacher)).toMatchObject({ needsReply: 0, attentionConversations: 0 });

    // The parent's side: the teacher's reply is unread until opened, and never nags after that.
    expect(await badge(asMom)).toMatchObject({ unreadConversations: 1, attentionConversations: 1 });
    await authenticatedRequest('post', `/api/messaging/conversations/${id}/read`, asMom);
    expect(await badge(asMom)).toMatchObject({ unreadConversations: 0, needsReply: 1, attentionConversations: 0 });
  });

  it('stubs and targets serve the entry points', async () => {
    const id = (await start(asMom, publishedId)).body.data.conversation.conversationId;
    const stubs = await authenticatedRequest('get', `/api/messaging/conversations/stubs?classId=${classId}`, asTeacher);
    expect(stubs.body.data).toEqual([{ conversationId: id, studentId, classId, assessmentId: publishedId, status: 'open', unreadCount: 1 }]);

    const parentTargets = await authenticatedRequest('get', `/api/messaging/conversations/targets?studentId=${studentId}`, asDad);
    expect(parentTargets.status).toBe(200);
    expect(parentTargets.body.data.classes).toEqual([{
      classId, subject: 'Math', teacherId: TEACHER_ID, teacherName: 'Teacher One',
      assessments: [{ assessmentId: publishedId, name: 'Unit 3 Quiz', date: null, conversationId: id }],
    }]);
    expect((await authenticatedRequest('get', `/api/messaging/conversations/targets?studentId=${studentId}`, asStranger)).status).toBe(403);

    const staffTargets = await authenticatedRequest('get', `/api/messaging/conversations/targets?classId=${classId}`, asCoTeacher);
    expect(staffTargets.body.data.students[0]).toMatchObject({ studentId, name: 'Amina Test' });
    expect(staffTargets.body.data.students[0].guardians.map((g) => g.hasAccount)).toEqual([true, true]);
    expect(staffTargets.body.data.assessments.map((a) => a.isPublished).sort()).toEqual([false, true]);
  });

  describe('current-term gate', () => {
    const TERM2_TEACHER_ID = '550e8400-e29b-41d4-a716-446655440008';
    const asTerm2Teacher = { userId: TERM2_TEACHER_ID, username: 'Term Two', email: 'term2@example.com', role: 'TEACHER' };
    let term1Id, term2Id, scienceId, sciencePublishedId, mathPublished2Id;

    // Two terms in the active year. The Math class (from the outer setup) is
    // a Term 1 class; Science is a Term 2 class with its own teacher.
    beforeEach(async () => {
      const t = await pool.query(
        `INSERT INTO terms (school, name, start_date, end_date, academic_year, is_active, school_year_id) VALUES
         ('ALHAADIACADEMY', 'Term 1', '2025-09-01', '2026-01-31', '2025-2026', TRUE, $1),
         ('ALHAADIACADEMY', 'Term 2', '2026-02-01', '2026-06-30', '2025-2026', FALSE, $1)
         RETURNING term_id, name`, [yearId]);
      term1Id = t.rows.find((r) => r.name === 'Term 1').term_id;
      term2Id = t.rows.find((r) => r.name === 'Term 2').term_id;
      await pool.query(`UPDATE classes SET term_id = $1, term_name = 'Term 1' WHERE class_id = $2`, [term1Id, classId]);

      await user(TERM2_TEACHER_ID, 'term2@example.com', 'Term Two', 'TEACHER');
      const c = await pool.query(
        `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id, term_id, term_name)
         VALUES ('ALHAADIACADEMY', '6', 'Science', 'Term Two', $1, $2, $3, 'Term 2') RETURNING class_id`, [TERM2_TEACHER_ID, yearId, term2Id]);
      scienceId = c.rows[0].class_id;
      await pool.query(`INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)`, [scienceId, studentId]);
      const a = await pool.query(
        `INSERT INTO assessments (class_id, name, max_score, weight_points, is_published, published_at)
         VALUES ($1, 'Lab 1', 10, 5, TRUE, NOW()) RETURNING assessment_id`, [scienceId]);
      sciencePublishedId = a.rows[0].assessment_id;
      const m = await pool.query(
        `INSERT INTO assessments (class_id, name, max_score, weight_points, is_published, published_at)
         VALUES ($1, 'Unit 4 Quiz', 20, 10, TRUE, NOW()) RETURNING assessment_id`, [classId]);
      mathPublished2Id = m.rows[0].assessment_id;
    });

    const activate = async (termId) => {
      await pool.query(`UPDATE terms SET is_active = FALSE WHERE school = 'ALHAADIACADEMY'`);
      if (termId) await pool.query(`UPDATE terms SET is_active = TRUE WHERE term_id = $1`, [termId]);
    };
    const targets = (who) => authenticatedRequest('get', `/api/messaging/conversations/targets?studentId=${studentId}`, who);
    const startOn = (who, cId, assessmentId, body = 'Hello') =>
      authenticatedRequest('post', '/api/messaging/conversations', who)
        .field('studentId', studentId).field('classId', cId).field('assessmentId', assessmentId).field('body', body);
    const startGeneral = (who, teacherId, extra = {}) => {
      let r = authenticatedRequest('post', '/api/messaging/conversations', who)
        .field('studentId', studentId).field('teacherId', teacherId).field('title', 'Planner').field('body', 'Please check the planner.');
      for (const [k, v] of Object.entries(extra)) r = r.field(k, v);
      return r;
    };

    it('the parent picker follows the active term: Term 1 classes and teachers now, Term 2 once it is activated', async () => {
      let res = await targets(asMom);
      expect(res.status).toBe(200);
      expect(res.body.data.currentTerm).toEqual({ termId: term1Id, name: 'Term 1' });
      expect(res.body.data.classes.map((c) => c.subject)).toEqual(['Math']);
      expect(res.body.data.teachers.map((t) => [t.name, t.via])).toEqual([
        ['Sana Rahman', 'Homeroom'], ['Teacher One', 'Math'], ['Teacher Two', 'Math'], ['Pat Principal', 'Principal'],
      ]);

      await activate(term2Id);
      res = await targets(asMom);
      expect(res.body.data.currentTerm).toEqual({ termId: term2Id, name: 'Term 2' });
      expect(res.body.data.classes).toEqual([{
        classId: scienceId, subject: 'Science', teacherId: TERM2_TEACHER_ID, teacherName: 'Term Two',
        assessments: [{ assessmentId: sciencePublishedId, name: 'Lab 1', date: null, conversationId: null }],
      }]);
      // Homeroom and the principal are not term-bound; the Term 1 Math teachers are gone.
      expect(res.body.data.teachers.map((t) => [t.name, t.via])).toEqual([
        ['Sana Rahman', 'Homeroom'], ['Term Two', 'Science'], ['Pat Principal', 'Principal'],
      ]);
    });

    it('a parent cannot start a thread on a past-term class, while existing ones stay visible and replyable', async () => {
      // Started while Term 1 was current.
      const created = await startOn(asMom, classId, publishedId, 'About the quiz');
      expect(created.status).toBe(201);
      const id = created.body.data.conversation.conversationId;

      await activate(term2Id);
      // A fresh anchor in the past term is refused with a clear message...
      const refused = await startOn(asMom, classId, mathPublished2Id);
      expect(refused.status).toBe(400);
      expect(refused.body.message).toMatch(/current term/i);
      // ...but the old thread is still listed, openable and replyable by both sides.
      const list = await authenticatedRequest('get', '/api/messaging/conversations', asMom);
      expect(list.body.data.map((c) => c.conversationId)).toEqual([id]);
      expect((await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asTeacher)).status).toBe(200);
      expect((await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asMom).field('body', 'Still wondering')).status).toBe(201);
      expect((await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asTeacher).field('body', 'Here you go')).status).toBe(201);
      expect((await authenticatedRequest('get', '/api/messaging/conversations', asTeacher)).body.data.map((c) => c.conversationId)).toEqual([id]);
      // "Ask the teacher" on the same anchor lands in the existing thread instead of being refused.
      const again = await startOn(asDad, classId, publishedId, 'Me too');
      expect(again.status).toBe(200);
      expect(again.body.data.conversation.conversationId).toBe(id);

      // General threads: the Term 1 Math teacher no longer teaches the child this term; Term 2 and homeroom do.
      expect((await startGeneral(asMom, TEACHER_ID)).status).toBe(403);
      expect((await startGeneral(asMom, TERM2_TEACHER_ID)).status).toBe(201);
      expect((await startGeneral(asMom, HOMEROOM_ID)).status).toBe(201);
      // Naming a past-term class on a General thread is refused too.
      expect((await startGeneral(asMom, HOMEROOM_ID, { classId })).status).toBe(400);
      // The current-term Science thread works end to end.
      expect((await startOn(asMom, scienceId, sciencePublishedId)).status).toBe(201);
    });

    it('staff roster offers only current-term classes, with every student the caller may write about', async () => {
      await activate(term2Id);
      // A homeroom-only child: no current-term class with this teacher, still writable about.
      const hr = await pool.query(
        `INSERT INTO students (name, grade, school, school_year_id, homeroom_teacher_id) VALUES ('Homeroom Kid', '3', 'ALHAADIACADEMY', $1, $2) RETURNING student_id`,
        [yearId, TERM2_TEACHER_ID]);
      const t2 = await authenticatedRequest('get', '/api/messaging/conversations/targets', asTerm2Teacher);
      expect(t2.status).toBe(200);
      expect(t2.body.data.currentTerm).toEqual({ termId: term2Id, name: 'Term 2' });
      expect(t2.body.data.classes).toEqual([{ classId: scienceId, subject: 'Science', grade: '6', teacherName: 'Term Two' }]);
      expect(t2.body.data.students.map((s) => [s.name, s.classIds])).toEqual([[ 'Homeroom Kid', [] ], [ 'Amina Test', [scienceId] ]]);
      expect(t2.body.data.students[1].guardians.map((g) => g.name).sort()).toEqual(['Dad Test', 'Mom Test']);
      // The Term 1 Math teacher has no current-term class and no homeroom child: nothing to offer.
      const t1 = await authenticatedRequest('get', '/api/messaging/conversations/targets', asTeacher);
      expect(t1.body.data).toEqual({ currentTerm: { termId: term2Id, name: 'Term 2' }, classes: [], students: [] });
      // Admins see every current-term class and every student of the year.
      const admin = await authenticatedRequest('get', '/api/messaging/conversations/targets', {});
      expect(admin.body.data.classes.map((c) => c.subject)).toEqual(['Science']);
      expect(admin.body.data.students.map((s) => s.name)).toEqual(['Homeroom Kid', 'Amina Test']);
      // The class-scoped picker names its class.
      const math = await authenticatedRequest('get', `/api/messaging/conversations/targets?classId=${classId}`, asTeacher);
      expect(math.body.data.class).toEqual({ classId, subject: 'Math', grade: '6', termName: 'Term 1' });
      expect(hr.rows).toHaveLength(1);
    });

    it('teachers are held to the rule, admins are exempt, and the class picker says which term a class is in', async () => {
      await activate(term2Id);
      const teacher = await startOn(asTeacher, classId, draftId);
      expect(teacher.status).toBe(400);
      expect(teacher.body.message).toMatch(/current term/i);
      expect((await startOn({}, classId, draftId)).status).toBe(201); // admin

      const math = await authenticatedRequest('get', `/api/messaging/conversations/targets?classId=${classId}`, asTeacher);
      expect(math.body.data).toMatchObject({ inCurrentTerm: false, currentTerm: { termId: term2Id, name: 'Term 2' } });
      const science = await authenticatedRequest('get', `/api/messaging/conversations/targets?classId=${scienceId}`, asTerm2Teacher);
      expect(science.body.data.inCurrentTerm).toBe(true);

      // Students page: the Term 1 teacher no longer teaches the child this term; the Term 2 teacher sees only Science.
      expect((await targets(asTeacher)).status).toBe(403);
      const t2 = await targets(asTerm2Teacher);
      expect(t2.status).toBe(200);
      expect(t2.body.data.classes.map((c) => c.subject)).toEqual(['Science']);
      // Teacher One writing as themselves is refused too: they do not teach the child this term.
      expect((await startGeneral(asTeacher, TEACHER_ID)).status).toBe(403);
      // The homeroom teacher is not term-bound.
      expect((await startGeneral(asHomeroom, HOMEROOM_ID)).status).toBe(201);
      // An admin can write about any class and any teacher.
      expect((await startGeneral({}, TEACHER_ID, { classId })).status).toBe(201);
    });

    it('with no active term every class of the year is offered', async () => {
      await activate(null);
      const res = await targets(asMom);
      expect(res.status).toBe(200);
      expect(res.body.data.currentTerm).toBeNull();
      expect(res.body.data.classes.map((c) => c.subject).sort()).toEqual(['Math', 'Science']);
      expect(res.body.data.teachers.map((t) => t.name).sort()).toEqual(['Pat Principal', 'Sana Rahman', 'Teacher One', 'Teacher Two', 'Term Two']);
      expect((await startOn(asMom, classId, publishedId)).status).toBe(201);
      expect((await startOn(asMom, scienceId, sciencePublishedId)).status).toBe(201);
    });
  });

  describe('phase 2: general threads and guardian invites', () => {
    const startGeneral = (who, teacherId, title = 'Away Thursday', body = 'Amina will be away Thursday and Friday.') =>
      authenticatedRequest('post', '/api/messaging/conversations', who)
        .field('studentId', studentId).field('teacherId', teacherId).field('title', title).field('body', body);

    it('a parent writes to the homeroom teacher with no class row; the teacher sees it, the Math teacher does not', async () => {
      const res = await startGeneral(asMom, HOMEROOM_ID);
      expect(res.status).toBe(201);
      expect(res.body.data.conversation).toMatchObject({ kind: 'general', classId: null, teacherId: HOMEROOM_ID, title: 'Away Thursday', classSubject: 'Homeroom' });
      expect(res.body.data.context).toBeNull();
      const id = res.body.data.conversation.conversationId;
      expect((await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asHomeroom)).status).toBe(200);
      expect((await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asTeacher)).status).toBe(403);
      const homeroomList = await authenticatedRequest('get', '/api/messaging/conversations', asHomeroom);
      expect(homeroomList.body.data.map((c) => c.conversationId)).toEqual([id]);
      // The homeroom teacher and the other guardian are emailed; no class, so no co-teachers.
      const jobs = await pool.query(`SELECT recipient_id FROM message_email_jobs WHERE conversation_id = $1 AND status = 'pending'`, [id]);
      expect(jobs.rows.map((j) => j.recipient_id).sort()).toEqual([HOMEROOM_ID, DAD_ID].sort());
      // Staff get the student block.
      const view = await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asHomeroom);
      expect(view.body.data.student).toMatchObject({ studentId, name: 'Amina Test', homeroomTeacherName: 'Sana Rahman' });
    });

    it('staff targets for one student list classes with assessments; a General thread can name its class', async () => {
      const targets = await authenticatedRequest('get', `/api/messaging/conversations/targets?studentId=${studentId}`, asTeacher);
      expect(targets.status).toBe(200);
      expect(targets.body.data.classes).toEqual([
        { classId, subject: 'Math', assessments: expect.arrayContaining([expect.objectContaining({ assessmentId: publishedId, isPublished: true }), expect.objectContaining({ assessmentId: draftId, isPublished: false })]) },
      ]);
      // The homeroom teacher teaches no class of Amina's: no classes, still her guardians.
      const hr = await authenticatedRequest('get', `/api/messaging/conversations/targets?studentId=${studentId}`, asHomeroom);
      expect(hr.body.data.classes).toEqual([]);

      const res = await authenticatedRequest('post', '/api/messaging/conversations', asTeacher)
        .field('studentId', studentId).field('teacherId', TEACHER_ID).field('classId', classId).field('title', 'Planner').field('body', 'Please check the planner.');
      expect(res.status).toBe(201);
      expect(res.body.data.conversation).toMatchObject({ kind: 'general', classId, classSubject: 'Math' });
      // The co-teacher of that class is in, because the thread is anchored to it.
      expect(res.body.data.participants.map((p) => p.userId)).toEqual(expect.arrayContaining([CO_TEACHER_ID]));
    });

    it('a parent may only write to teachers of the child', async () => {
      expect((await startGeneral(asMom, STRANGER_ID)).status).toBe(400); // a parent account cannot receive messages
      const { rows } = await pool.query(`INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
        VALUES (gen_random_uuid(), 'other-teacher@example.com', 'Other Teacher', 'x', 'Other', 'Teacher', 'ALHAADIACADEMY', 'TEACHER', true, true) RETURNING user_id`);
      expect((await startGeneral(asMom, rows[0].user_id)).status).toBe(403);
    });

    it('parent targets include the teachers to write to, then admins with a staff title', async () => {
      const res = await authenticatedRequest('get', `/api/messaging/conversations/targets?studentId=${studentId}`, asDad);
      expect(res.status).toBe(200);
      expect(res.body.data.classes).toHaveLength(1);
      expect(res.body.data.teachers.map((t) => [t.name, t.via, t.role])).toEqual([
        ['Sana Rahman', 'Homeroom', 'TEACHER'], ['Teacher One', 'Math', 'TEACHER'], ['Teacher Two', 'Math', 'TEACHER'], ['Pat Principal', 'Principal', 'ADMIN'],
      ]);
      // The plain admin has no title, so parents never see them as a recipient.
      expect(res.body.data.teachers.map((t) => t.userId)).not.toContain(ADMIN_ID);
    });

    it('a parent can write to the principal; the thread is labelled by their title and the principal is emailed', async () => {
      const res = await startGeneral(asMom, PRINCIPAL_ID, 'Bus pass');
      expect(res.status).toBe(201);
      expect(res.body.data.conversation).toMatchObject({ kind: 'general', classId: null, teacherId: PRINCIPAL_ID, classSubject: 'Principal', leadTeacherName: 'Pat Principal' });
      const { rows: jobs } = await pool.query(`SELECT recipient_id FROM message_email_jobs WHERE conversation_id = $1`, [res.body.data.conversation.conversationId]);
      expect(jobs.map((j) => j.recipient_id).sort()).toEqual([DAD_ID, PRINCIPAL_ID].sort());

      const list = await authenticatedRequest('get', '/api/messaging/conversations', asPrincipal);
      expect(list.body.data.map((c) => c.conversationId)).toContain(res.body.data.conversation.conversationId);
      expect(list.body.data.find((c) => c.conversationId === res.body.data.conversation.conversationId).classSubject).toBe('Principal');

      // An admin without a title is not a recipient parents may pick.
      expect((await startGeneral(asMom, ADMIN_ID)).status).toBe(403);
    });

    describe('a guardian who has not set up their account', () => {
      const notifier = require('../../../services/messageNotifier');
      let bilal;
      let id;
      const hanaMail = () => getResend().emails.send.mock.calls.map(([e]) => e).filter((e) => e.to[0] === 'hana@example.com');
      const writeFirst = async (includePreview = 'true') => {
        const b = await pool.query(`INSERT INTO students (name, grade, school, school_year_id) VALUES ('Bilal Test', '6', 'ALHAADIACADEMY', $1) RETURNING student_id`, [yearId]);
        bilal = b.rows[0].student_id;
        await pool.query(`INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)`, [classId, bilal]);
        await pool.query(`INSERT INTO parent_students (student_id, parent_name, parent_email, relation, school) VALUES ($1, 'Hana Test', 'hana@example.com', 'Mother', 'ALHAADIACADEMY')`, [bilal]);
        const res = await authenticatedRequest('post', '/api/messaging/conversations', asTeacher)
          .field('studentId', bilal).field('teacherId', TEACHER_ID).field('title', 'Missing homework').field('includePreview', includePreview)
          .field('body', 'Please remind Bilal about his planner.');
        expect(res.status).toBe(201);
        id = res.body.data.conversation.conversationId;
      };
      const writeAgain = async () => {
        await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asTeacher).field('body', 'One more thing.').expect(201);
        await pool.query(`UPDATE message_email_jobs SET send_after = NOW() - interval '1 minute' WHERE conversation_id = $1 AND status = 'pending'`, [id]);
      };
      const fourDaysLater = async () => {
        await pool.query(`UPDATE parent_students SET invited_at = invited_at - interval '4 days' WHERE student_id = $1`, [bilal]);
        await pool.query(`UPDATE messages SET created_at = created_at - interval '4 days' WHERE conversation_id = $1`, [id]);
      };

      beforeEach(() => getResend().emails.send.mockClear());

      it('gets follow-ups by email, only what is new, with a way in', async () => {
        await writeFirst();
        expect(hanaMail()).toHaveLength(1);
        await writeAgain();
        await notifier.drainAll();
        const mail = hanaMail();
        expect(mail).toHaveLength(2);
        expect(mail[1].html).toContain('One more thing.');
        expect(mail[1].html).not.toContain('Please remind Bilal');
        expect(mail[1].html).toContain('invite=1');
      });

      it('is reminded once with the messages themselves', async () => {
        await writeFirst();
        await writeAgain();
        await notifier.drainAll();
        await fourDaysLater();
        getResend().emails.send.mockClear();
        expect(await notifier.sendInviteReminders()).toBe(1);
        const [reminder] = hanaMail();
        expect(reminder.subject).toMatch(/Still waiting/);
        expect(reminder.html).toContain('Please remind Bilal about his planner.');
        expect(reminder.html).toContain('One more thing.');
        expect(reminder.html).toContain('Missing homework');
        expect(await notifier.sendInviteReminders()).toBe(0);
      });

      it("isn't reminded while the school is suspended, and is once it's resumed", async () => {
        const { setSchoolStatus } = require('../../../services/schools/schools');
        const marked = async () => (await pool.query('SELECT invite_reminded_at IS NOT NULL AS marked FROM parent_students WHERE student_id = $1', [bilal])).rows[0].marked;
        await writeFirst();
        await fourDaysLater();
        getResend().emails.send.mockClear();
        await setSchoolStatus('ALHAADIACADEMY', { status: 'suspended' });
        expect(await notifier.sendInviteReminders()).toBe(0);
        expect(hanaMail()).toHaveLength(0);
        expect(await marked()).toBe(false);

        await setSchoolStatus('ALHAADIACADEMY', { status: 'active' });
        expect(await notifier.sendInviteReminders()).toBe(1);
        expect(hanaMail()).toHaveLength(1);
        expect(await marked()).toBe(true);
      });

      describe('the daily limit on invites', () => {
        const standing = require('../../../services/schools/standing');
        const cap = process.env.SELF_SERVE_DAILY_INVITES;
        const FULL = { status: 'failed', code: 'INVITES_FULL', message: "You've reached today's limit for invites. You can invite more people tomorrow." };
        const onTrial = async () => {
          await pool.query("UPDATE schools SET origin = 'self_serve', trial_ends_at = NOW() + interval '20 days' WHERE school_code = 'ALHAADIACADEMY'");
          standing.refresh();
        };
        const accounts = async () => (await pool.query("SELECT count(*)::int AS n FROM users WHERE email = 'hana@example.com'")).rows[0].n;
        const write = () => authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asTeacher).field('body', 'One more thing.');
        const resend = async () => {
          const { rows: [link] } = await pool.query('SELECT parent_student_link_id FROM parent_students WHERE student_id = $1', [bilal]);
          await pool.query("UPDATE parent_students SET invited_at = invited_at - interval '2 hours' WHERE student_id = $1", [bilal]);
          return authenticatedRequest('post', `/api/messaging/conversations/invites/${link.parent_student_link_id}/resend`, asTeacher);
        };
        afterEach(() => { if (cap === undefined) delete process.env.SELF_SERVE_DAILY_INVITES; else process.env.SELF_SERVE_DAILY_INVITES = cap; });

        it('past it, a self-made trial school\'s message still goes in the thread, but nobody new is invited; tomorrow they are', async () => {
          process.env.SELF_SERVE_DAILY_INVITES = '0';
          await onTrial();
          await writeFirst();
          expect(hanaMail()).toHaveLength(0);
          expect(await accounts()).toBe(0);
          const again = await write();
          expect(again.status).toBe(201);
          const { status, ...full } = FULL;
          expect(again.body.data.invites).toEqual([{ linkId: expect.any(String), name: 'Hana Test', status, ...full }]);
          expect((await pool.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [id])).rows[0].n).toBe(2);

          process.env.SELF_SERVE_DAILY_INVITES = '1';
          expect((await write()).body.data.invites).toEqual([expect.objectContaining({ name: 'Hana Test', status: 'invited' })]);
          expect(await accounts()).toBe(1);
        });

        it("a guardian who can't have an account here uses none up", async () => {
          process.env.SELF_SERVE_DAILY_INVITES = '0';
          await onTrial();
          await writeFirst();
          await pool.query(
            `INSERT INTO users (email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
             VALUES ('Elsewhere@example.com', 'Else Where', 'hashed', 'Else', 'Where', 'PLAYGROUND', 'PARENT', true, true)`);
          const setAddress = (email) => pool.query('UPDATE parent_students SET parent_email = $2 WHERE student_id = $1', [bilal, email]);
          await setAddress('elsewhere@example.com');
          process.env.SELF_SERVE_DAILY_INVITES = '1';
          expect((await write()).body.data.invites).toEqual([expect.objectContaining({ status: 'skipped' })]);
          await setAddress('hana@example.com');
          expect((await write()).body.data.invites).toEqual([expect.objectContaining({ status: 'invited' })]);
        });

        it('sending one again counts too: 429, and the link they have still works', async () => {
          process.env.SELF_SERVE_DAILY_INVITES = '1';
          await onTrial();
          await writeFirst();
          expect(hanaMail()).toHaveLength(1);
          const tokens = async () => (await pool.query('SELECT token FROM password_reset_tokens')).rows;
          const before = await tokens();
          const res = await resend();
          expect({ status: res.status, body: res.body }).toEqual({ status: 429, body: FULL });
          expect(hanaMail()).toHaveLength(1);
          expect(await tokens()).toEqual(before);
          await pool.query('UPDATE school_email_daily SET day = day - 1');
          expect((await resend()).status).toBe(200);
        });

        it('is not there for a founder school', async () => {
          process.env.SELF_SERVE_DAILY_INVITES = '0';
          await writeFirst();
          expect(hanaMail()).toHaveLength(1);
          expect((await resend()).status).toBe(200);
          expect((await pool.query('SELECT 1 FROM school_email_daily')).rows).toHaveLength(0);
        });
      });

      it('gets no reminder when the teacher left their words out of the invite', async () => {
        await writeFirst('false');
        await fourDaysLater();
        getResend().emails.send.mockClear();
        expect(await notifier.sendInviteReminders()).toBe(0);
        expect(hanaMail()).toHaveLength(0);
      });
    });

    it('a teacher writing about a student with an unlinked guardian invites them once, and the invite lands in the thread', async () => {
      // Bilal: one guardian with an email and no account.
      const b = await pool.query(`INSERT INTO students (name, grade, school, school_year_id) VALUES ('Bilal Test', '6', 'ALHAADIACADEMY', $1) RETURNING student_id`, [yearId]);
      const bilal = b.rows[0].student_id;
      await pool.query(`INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)`, [classId, bilal]);
      await pool.query(`INSERT INTO parent_students (student_id, parent_name, parent_email, relation, school) VALUES ($1, 'Hana Test', 'hana@example.com', 'Mother', 'ALHAADIACADEMY')`, [bilal]);

      const res = await authenticatedRequest('post', '/api/messaging/conversations', asTeacher)
        .field('studentId', bilal).field('teacherId', TEACHER_ID).field('title', 'Missing homework').field('body', 'Please remind Bilal about his planner.');
      expect(res.status).toBe(201);
      expect(res.body.data.invites).toEqual([expect.objectContaining({ name: 'Hana Test', status: 'invited' })]);
      const id = res.body.data.conversation.conversationId;

      const link = await pool.query(`SELECT ps.parent_id, ps.invited_at, ps.invited_by, ps.invite_conversation_id, u.password, u.role, u.email
        FROM parent_students ps JOIN users u ON u.user_id = ps.parent_id WHERE ps.student_id = $1`, [bilal]);
      expect(link.rows).toHaveLength(1);
      expect(link.rows[0]).toMatchObject({ password: '!', role: 'PARENT', email: 'hana@example.com', invited_by: TEACHER_ID, invite_conversation_id: id });
      expect(link.rows[0].invited_at).not.toBeNull();
      const tokens = await pool.query(`SELECT COUNT(*)::int AS n FROM password_reset_tokens WHERE user_id = $1`, [link.rows[0].parent_id]);
      expect(tokens.rows[0].n).toBe(1);

      // The pending guardian is a participant, flagged, and gets no digest job yet.
      const view = await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asTeacher);
      expect(view.body.data.participants.find((p) => p.name === 'Hana Test')).toMatchObject({ role: 'PARENT', invitePending: true });

      // A second message does not re-invite.
      const again = await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asTeacher).field('body', 'One more thing.');
      expect(again.status).toBe(201);
      expect(again.body.data.invites).toEqual([]);
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM password_reset_tokens WHERE user_id = $1`, [link.rows[0].parent_id])).rows[0].n).toBe(1);

      // Resend is rate-limited for an hour.
      const linkId = (await pool.query(`SELECT parent_student_link_id FROM parent_students WHERE student_id = $1`, [bilal])).rows[0].parent_student_link_id;
      expect((await authenticatedRequest('post', `/api/messaging/conversations/invites/${linkId}/resend`, asTeacher)).status).toBe(429);

      // Once she sets a password (simulated), she can open the thread as a normal guardian.
      await pool.query(`UPDATE users SET password = 'hashed' WHERE user_id = $1`, [link.rows[0].parent_id]);
      const asHana = { userId: link.rows[0].parent_id, username: 'Hana Test', email: 'hana@example.com', role: 'PARENT' };
      const hanaView = await authenticatedRequest('get', `/api/messaging/conversations/${id}`, asHana);
      expect(hanaView.status).toBe(200);
      expect(hanaView.body.data.messages).toHaveLength(2);
    });

    it('an email that already has a parent account is linked, not invited', async () => {
      const b = await pool.query(`INSERT INTO students (name, grade, school, school_year_id) VALUES ('Zayd Test', '6', 'ALHAADIACADEMY', $1) RETURNING student_id`, [yearId]);
      const zayd = b.rows[0].student_id;
      await pool.query(`INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)`, [classId, zayd]);
      // Mom already has an account (MOM_ID, mom@example.com) but this link row is free-text only.
      await pool.query(`INSERT INTO parent_students (student_id, parent_name, parent_email, relation, school) VALUES ($1, 'Layla Test', 'MOM@example.com', 'Mother', 'ALHAADIACADEMY')`, [zayd]);
      const res = await authenticatedRequest('post', '/api/messaging/conversations', asTeacher)
        .field('studentId', zayd).field('teacherId', TEACHER_ID).field('title', 'Welcome').field('body', 'Hello!');
      expect(res.status).toBe(201);
      expect(res.body.data.invites).toEqual([expect.objectContaining({ status: 'linked' })]);
      const link = await pool.query(`SELECT parent_id, invited_at FROM parent_students WHERE student_id = $1`, [zayd]);
      expect(link.rows[0]).toEqual({ parent_id: MOM_ID, invited_at: null });
      // She is a normal participant and gets a digest job (so does the class co-teacher).
      const jobs = await pool.query(`SELECT recipient_id FROM message_email_jobs WHERE conversation_id = $1 AND status = 'pending'`, [res.body.data.conversation.conversationId]);
      expect(jobs.rows.map((j) => j.recipient_id).sort()).toEqual([MOM_ID, CO_TEACHER_ID].sort());
    });

    it('re-review N6: an address that belongs to a student login is never linked as a guardian, nor invited', async () => {
      const STUDENT_LOGIN_ID = '550e8400-e29b-41d4-a716-446655440077';
      await user(STUDENT_LOGIN_ID, 'yara.test@example.com', 'Yara Test', 'STUDENT');
      const b = await pool.query(`INSERT INTO students (name, grade, school, school_year_id) VALUES ('Yara Test', '6', 'ALHAADIACADEMY', $1) RETURNING student_id`, [yearId]);
      const yara = b.rows[0].student_id;
      await pool.query(`INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)`, [classId, yara]);
      // The guardian address on file is the child's own login address (a data-entry mix-up).
      await pool.query(`INSERT INTO parent_students (student_id, parent_name, parent_email, relation, school) VALUES ($1, 'Yara Test', 'Yara.Test@example.com', 'Mother', 'ALHAADIACADEMY')`, [yara]);
      const res = await authenticatedRequest('post', '/api/messaging/conversations', asTeacher)
        .field('studentId', yara).field('teacherId', TEACHER_ID).field('title', 'Welcome').field('body', 'Hello!');
      expect(res.status).toBe(201);
      expect(res.body.data.invites).toEqual([expect.objectContaining({ status: 'skipped' })]);
      const link = await pool.query(`SELECT parent_id, invited_at FROM parent_students WHERE student_id = $1`, [yara]);
      expect(link.rows[0]).toEqual({ parent_id: null, invited_at: null });
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM users WHERE LOWER(email) = 'yara.test@example.com'`)).rows[0].n).toBe(1);
    });
  });

  describe('guardians on the student file', () => {
    let bilal;
    const fileStudent = async (name, { mother = null, motherEmail = null, father = null, fatherEmail = null } = {}) => {
      const { rows } = await pool.query(
        `INSERT INTO students (name, grade, school, school_year_id, mother_name, mother_email, father_name, father_email)
         VALUES ($1, '6', 'ALHAADIACADEMY', $2, $3, $4, $5, $6) RETURNING student_id`,
        [name, yearId, mother, motherEmail, father, fatherEmail],
      );
      await pool.query(`INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)`, [classId, rows[0].student_id]);
      return rows[0].student_id;
    };
    const guardiansOf = async (id, who = asTeacher) =>
      (await authenticatedRequest('get', `/api/messaging/conversations/targets?studentId=${id}`, who)).body.data.students[0].guardians;
    const writeAbout = (id, extra = {}) => {
      let req = authenticatedRequest('post', '/api/messaging/conversations', asTeacher)
        .field('studentId', id).field('teacherId', TEACHER_ID).field('title', 'Planner').field('body', 'Please check the planner.');
      for (const [k, v] of Object.entries(extra)) req = req.field(k, v);
      return req;
    };
    const rowsOf = async (id) => (await pool.query(
      `SELECT parent_student_link_id, parent_id, parent_name, parent_email, relation FROM parent_students WHERE student_id = $1 ORDER BY relation`, [id])).rows;
    const addGuardian = (id, body, who = asTeacher) =>
      authenticatedRequest('post', `/api/messaging/students/${id}/guardians`, who).send(body);

    beforeEach(async () => {
      bilal = await fileStudent('Bilal Test', { mother: ' Hana Test ', motherEmail: ' Hana@Example.com ', father: 'Omar Test' });
      getResend().emails.send.mockClear();
    });

    it('shows the parent on the file, with their email, as having no account yet', async () => {
      const expected = [{ linkId: null, name: 'Hana Test', relation: 'Mother', email: 'Hana@Example.com', hasAccount: false, invitePending: false, invitedAt: null, canEdit: false }];
      expect(await guardiansOf(bilal)).toEqual(expected);

      // Every way into the picker gives the same answer: the class and the roster too.
      const byClass = await authenticatedRequest('get', `/api/messaging/conversations/targets?classId=${classId}`, asTeacher);
      expect(byClass.body.data.students.find((s) => s.studentId === bilal).guardians).toEqual(expected);
      const roster = await authenticatedRequest('get', '/api/messaging/conversations/targets', asTeacher);
      expect(roster.body.data.students.find((s) => s.studentId === bilal).guardians).toEqual(expected);
    });

    it('lists both parents, once each, and treats one shared address as one person', async () => {
      const both = await fileStudent('Sara Test', { mother: 'Hana Test', motherEmail: 'hana@example.com', father: 'Omar Test', fatherEmail: 'omar@example.com' });
      expect((await guardiansOf(both)).map((g) => [g.relation, g.email])).toEqual([['Mother', 'hana@example.com'], ['Father', 'omar@example.com']]);
      const shared = await fileStudent('Noor Test', { mother: 'Hana Test', motherEmail: 'family@example.com', father: 'Omar Test', fatherEmail: 'FAMILY@example.com' });
      expect((await guardiansOf(shared)).map((g) => g.relation)).toEqual(['Mother']);
    });

    it('shows the real account status when the email on the file already has an account', async () => {
      const kid = await fileStudent('Ali Test', { mother: 'Typed Name', motherEmail: 'MOM@example.com' });
      expect(await guardiansOf(kid)).toEqual([expect.objectContaining({ linkId: null, name: 'Mom Test', hasAccount: true, invitePending: false, canEdit: false })]);
    });

    it('does not repeat someone already linked, and still shows the other parent on the file', async () => {
      const kid = await fileStudent('Ali Test', { mother: 'Mom Test', motherEmail: 'mom@example.com', father: 'Omar Test', fatherEmail: 'omar@example.com' });
      await pool.query(`INSERT INTO parent_students (student_id, parent_id, parent_name, parent_email, relation, school) VALUES ($1, $2, 'Mom Test', 'mom@example.com', 'Mother', 'ALHAADIACADEMY')`, [kid, MOM_ID]);
      expect((await guardiansOf(kid)).map((g) => [g.relation, g.email, g.hasAccount, Boolean(g.linkId)])).toEqual([
        ['Mother', 'mom@example.com', true, true],
        ['Father', 'omar@example.com', false, false],
      ]);
    });

    it("leaves out a child's own login address on the file", async () => {
      const STUDENT_LOGIN_ID = '550e8400-e29b-41d4-a716-446655440078';
      await user(STUDENT_LOGIN_ID, 'kid.login@example.com', 'Kid Login', 'STUDENT');
      const kid = await fileStudent('Kid Login', { mother: 'Mix Up', motherEmail: 'kid.login@example.com' });
      expect(await guardiansOf(kid)).toEqual([]);
    });

    it('writing about the student invites the parent on the file, once, with the message', async () => {
      const res = await writeAbout(bilal);
      expect(res.status).toBe(201);
      expect(res.body.data.invites).toEqual([expect.objectContaining({ name: 'Hana Test', status: 'invited' })]);
      const [row] = await rowsOf(bilal);
      expect(row).toMatchObject({ parent_name: 'Hana Test', parent_email: 'Hana@Example.com', relation: 'Mother' });
      expect(row.parent_id).not.toBeNull();
      const [invite] = getResend().emails.send.mock.calls.map(([e]) => e);
      expect(invite.to).toEqual(['Hana@Example.com']);
      expect(invite.html).toContain('Please check the planner.');
      expect(await guardiansOf(bilal)).toEqual([expect.objectContaining({ invitePending: true, hasAccount: false, canEdit: false })]);

      // Writing again adds no row and no second invite.
      const again = await authenticatedRequest('post', `/api/messaging/conversations/${res.body.data.conversation.conversationId}/messages`, asTeacher).field('body', 'One more thing.');
      expect(again.body.data.invites).toEqual([]);
      expect(await rowsOf(bilal)).toHaveLength(1);
      expect(getResend().emails.send).toHaveBeenCalledTimes(1);
    });

    it("a sibling's first message links the same parent without a second invite, and queues their email", async () => {
      await writeAbout(bilal);
      getResend().emails.send.mockClear();
      const sibling = await fileStudent('Sara Test', { mother: 'Hana Test', motherEmail: 'hana@example.com' });
      expect(await guardiansOf(sibling)).toEqual([expect.objectContaining({ linkId: null, invitePending: true })]);

      const res = await writeAbout(sibling);
      expect(res.body.data.invites).toEqual([expect.objectContaining({ status: 'linked' })]);
      expect(getResend().emails.send).not.toHaveBeenCalled();
      const [row] = await rowsOf(sibling);
      const jobs = await pool.query(`SELECT recipient_id FROM message_email_jobs WHERE conversation_id = $1 AND status = 'pending'`, [res.body.data.conversation.conversationId]);
      expect(jobs.rows.map((j) => j.recipient_id)).toContain(row.parent_id);
    });

    it('with the invite box unticked, nobody new gets an account but someone who has one is still emailed', async () => {
      const kid = await fileStudent('Ali Test', { mother: 'Mom Test', motherEmail: 'mom@example.com', father: 'Omar Test', fatherEmail: 'omar@example.com' });
      const res = await writeAbout(kid, { invite: 'false' });
      expect(res.status).toBe(201);
      expect(getResend().emails.send).not.toHaveBeenCalled();
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM users WHERE email = 'omar@example.com'`)).rows[0].n).toBe(0);
      const jobs = await pool.query(`SELECT recipient_id FROM message_email_jobs WHERE conversation_id = $1 AND status = 'pending'`, [res.body.data.conversation.conversationId]);
      expect(jobs.rows.map((j) => j.recipient_id)).toContain(MOM_ID);
    });

    describe('when the office has been involved', () => {
      const asAdmin = { userId: ADMIN_ID, username: 'Admin User', email: 'admin@example.com', role: 'ADMIN' };
      const removeRow = (linkId) => authenticatedRequest('delete', `/api/parent-students/${linkId}`, asAdmin);

      it('a guardian the office removed stays removed: not listed, not re-added, not invited', async () => {
        const first = await writeAbout(bilal);
        const [row] = await rowsOf(bilal);
        expect((await removeRow(row.parent_student_link_id)).status).toBe(200);
        getResend().emails.send.mockClear();

        expect(await guardiansOf(bilal)).toEqual([]);
        const res = await authenticatedRequest('post', `/api/messaging/conversations/${first.body.data.conversation.conversationId}/messages`, asTeacher).field('body', 'One more thing.');
        expect(res.body.data.invites).toEqual([]);
        expect(await rowsOf(bilal)).toEqual([]);
        expect(getResend().emails.send).not.toHaveBeenCalled();
      });

      it('a teacher cannot type back in someone the office removed, and the office can restore them', async () => {
        await writeAbout(bilal);
        const [row] = await rowsOf(bilal);
        await removeRow(row.parent_student_link_id);

        const typed = await addGuardian(bilal, { name: 'Hana Test', email: 'hana@example.com', relation: 'Mother' });
        expect(typed.status).toBe(409);
        expect(typed.body.message).toMatch(/removed/i);

        const restored = await authenticatedRequest('post', '/api/parent-students', asAdmin)
          .send({ studentId: bilal, parentName: 'Hana Test', parentEmail: 'hana@example.com', relation: 'Mother' });
        expect(restored.status).toBe(201);
        await pool.query(`DELETE FROM parent_students WHERE student_id = $1`, [bilal]);
        expect((await guardiansOf(bilal)).map((g) => g.relation)).toEqual(['Mother']);
      });

      it('moving a guardian to a new address keeps the old address on the file from coming back', async () => {
        const added = await addGuardian(bilal, { name: 'Lina Test', email: 'lina@example.com', relation: 'Guardian' });
        expect(added.status).toBe(201);
        const saved = (await rowsOf(bilal)).find((r) => r.relation === 'Mother');
        const moved = await authenticatedRequest('patch', `/api/parent-students/${saved.parent_student_link_id}`, asAdmin)
          .send({ parentName: 'Hana Test', parentEmail: 'hana.new@example.com', relation: 'Mother' });
        expect(moved.status).toBe(200);
        expect((await guardiansOf(bilal)).map((g) => g.email).sort()).toEqual(['hana.new@example.com', 'lina@example.com']);
      });

      it('a guardian row the office entered is not editable by a teacher', async () => {
        const { rows: [row] } = await pool.query(
          `INSERT INTO parent_students (student_id, parent_name, parent_email, relation, school) VALUES ($1, 'Office Entry', 'office@example.com', 'Guardian', 'ALHAADIACADEMY') RETURNING parent_student_link_id`, [bilal]);
        const listed = (await guardiansOf(bilal)).find((g) => g.email === 'office@example.com');
        expect(listed.canEdit).toBe(false);
        expect((await authenticatedRequest('delete', `/api/messaging/guardians/${row.parent_student_link_id}`, asTeacher)).status).toBe(409);
      });

      it('when the file is corrected before anything was sent, the old address is dropped and never invited', async () => {
        await addGuardian(bilal, { name: 'Lina Test', email: 'lina@example.com', relation: 'Guardian' });
        await pool.query(`UPDATE students_all SET mother_email = 'hana.fixed@example.com' WHERE student_id = $1`, [bilal]);
        await writeAbout(bilal);
        const sent = getResend().emails.send.mock.calls.map(([e]) => e.to[0].toLowerCase()).sort();
        expect(sent).toEqual(['hana.fixed@example.com', 'lina@example.com']);
        expect((await pool.query(`SELECT COUNT(*)::int AS n FROM users WHERE LOWER(email) = 'hana@example.com'`)).rows[0].n).toBe(0);
      });

      it('text on the file that is not an email is ignored', async () => {
        const kid = await fileStudent('Ali Test', { mother: 'Mix Up', motherEmail: 'N/A', father: 'Two Boxes', fatherEmail: 'a@example.com / b@example.com' });
        expect(await guardiansOf(kid)).toEqual([]);
        await addGuardian(kid, { name: 'Lina Test', email: 'lina@example.com', relation: 'Guardian' });
        expect((await rowsOf(kid)).map((r) => r.parent_email)).toEqual(['lina@example.com']);
        expect((await pool.query(`SELECT COUNT(*)::int AS n FROM users WHERE email = 'N/A'`)).rows[0].n).toBe(0);
      });
    });

    describe('adding a guardian by hand', () => {
      const lina = { name: ' Lina Test ', email: ' Lina@Example.com ', relation: 'Grandparent' };

      it('adds them beside the parents on the file, marked as having no account, and editable', async () => {
        const res = await addGuardian(bilal, lina);
        expect(res.status).toBe(201);
        expect(res.body.data.guardians.map((g) => [g.name, g.relation, g.email, g.hasAccount, g.canEdit])).toEqual(expect.arrayContaining([
          ['Hana Test', 'Mother', 'Hana@Example.com', false, false],
          ['Lina Test', 'Grandparent', 'Lina@Example.com', false, true],
        ]));
      });

      it('keeps the parent on the file in the guardian rows, so grade emails do not stop reaching them', async () => {
        await addGuardian(bilal, lina);
        const { selectGuardianEmailsByStudent } = require('../../../queries/assessmentPublish.queries');
        const { rows } = await pool.query(selectGuardianEmailsByStudent, [[bilal]]);
        expect(rows[0].guardian_emails.map((e) => e.toLowerCase()).sort()).toEqual(['hana@example.com', 'lina@example.com']);
      });

      it('gets the first message as an invite, and from then on can only be changed by the office', async () => {
        const added = await addGuardian(bilal, lina);
        const linkId = added.body.data.guardians.find((g) => g.name === 'Lina Test').linkId;
        await writeAbout(bilal);
        const sent = getResend().emails.send.mock.calls.map(([e]) => e.to[0]).sort();
        expect(sent).toEqual(['Hana@Example.com', 'Lina@Example.com']);
        expect((await authenticatedRequest('delete', `/api/messaging/guardians/${linkId}`, asTeacher)).status).toBe(409);
        expect((await authenticatedRequest('patch', `/api/messaging/guardians/${linkId}`, asTeacher).send({ ...lina, email: 'typo@example.com' })).status).toBe(409);
      });

      it('can be corrected and removed before anything is sent', async () => {
        const added = await addGuardian(bilal, lina);
        const linkId = added.body.data.guardians.find((g) => g.name === 'Lina Test').linkId;

        const edited = await authenticatedRequest('patch', `/api/messaging/guardians/${linkId}`, asTeacher).send({ name: 'Lina Corrected', email: 'lina.c@example.com', relation: 'Guardian' });
        expect(edited.status).toBe(200);
        expect(edited.body.data.guardians).toEqual(expect.arrayContaining([expect.objectContaining({ linkId, name: 'Lina Corrected', email: 'lina.c@example.com', relation: 'Guardian', canEdit: true })]));

        const removed = await authenticatedRequest('delete', `/api/messaging/guardians/${linkId}`, asTeacher);
        expect(removed.status).toBe(200);
        expect(removed.body.data.guardians.map((g) => g.name)).toEqual(['Hana Test']);
      });

      it('the parents on the file stay read-only here, even once saved as rows', async () => {
        const added = await addGuardian(bilal, lina);
        const saved = (await rowsOf(bilal)).find((r) => r.relation === 'Mother');
        expect(added.body.data.guardians.find((g) => g.name === 'Hana Test').canEdit).toBe(false);
        expect((await authenticatedRequest('delete', `/api/messaging/guardians/${saved.parent_student_link_id}`, asTeacher)).status).toBe(409);
      });

      it('refuses an address already on file for this student', async () => {
        expect((await addGuardian(bilal, { ...lina, email: 'HANA@example.com' })).status).toBe(409);
        await addGuardian(bilal, lina);
        expect((await addGuardian(bilal, { ...lina, name: 'Lina Again' })).status).toBe(409);
      });

      it('an edit cannot take an address already on file', async () => {
        const added = await addGuardian(bilal, lina);
        const linkId = added.body.data.guardians.find((g) => g.name === 'Lina Test').linkId;
        expect((await authenticatedRequest('patch', `/api/messaging/guardians/${linkId}`, asTeacher).send({ ...lina, email: 'hana@example.com' })).status).toBe(409);
        // Keeping their own address is not a clash.
        expect((await authenticatedRequest('patch', `/api/messaging/guardians/${linkId}`, asTeacher).send({ ...lina, name: 'Lina New' })).status).toBe(200);
      });

      it("refuses a child's own login address", async () => {
        await user('550e8400-e29b-41d4-a716-446655440079', 'kid.two@example.com', 'Kid Two', 'STUDENT');
        expect((await addGuardian(bilal, { ...lina, email: 'kid.two@example.com' })).status).toBe(400);
      });

      it('needs a name, a real email and a relation', async () => {
        expect((await addGuardian(bilal, { ...lina, name: '  ' })).status).toBe(400);
        expect((await addGuardian(bilal, { ...lina, email: 'not-an-email' })).status).toBe(400);
        expect((await addGuardian(bilal, { ...lina, relation: '' })).status).toBe(400);
        expect((await authenticatedRequest('post', '/api/messaging/students/not-a-uuid/guardians', asTeacher).send(lina)).status).toBe(400);
      });

      it('is open to staff who can write about the student, and no one else', async () => {
        const OUTSIDER_ID = '550e8400-e29b-41d4-a716-446655440080';
        await user(OUTSIDER_ID, 'outsider@example.com', 'Out Sider', 'TEACHER');
        const asOutsider = { userId: OUTSIDER_ID, username: 'Out Sider', email: 'outsider@example.com', role: 'TEACHER' };
        expect((await addGuardian(bilal, lina, asOutsider)).status).toBe(403);
        expect((await addGuardian(bilal, lina, asMom)).status).toBe(403);

        const added = await addGuardian(bilal, lina, asPrincipal);
        expect(added.status).toBe(201);
        const linkId = added.body.data.guardians.find((g) => g.name === 'Lina Test').linkId;
        expect((await authenticatedRequest('patch', `/api/messaging/guardians/${linkId}`, asOutsider).send(lina)).status).toBe(403);
        expect((await authenticatedRequest('delete', `/api/messaging/guardians/${linkId}`, asOutsider)).status).toBe(403);
        expect((await authenticatedRequest('delete', `/api/messaging/guardians/${linkId}`, asMom)).status).toBe(403);
      });

      it("reads another school's student and guardian as not found", async () => {
        const otherYear = await pool.query(`SELECT school_year_id FROM school_years WHERE school <> 'ALHAADIACADEMY' LIMIT 1`);
        const { rows: [other] } = await pool.query(
          `INSERT INTO students (name, grade, school, school_year_id) VALUES ('Far Away', '6', 'PLAYGROUND', $1) RETURNING student_id`, [otherYear.rows[0]?.school_year_id ?? null]);
        const { rows: [link] } = await pool.query(
          `INSERT INTO parent_students (student_id, parent_name, parent_email, relation, school) VALUES ($1, 'Far Parent', 'far@example.com', 'Guardian', 'PLAYGROUND') RETURNING parent_student_link_id`, [other.student_id]);
        expect((await addGuardian(other.student_id, lina, asPrincipal)).status).toBe(404);
        expect((await authenticatedRequest('delete', `/api/messaging/guardians/${link.parent_student_link_id}`, asPrincipal)).status).toBe(404);
      });
    });
  });

  describe('email digests', () => {
    const notifier = require('../../../services/messageNotifier');
    const { getResend } = require('../../../utils/emailUtils');
    // Postgres keeps microseconds and a JS Date keeps milliseconds. Pin a non-zero
    // microsecond part (idempotent) so every run exercises the precision gap.
    const withMicros = (id) => pool.query(
      `UPDATE messages SET created_at = date_trunc('milliseconds', created_at) + interval '228 microseconds' WHERE conversation_id = $1`, [id]);
    const makeDue = (id) => pool.query(
      `UPDATE message_email_jobs SET send_after = NOW() - interval '1 minute' WHERE conversation_id = $1 AND status = 'pending'`, [id]);
    const pending = async (id) => (await pool.query(
      `SELECT COUNT(*)::int AS n FROM message_email_jobs WHERE conversation_id = $1 AND status = 'pending'`, [id])).rows[0].n;

    it('emails each message once: a microsecond timestamp never re-queues it, and a later message gets its own email', async () => {
      const send = getResend().emails.send;
      send.mockClear();
      const id = (await start(asMom, publishedId, 'First question')).body.data.conversation.conversationId;
      await withMicros(id);
      await makeDue(id);
      expect(await notifier.drainAll()).toBe(3);
      expect(send.mock.calls.map(([email]) => email.to[0]).sort()).toEqual(['co@example.com', 'dad@example.com', 'teacher@example.com']);

      // No follow-up job is queued, so the same email never goes out again...
      expect(await pending(id)).toBe(0);
      await makeDue(id);
      expect(await notifier.drainAll()).toBe(0);
      expect(send).toHaveBeenCalledTimes(3);
      // ...because last_emailed_at is the rendered message's exact timestamp.
      const exact = await pool.query(
        `SELECT COUNT(*)::int AS n FROM conversation_participants cp
         JOIN messages m ON m.conversation_id = cp.conversation_id AND m.kind = 'message'
         WHERE cp.conversation_id = $1 AND cp.user_id = ANY($2::uuid[]) AND cp.last_emailed_at = m.created_at`,
        [id, [DAD_ID, TEACHER_ID, CO_TEACHER_ID]]);
      expect(exact.rows[0].n).toBe(3);

      // A message posted after the send gets its own email, holding only the new message.
      send.mockClear();
      expect((await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asMom).field('body', 'Follow-up question')).status).toBe(201);
      await withMicros(id);
      await makeDue(id);
      expect(await notifier.drainAll()).toBe(3);
      expect(send).toHaveBeenCalledTimes(3);
      for (const [email] of send.mock.calls) {
        expect(email.subject).toBe("Mom Test sent a message about Amina Test's Unit 3 Quiz");
        expect(email.html).toContain('Follow-up question');
        expect(email.html).not.toContain('First question');
      }
      expect(await pending(id)).toBe(0);
      await makeDue(id);
      expect(await notifier.drainAll()).toBe(0);
      expect(send).toHaveBeenCalledTimes(3);
    }, 30000);
  });

  describe('email digests', () => {
    const notifier = require('../../../services/messageNotifier');
    const { getResend } = require('../../../utils/emailUtils');
    // Postgres keeps microseconds and a JS Date keeps milliseconds. Pin a non-zero
    // microsecond part (idempotent) so every run exercises the precision gap.
    const withMicros = (id) => pool.query(
      `UPDATE messages SET created_at = date_trunc('milliseconds', created_at) + interval '228 microseconds' WHERE conversation_id = $1`, [id]);
    const makeDue = (id) => pool.query(
      `UPDATE message_email_jobs SET send_after = NOW() - interval '1 minute' WHERE conversation_id = $1 AND status = 'pending'`, [id]);
    const pending = async (id) => (await pool.query(
      `SELECT COUNT(*)::int AS n FROM message_email_jobs WHERE conversation_id = $1 AND status = 'pending'`, [id])).rows[0].n;

    it('emails each message once: a microsecond timestamp never re-queues it, and a later message gets its own email', async () => {
      const send = getResend().emails.send;
      send.mockClear();
      const id = (await start(asMom, publishedId, 'First question')).body.data.conversation.conversationId;
      await withMicros(id);
      await makeDue(id);
      expect(await notifier.drainAll()).toBe(3);
      expect(send.mock.calls.map(([email]) => email.to[0]).sort()).toEqual(['co@example.com', 'dad@example.com', 'teacher@example.com']);

      // No follow-up job is queued, so the same email never goes out again...
      expect(await pending(id)).toBe(0);
      await makeDue(id);
      expect(await notifier.drainAll()).toBe(0);
      expect(send).toHaveBeenCalledTimes(3);
      // ...because last_emailed_at is the rendered message's exact timestamp.
      const exact = await pool.query(
        `SELECT COUNT(*)::int AS n FROM conversation_participants cp
         JOIN messages m ON m.conversation_id = cp.conversation_id AND m.kind = 'message'
         WHERE cp.conversation_id = $1 AND cp.user_id = ANY($2::uuid[]) AND cp.last_emailed_at = m.created_at`,
        [id, [DAD_ID, TEACHER_ID, CO_TEACHER_ID]]);
      expect(exact.rows[0].n).toBe(3);

      // A message posted after the send gets its own email, holding only the new message.
      send.mockClear();
      expect((await authenticatedRequest('post', `/api/messaging/conversations/${id}/messages`, asMom).field('body', 'Follow-up question')).status).toBe(201);
      await withMicros(id);
      await makeDue(id);
      expect(await notifier.drainAll()).toBe(3);
      expect(send).toHaveBeenCalledTimes(3);
      for (const [email] of send.mock.calls) {
        expect(email.subject).toBe("Mom Test sent a message about Amina Test's Unit 3 Quiz");
        expect(email.html).toContain('Follow-up question');
        expect(email.html).not.toContain('First question');
      }
      expect(await pending(id)).toBe(0);
      await makeDue(id);
      expect(await notifier.drainAll()).toBe(0);
      expect(send).toHaveBeenCalledTimes(3);
    }, 30000);
  });
});
