// Mock Resend so no real email is sent
jest.mock('resend', () => ({
  Resend: jest.fn(() => ({
    emails: {
      send: jest.fn().mockResolvedValue({ data: { id: 'email-123' }, error: null }),
    },
  })),
}));

// Mock the PDF generator so Puppeteer never launches in unit tests
jest.mock('../../../utils/pdfGenerator', () => ({
  createPDFBuffer: jest.fn().mockResolvedValue(Buffer.from('pdf')),
  createPDFBuffers: jest.fn((htmls) =>
    Promise.resolve((htmls || []).map(() => Buffer.from('pdf'))),
  ),
}));

// What a print shares (the school's details and images, and the design it
// prints with) comes from one place; a fixed answer keeps these tests to the
// queries of the endpoints themselves. Its own reads are covered in
// services/certificates/{context,templates}.test.js.
jest.mock('../../../services/certificates/templates', () => {
  const actual = jest.requireActual('../../../services/certificates/templates');
  const { designFor } = jest.requireActual('../../../services/certificates/design');
  return {
    ...actual,
    certificateSetup: jest.fn(async (view, { paper } = {}) => ({
      school: { code: view.school, name: 'Test School', principal: 'Pat Principal', timezone: 'America/Toronto' },
      assets: { logo: null, principalSignature: null, stamp: null },
      design: designFor(view.school, { paper }),
      template: null,
      issuedAt: new Date('2026-12-16T17:00:00Z'),
    })),
  };
});

// Mock the evaluator so we control which students "qualify"
jest.mock('../../../services/studentViewEvaluator', () => ({
  evaluateView: jest.fn(),
}));

const request = require('supertest');
const { getApp } = require('../../helpers/testApp');
const { mockAdminUser, mockTeacherUser, TEST_SCHOOL } = require('../../helpers/mockAuth');
const { mockQueryResponse } = require('../../helpers/mockDb');
const { buildSchoolRow } = require('../../helpers/factories');
const { evaluateView } = require('../../../services/studentViewEvaluator');
const { createPDFBuffer, createPDFBuffers } = require('../../../utils/pdfGenerator');
const { certificateSetup } = require('../../../services/certificates/templates');

const studentViewCache = require('../../../services/studentViewCache');

const app = getApp();

// Each test decides who qualifies: no answer is carried over from the one before.
beforeEach(() => studentViewCache.clear());

const VIEW_ID = '11111111-1111-1111-1111-111111111111';
const url = `/api/student-views/${VIEW_ID}/email`;

const buildView = (overrides = {}) => ({
  view_id: VIEW_ID,
  school: TEST_SCHOOL,
  owner_user_id: null,
  name: 'Academic Excellence',
  description: 'Students with an overall average of 85% or higher.',
  is_shared: true,
  is_system: true,
  criteria: { termScope: 'active', thresholdPercent: 85, aggregationMode: 'overall_avg' },
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  ...overrides,
});

const buildEvaluated = (overrides = {}) => ({
  studentId: 's1',
  studentName: 'Alice Adams',
  grade: '5',
  homeroomTeacherId: null,
  perTerm: {},
  qualified: true,
  displayMetric: 91.234,
  ...overrides,
});

describe('POST /api/student-views/:viewId/email', () => {
  it('returns 400 when studentIds is missing', async () => {
    const token = mockAdminUser();
    const res = await request(app).post(url).set('Authorization', `Bearer ${token}`).send({});
    expect(res.status).toBe(400);
    expect(res.body.status).toBe('failed');
  });

  it('returns 401 without an auth token', async () => {
    const res = await request(app).post(url).send({ studentIds: ['s1'] });
    expect(res.status).toBe(401);
  });

  it('returns 404 when the view does not exist', async () => {
    const token = mockAdminUser();
    mockQueryResponse([]); // selectViewById -> none
    const res = await request(app)
      .post(url)
      .set('Authorization', `Bearer ${token}`)
      .send({ studentIds: ['s1'] });
    expect(res.status).toBe(404);
  });

  it('returns 403 when the caller cannot access the view', async () => {
    const token = mockAdminUser();
    // Private, owned by someone else, not system -> forbidden
    mockQueryResponse([buildView({ is_system: false, is_shared: false, owner_user_id: 'someone-else' })]);
    const res = await request(app)
      .post(url)
      .set('Authorization', `Bearer ${token}`)
      .send({ studentIds: ['s1'] });
    expect(res.status).toBe(403);
  });

  it('returns 400 when no selected students currently qualify', async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView()]); // selectViewById
    evaluateView.mockResolvedValue([]); // nobody qualifies
    const res = await request(app)
      .post(url)
      .set('Authorization', `Bearer ${token}`)
      .send({ studentIds: ['s1'] });
    expect(res.status).toBe(400);
  });

  it('sends a certificate email and logs it on success', async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView()]); // selectViewById
    evaluateView.mockResolvedValue([buildEvaluated()]);
    mockQueryResponse([
      { student_id: 's1', name: 'Alice Adams', grade: '5', school: TEST_SCHOOL, mother_email: 'mom@test.com', father_email: 'dad@test.com' },
    ]); // selectStudentEmailsByIds
    mockQueryResponse([buildSchoolRow()]); // selectSchoolByCode
    mockQueryResponse([{ id: 'log-1', sent_at: new Date().toISOString() }]); // createStudentViewCertificateEmail

    const res = await request(app)
      .post(url)
      .set('Authorization', `Bearer ${token}`)
      .send({ studentIds: ['s1'], customHeader: 'Congratulations!', customMessage: 'Well done.' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('completed');
    expect(res.body.summary).toMatchObject({ total: 1, sent: 1, failed: 0 });
    expect(res.body.results[0]).toMatchObject({ studentId: 's1', status: 'success' });
    expect(res.body.results[0].sentTo).toEqual(['mom@test.com', 'dad@test.com']);

    // One certificate per sendable student, drawn with the school's details
    // (the schools row the endpoint already read is handed to the loader).
    const [htmls, options] = createPDFBuffers.mock.calls.at(-1);
    expect(htmls).toHaveLength(1);
    expect(htmls[0]).toContain('Alice Adams');
    expect(htmls[0]).toContain('Pat Principal');
    expect(options).toMatchObject({ preferCSSPageSize: true });
    expect(certificateSetup.mock.calls.at(-1)[1].schoolInfo).toMatchObject({ school_code: buildSchoolRow().school_code });
  });

  it('continues the batch and reports students with no parent email as failed', async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView()]); // selectViewById
    evaluateView.mockResolvedValue([
      buildEvaluated({ studentId: 's1', studentName: 'Alice Adams' }),
      buildEvaluated({ studentId: 's2', studentName: 'Bob Brown' }),
    ]);
    mockQueryResponse([
      { student_id: 's1', name: 'Alice Adams', grade: '5', school: TEST_SCHOOL, mother_email: 'mom@test.com', father_email: null },
      { student_id: 's2', name: 'Bob Brown', grade: '6', school: TEST_SCHOOL, mother_email: null, father_email: null },
    ]); // selectStudentEmailsByIds
    mockQueryResponse([buildSchoolRow()]); // selectSchoolByCode
    mockQueryResponse([{ id: 'log-1', sent_at: new Date().toISOString() }]); // createStudentViewCertificateEmail (s1 only)

    const res = await request(app)
      .post(url)
      .set('Authorization', `Bearer ${token}`)
      .send({ studentIds: ['s1', 's2'] });

    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ total: 2, sent: 1, failed: 1 });
    const bob = res.body.results.find((r) => r.studentId === 's2');
    expect(bob.status).toBe('failed');
    expect(bob.error).toMatch(/parent email/i);
  });
});

describe('POST /api/student-views/:viewId/email/student/:studentId', () => {
  const singleUrl = `/api/student-views/${VIEW_ID}/email/student/s1`;

  it('returns 400 when no recipient email is provided', async () => {
    const token = mockAdminUser();
    const res = await request(app)
      .post(singleUrl)
      .set('Authorization', `Bearer ${token}`)
      .send({ emailAddresses: [] });
    expect(res.status).toBe(400);
  });

  it('returns 401 without an auth token', async () => {
    const res = await request(app).post(singleUrl).send({ emailAddresses: ['mom@test.com'] });
    expect(res.status).toBe(401);
  });

  it('returns 404 when the view does not exist', async () => {
    const token = mockAdminUser();
    mockQueryResponse([]); // selectViewById -> none
    const res = await request(app)
      .post(singleUrl)
      .set('Authorization', `Bearer ${token}`)
      .send({ emailAddresses: ['mom@test.com'] });
    expect(res.status).toBe(404);
  });

  it('returns 400 when the student does not qualify for the view', async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView()]); // selectViewById
    evaluateView.mockResolvedValue([buildEvaluated({ studentId: 'other' })]); // s1 not present
    const res = await request(app)
      .post(singleUrl)
      .set('Authorization', `Bearer ${token}`)
      .send({ emailAddresses: ['mom@test.com'] });
    expect(res.status).toBe(400);
  });

  it('sends to the explicit recipient and logs the send', async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView()]); // selectViewById
    evaluateView.mockResolvedValue([buildEvaluated({ studentId: 's1', studentName: 'Alice Adams' })]);
    mockQueryResponse([buildSchoolRow()]); // selectSchoolByCode
    mockQueryResponse([{ id: 'log-1', sent_at: new Date().toISOString() }]); // createStudentViewCertificateEmail

    const res = await request(app)
      .post(singleUrl)
      .set('Authorization', `Bearer ${token}`)
      .send({ emailAddresses: ['mom@test.com'], customMessage: 'So proud!' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.sentTo).toEqual(['mom@test.com']);
    expect(res.body.data.id).toBe('log-1');
  });
});

describe('POST /api/student-views/:viewId/certificates.pdf', () => {
  const pdfUrl = `/api/student-views/${VIEW_ID}/certificates.pdf`;

  it('returns 400 when studentIds is missing', async () => {
    const token = mockAdminUser();
    const res = await request(app).post(pdfUrl).set('Authorization', `Bearer ${token}`).send({});
    expect(res.status).toBe(400);
  });

  it('returns 403 when the caller cannot access the view', async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView({ is_system: false, is_shared: false, owner_user_id: 'someone-else' })]);
    const res = await request(app).post(pdfUrl).set('Authorization', `Bearer ${token}`).send({ studentIds: ['s1'] });
    expect(res.status).toBe(403);
  });

  it('downloads one PDF with a page per selected student, on Letter', async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView()]); // selectViewById
    evaluateView.mockResolvedValue([
      buildEvaluated(),
      buildEvaluated({ studentId: 's2', studentName: 'Bob Brown' }),
      buildEvaluated({ studentId: 's3', studentName: 'Not Selected' }),
    ]);

    const res = await request(app).post(pdfUrl).set('Authorization', `Bearer ${token}`).send({ studentIds: ['s1', 's2'] });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/pdf/);
    expect(res.headers['content-disposition']).toContain('Academic_Excellence_certificates.pdf');
    const [html, options] = createPDFBuffer.mock.calls.at(-1);
    expect(html.match(/<section class="certificate /g)).toHaveLength(2);
    expect(html).toContain('Bob Brown');
    expect(html).not.toContain('Not Selected');
    // The school's name, never its code.
    expect(html).toContain('Test School');
    expect(html).not.toContain(`>${TEST_SCHOOL}<`);
    expect(html).toContain('Achieved Average: <strong>91.23%</strong>');
    expect(html).toContain('@page { size: 11in 8.5in; margin: 0; }');
    expect(options).toMatchObject({ preferCSSPageSize: true });
  });

  it('prints with the template picked for this print', async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView({ certificate_template_id: 'view-template' })]); // selectViewById
    evaluateView.mockResolvedValue([buildEvaluated()]);
    const templateId = '22222222-2222-4222-8222-222222222222';

    const res = await request(app).post(pdfUrl).set('Authorization', `Bearer ${token}`).send({ studentIds: ['s1'], templateId });

    expect(res.status).toBe(200);
    const [view, options] = certificateSetup.mock.calls.at(-1);
    expect(view.certificate_template_id).toBe('view-template');
    expect(options).toMatchObject({ templateId });
  });

  it('prints on A4 when asked', async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView()]); // selectViewById
    evaluateView.mockResolvedValue([buildEvaluated()]);

    const res = await request(app).post(pdfUrl).set('Authorization', `Bearer ${token}`).send({ studentIds: ['s1'], paper: 'a4' });

    expect(res.status).toBe(200);
    expect(createPDFBuffer.mock.calls.at(-1)[0]).toContain('@page { size: 297mm 210mm; margin: 0; }');
  });
});

describe('PUT /api/student-views/:viewId/certificate-template', () => {
  const rememberUrl = `/api/student-views/${VIEW_ID}/certificate-template`;
  const TEMPLATE_ID = '22222222-2222-4222-8222-222222222222';

  it('refuses something that is not a template id', async () => {
    const token = mockAdminUser();
    const res = await request(app).put(rememberUrl).set('Authorization', `Bearer ${token}`).send({ templateId: 'nope' });
    expect(res.status).toBe(400);
  });

  it("refuses a view the caller can't edit", async () => {
    const token = mockTeacherUser();
    mockQueryResponse([buildView()]); // a system view: admins only
    const res = await request(app).put(rememberUrl).set('Authorization', `Bearer ${token}`).send({ templateId: TEMPLATE_ID });
    expect(res.status).toBe(403);
  });

  it("answers 404 for a template that isn't the school's", async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView()]); // selectViewById
    mockQueryResponse([]); // selectTemplate -> none
    const res = await request(app).put(rememberUrl).set('Authorization', `Bearer ${token}`).send({ templateId: TEMPLATE_ID });
    expect(res.status).toBe(404);
  });

  it('remembers the template, and null goes back to the default', async () => {
    const token = mockAdminUser();
    mockQueryResponse([buildView()]); // selectViewById
    mockQueryResponse([{ template_id: TEMPLATE_ID }]); // selectTemplate
    mockQueryResponse([{ view_id: VIEW_ID, certificate_template_id: TEMPLATE_ID }]); // setViewTemplate
    const saved = await request(app).put(rememberUrl).set('Authorization', `Bearer ${token}`).send({ templateId: TEMPLATE_ID });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toEqual({ viewId: VIEW_ID, certificateTemplateId: TEMPLATE_ID });

    mockQueryResponse([buildView()]); // selectViewById
    mockQueryResponse([{ view_id: VIEW_ID, certificate_template_id: null }]); // setViewTemplate
    const cleared = await request(app).put(rememberUrl).set('Authorization', `Bearer ${token}`).send({ templateId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.certificateTemplateId).toBeNull();
  });
});
