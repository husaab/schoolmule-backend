// A set-password link opens the account it was made for, so it may only ever
// be emailed to that account's own address. This walks the way round found in
// review: a guardian link is pointed at someone's pending account with the
// office person's own mailbox typed beside it, and the invite is resent.
// Synthetic identities only.

const mockSend = jest.fn();
jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: (...args) => mockSend(...args) } })),
}));

const request = require('supertest');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const notifier = require('../../../services/messageNotifier');

const OWNER = 'owner@example.test';
const MAILBOX = 'my.own.mailbox@example.test';
const OFFICE_ID = '550e8400-e29b-41d4-a716-446655440080';
const PENDING_ADMIN_ID = '550e8400-e29b-41d4-a716-446655440081';
const FAR_PARENT_ID = '550e8400-e29b-41d4-a716-446655440082';
const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440086';
const TEACHER_ID = '550e8400-e29b-41d4-a716-446655440083';
const ROLE_ID = '77777777-7777-4777-8777-777777777780';
const SCHOOL = 'ALHAADIACADEMY';
// Manages users, and nothing more: not an administrator.
const asOffice = { userId: OFFICE_ID, username: 'Test Office', email: 'office@example.test', role: 'TEACHER' };

describe('Integration: a set-password link only goes to the account it opens', () => {
  let app, pool, yearId, first, second;
  const ownerBefore = process.env.PLATFORM_OWNER_EMAILS;

  beforeAll(() => { app = getApp(); pool = getTestPool(); process.env.PLATFORM_OWNER_EMAILS = OWNER; });
  afterAll(() => {
    if (ownerBefore === undefined) delete process.env.PLATFORM_OWNER_EMAILS;
    else process.env.PLATFORM_OWNER_EMAILS = ownerBefore;
  });

  const user = (id, email, first_, last, role, { password = 'hashed', school = SCHOOL, roleId = null } = {}) => pool.query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school, staff_role_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true, $9)`,
    [id, email, `${first_} ${last}`, password, first_, last, school, role, roleId]);
  const student = async (name) => (await pool.query(
    `INSERT INTO students (name, grade, school, school_year_id, homeroom_teacher_id) VALUES ($1, '2', $2, $3, $4) RETURNING student_id`,
    [name, SCHOOL, yearId, OFFICE_ID])).rows[0].student_id;
  const accountsAt = async (email) => (await pool.query('SELECT user_id FROM users WHERE LOWER(email) = LOWER($1)', [email])).rows.map((r) => r.user_id);

  const addLink = (body) => authenticatedRequest('post', '/api/parent-students', asOffice).send({ relation: 'Mother', ...body });
  const editLink = (id, body) => authenticatedRequest('patch', `/api/parent-students/${id}`, asOffice).send({ relation: 'Mother', ...body });
  const writeAbout = (studentId) => authenticatedRequest('post', '/api/messaging/conversations', asOffice)
    .field('studentId', studentId).field('teacherId', OFFICE_ID).field('title', 'Hello').field('body', 'A first message.');
  const resend = (linkId) => authenticatedRequest('post', `/api/messaging/conversations/invites/${linkId}/resend`, asOffice);
  // Every set-password link that went out, with who it went to.
  const linksSent = () => mockSend.mock.calls.map(([m]) => ({
    to: [m.to].flat(), token: /reset-password\?token=([0-9a-f-]{36})/.exec(m.html)?.[1],
  })).filter((m) => m.token);
  const setPassword = (token) => request(app).post('/api/auth/reset-password').send({ token, newPassword: 'a-new-password' });

  beforeEach(async () => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({ data: { id: 'email-1' } });
    yearId = (await pool.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active LIMIT 1', [SCHOOL])).rows[0].school_year_id;
    await pool.query(`INSERT INTO staff_roles (role_id, school, name, permissions) VALUES ($1, $2, 'Office', $3)`, [ROLE_ID, SCHOOL, ['users']]);
    await user(OFFICE_ID, asOffice.email, 'Test', 'Office', 'TEACHER', { roleId: ROLE_ID });
    await user(PENDING_ADMIN_ID, 'new.admin@example.test', 'New', 'Admin', 'ADMIN', { password: '!' });
    await user(TEACHER_ID, 'teacher@example.test', 'Test', 'Teacher', 'TEACHER');
    await user(FAR_PARENT_ID, 'far.parent@example.test', 'Far', 'Parent', 'PARENT', { school: 'PLAYGROUND' });
    first = await student('First Pupil');
    second = await student('Second Pupil');
  });

  const linkRow = async (id) => (await pool.query('SELECT parent_id, parent_email FROM parent_students WHERE parent_student_link_id = $1', [id])).rows[0];
  // A guardian row as an older version of the app could have saved it.
  const forceLink = async (studentId, parentId, email) => (await pool.query(
    `INSERT INTO parent_students (student_id, parent_id, parent_name, parent_email, relation, school) VALUES ($1, $2, 'Some One', $3, 'Mother', $4) RETURNING parent_student_link_id`,
    [studentId, parentId, email, SCHOOL])).rows[0].parent_student_link_id;

  // Each step is stopped; the database is then set to what it would have left
  // behind, so the next step is tried as if this one had worked.
  it("walks the way round to the platform owner's address: no account for it, and no link in anyone else's mailbox", async () => {
    // 1. A contact with the owner's address, then a message to that family.
    expect((await addLink({ studentId: first, parentName: 'Some One', parentEmail: 'Owner@Example.test' })).status).toBe(201);
    const wrote = await writeAbout(first);
    expect(wrote.status).toBe(201);
    expect(wrote.body.data.invites).toEqual([expect.objectContaining({ status: 'skipped' })]);
    expect(await accountsAt(OWNER)).toEqual([]);
    expect(linksSent()).toEqual([]);

    // 2. Had there been one: another child's link to it, with the office person's own mailbox beside it.
    const ACCOUNT = '550e8400-e29b-41d4-a716-446655440084';
    await user(ACCOUNT, OWNER, 'Some', 'One', 'PARENT', { password: '!' });
    const link = await addLink({ studentId: second, parentId: ACCOUNT, parentName: 'Some One', parentEmail: MAILBOX });
    expect(link.status).toBe(201); // a parent at this school may be linked; the typed address opens nothing

    // 3 and 4. The link goes to the account's own address, so the office person never gets a way in.
    expect((await resend(link.body.data.parentStudentLinkId)).status).toBe(200);
    expect(linksSent().map((l) => l.to)).toEqual([[OWNER]]);
    expect(mockSend.mock.calls.some(([m]) => [m.to].flat().includes(MAILBOX))).toBe(false);
  });

  it("never opens a pending administrator's invite to someone who manages users", async () => {
    const refused = await addLink({ studentId: first, parentId: PENDING_ADMIN_ID, parentEmail: MAILBOX });
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ status: 'failed', message: "This person hasn't set up their staff account yet. You can link them once they have." });

    const contact = (await addLink({ studentId: first, parentName: 'Some One', parentEmail: MAILBOX })).body.data.parentStudentLinkId;
    expect((await editLink(contact, { parentId: PENDING_ADMIN_ID, parentEmail: MAILBOX })).status).toBe(400);
    expect((await linkRow(contact)).parent_id).toBeNull();

    // A link saved before this rule: the invite still reaches only them.
    const old = await forceLink(second, PENDING_ADMIN_ID, MAILBOX);
    expect((await resend(old)).status).toBe(200);
    expect(linksSent().map((l) => l.to)).toEqual([['new.admin@example.test']]);
    // And the office can still correct a phone number on it.
    expect((await editLink(old, { parentId: PENDING_ADMIN_ID, parentNumber: '416-555-0100' })).status).toBe(200);
  });

  it("refuses to point a link at another school's parent, new or edited", async () => {
    expect((await addLink({ studentId: first, parentId: FAR_PARENT_ID })).status).toBe(404);
    const contact = (await addLink({ studentId: first, parentName: 'Near Parent', parentEmail: 'near@example.test' })).body.data.parentStudentLinkId;
    const res = await editLink(contact, { parentId: FAR_PARENT_ID, parentEmail: 'near@example.test' });
    expect(res.status).toBe(404);
    expect(res.body.status).toBe('failed');
    expect(await linkRow(contact)).toEqual({ parent_id: null, parent_email: 'near@example.test' });
    // An id no account has reads the same.
    expect((await editLink(contact, { parentId: '550e8400-e29b-41d4-a716-446655440099' })).status).toBe(404);
  });

  it('still links a teacher who has joined to their own child, new or edited', async () => {
    expect((await addLink({ studentId: first, parentId: TEACHER_ID })).status).toBe(201);
    const contact = (await addLink({ studentId: second, parentName: 'Test Teacher', parentEmail: 'teacher@example.test' })).body.data.parentStudentLinkId;
    expect((await editLink(contact, { parentId: TEACHER_ID })).status).toBe(200);
    expect((await linkRow(contact)).parent_id).toBe(TEACHER_ID);
  });

  it("still links the founder of a school that made itself, who is in before they choose a password", async () => {
    await pool.query("UPDATE users SET last_login_at = NOW() WHERE user_id = $1", [PENDING_ADMIN_ID]);
    expect((await addLink({ studentId: first, parentId: PENDING_ADMIN_ID })).status).toBe(201);
  });

  it('invites an ordinary guardian and resends it, both to their own address, and the link opens their account', async () => {
    await addLink({ studentId: first, parentName: 'Real Guardian', parentEmail: 'Guardian@example.test' });
    const wrote = await writeAbout(first);
    expect(wrote.body.data.invites).toEqual([expect.objectContaining({ status: 'invited' })]);
    expect(linksSent().map((l) => l.to)).toEqual([['Guardian@example.test']]);

    const { linkId } = wrote.body.data.invites[0];
    mockSend.mockClear();
    await pool.query("UPDATE parent_students SET invited_at = NOW() - interval '2 hours' WHERE parent_student_link_id = $1", [linkId]);
    expect((await resend(linkId)).status).toBe(200);
    const [again] = linksSent();
    expect(again.to).toEqual(['Guardian@example.test']);

    const opened = await setPassword(again.token);
    expect(opened.status).toBe(200);
    expect(opened.body.data).toMatchObject({ email: 'Guardian@example.test', role: 'PARENT' });
  });

  it('makes no second account for an address another school has in other capitals', async () => {
    await addLink({ studentId: first, parentName: 'Far Parent', parentEmail: 'Far.Parent@example.test' });
    const wrote = await writeAbout(first);
    expect(wrote.status).toBe(201);
    expect(wrote.body.data.invites).toEqual([expect.objectContaining({ status: 'skipped' })]);
    expect(await accountsAt('far.parent@example.test')).toEqual([FAR_PARENT_ID]);
    expect(linksSent()).toEqual([]);
  });

  it("sends no announcement invite to an address that is no longer the account's", async () => {
    const PARENT_ID = '550e8400-e29b-41d4-a716-446655440085';
    await user(PARENT_ID, 'old.address@example.test', 'Moved', 'Parent', 'PARENT', { password: '!' });
    await forceLink(first, PARENT_ID, 'old.address@example.test');
    const posted = await authenticatedRequest('post', '/api/announcements', { userId: ADMIN_ID, username: 'Test Admin', email: 'admin@example.test', role: 'ADMIN' })
      .field('scope', 'grade').field('grade', '2').field('title', 'Trip').field('body', 'A note.');
    expect(posted.status).toBe(201);
    await pool.query("UPDATE users SET email = 'new.address@example.test' WHERE user_id = $1", [PARENT_ID]);
    await pool.query('UPDATE announcement_email_jobs SET send_after = NOW()');
    await notifier.drainAnnouncements();
    expect(linksSent()).toEqual([]);
    const { rows } = await pool.query('SELECT status, last_error FROM announcement_email_jobs');
    expect(rows).toEqual([{ status: 'skipped', last_error: 'address changed' }]);
  });
});
