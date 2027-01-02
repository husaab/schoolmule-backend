// Finance → Tuition → Statements against the real schema: the review list
// from the grid SQL, the PDF and email previews, the test email (only to the
// person asking), the send (STALE when the numbers moved, one outbox row per
// address), the outbox rendering each email and PDF from the stored snapshot,
// cancel, retry, resend, remove, the settings, and who may do any of it.
// Resend and Chromium are mocked; synthetic identities only (@example.com).

jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'email-1' }, error: null }) } })),
}));
jest.mock('../../../utils/pdfGenerator', () => ({
  createPDFBuffer: jest.fn(async () => Buffer.from('%PDF-1.4 synthetic statement')),
  createPNGBuffer: jest.fn(async () => Buffer.from('\x89PNG synthetic')),
  launchPDFBrowser: jest.fn(),
}));

const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const outbox = require('../../../services/email/outbox');
const statements = require('../../../services/tuitionStatements');
const render = require('../../../services/finance/statements/render');
const { createPDFBuffer } = require('../../../utils/pdfGenerator');
const { getResend } = require('../../../utils/emailUtils');
const { deliverQueuedEmails, outboxRows } = require('../../helpers/emailOutbox');

process.env.QBO_TOKEN_ENC_KEY = process.env.QBO_TOKEN_ENC_KEY || Buffer.alloc(32, 5).toString('base64');

const SCHOOL = 'ALHAADIACADEMY';
const REALM = '9130351374400296';
const ADMIN = { userId: '550e8400-e29b-41d4-a716-446655440301', username: 'Finance Admin', email: 'finance.admin@example.com', role: 'ADMIN' };
const PERIOD = { from: '2025-09', to: '2025-12' };

describe('Integration: tuition statements', () => {
  let pool, yearId;
  const fam = {};

  beforeAll(() => { getApp(); pool = getTestPool(); });

  const send = () => getResend().emails.send;
  const sent = () => send().mock.calls.map(([msg]) => msg);
  const expectStatus = async (req, status) => {
    const res = await req;
    if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res;
  };
  const post = async (url, body = {}, status = 200, who = ADMIN) => (await expectStatus(authenticatedRequest('post', url, who).send(body), status)).body;
  const put = async (url, body = {}, status = 200) => (await expectStatus(authenticatedRequest('put', url, ADMIN).send(body), status)).body;
  const get = async (url, status = 200, who = ADMIN) => (await expectStatus(authenticatedRequest('get', url, who), status)).body;
  const del = async (url, status = 200) => (await expectStatus(authenticatedRequest('delete', url, ADMIN), status)).body;
  const review = async (extra = {}) => (await post('/api/finance/statements/preview', { ...PERIOD, ...extra })).data;
  const reviewed = (list, ids) => ids.map((id) => ({ familyId: id, hash: list.rows.find((r) => r.familyId === id).hash }));
  const drain = () => deliverQueuedEmails(pool);
  const lastPdfHtml = () => createPDFBuffer.mock.calls[createPDFBuffer.mock.calls.length - 1][0];

  async function seedFamily(name, customer, { subsidy = false, contacts = [], students = [] } = {}) {
    const { rows: [f] } = await pool.query(
      `INSERT INTO families (school, school_year_id, name, is_subsidy) VALUES ($1, $2, $3, $4) RETURNING family_id`,
      [SCHOOL, yearId, name, subsidy],
    );
    if (customer) {
      await pool.query(`INSERT INTO qbo_customers (school, realm_id, qbo_id, display_name, emails, last_updated_time, raw) VALUES ($1, $2, $3, $4, '{}', now(), '{}'::jsonb)`, [SCHOOL, REALM, customer, name]);
      await pool.query(`INSERT INTO family_customer_links (school, family_id, school_year_id, qbo_customer_id, effective_from) VALUES ($1, $2, $3, $4, '2025-08-01')`, [SCHOOL, f.family_id, yearId, customer]);
    }
    for (const s of students) {
      const { rows: [st] } = await pool.query(`INSERT INTO students (name, school, grade, school_year_id) VALUES ($1, $2, $3, $4) RETURNING student_id`, [s.name, SCHOOL, s.grade, yearId]);
      await pool.query(`INSERT INTO family_students (family_id, student_id) VALUES ($1, $2)`, [f.family_id, st.student_id]);
    }
    for (const [i, c] of contacts.entries()) {
      await pool.query(`INSERT INTO family_contacts (family_id, name, email, relation, is_primary, source) VALUES ($1, $2, $3, 'mother', $4, 'roster')`, [f.family_id, c.name, c.email, i === 0]);
    }
    return f.family_id;
  }

  async function seedInvoice({ id, customer, docNumber, txnDate, total, balance, kind = 'parent', lines }) {
    await pool.query(
      `INSERT INTO qbo_invoices (school, realm_id, qbo_id, doc_number, customer_qbo_id, txn_date, due_date, total_amt, balance, email_status, private_note, last_updated_time, kind_auto, raw)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, 'EmailSent', 'internal note: do not print', now(), $9, '{}'::jsonb)`,
      [SCHOOL, REALM, id, docNumber, customer, txnDate, total, balance, kind],
    );
    for (const [i, l] of (lines || [{ description: 'Tuition', amount: total, item: '4' }]).entries()) {
      await pool.query(
        `INSERT INTO qbo_invoice_lines (school, invoice_qbo_id, line_num, detail_type, description, amount, item_ref) VALUES ($1, $2, $3, 'SalesItemLineDetail', $4, $5, $6)`,
        [SCHOOL, id, i + 1, l.description, l.amount, l.item],
      );
    }
  }

  async function seedPayment({ id, customer, txnDate, amount, unapplied = 0, apply = [] }) {
    await pool.query(
      `INSERT INTO qbo_payments (school, realm_id, qbo_id, customer_qbo_id, txn_date, total_amt, unapplied_amt, last_updated_time, raw) VALUES ($1, $2, $3, $4, $5, $6, $7, now(), '{}'::jsonb)`,
      [SCHOOL, REALM, id, customer, txnDate, amount, unapplied],
    );
    for (const [invoiceId, amt] of apply) {
      await pool.query(`INSERT INTO qbo_payment_applications (school, payment_qbo_id, invoice_qbo_id, amount) VALUES ($1, $2, $3, $4)`, [SCHOOL, id, invoiceId, amt]);
    }
  }

  beforeEach(async () => {
    send().mockReset();
    send().mockResolvedValue({ data: { id: 'email-1' }, error: null });
    createPDFBuffer.mockClear();
    outbox.resetOutboxState();
    statements.clearPdfCache();
    render.clearSchoolCache();
    yearId = (await pool.query(`SELECT school_year_id FROM school_years WHERE school = $1 AND is_active LIMIT 1`, [SCHOOL])).rows[0].school_year_id;
    await pool.query(`UPDATE schools SET email = 'office@alhaadi.example.com', address = '1 School Rd, Toronto', timezone = 'America/Toronto' WHERE school_code = $1`, [SCHOOL]);
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, 'finance.admin', '!', 'Finance', 'Admin', $3, 'ADMIN', true, true) ON CONFLICT DO NOTHING`,
      [ADMIN.userId, ADMIN.email, SCHOOL],
    );
    await pool.query(
      `INSERT INTO finance_qbo_connections (school, realm_id, company_name, refresh_token, status, backfill_completed_at, last_success_at, cdc_cursor)
       VALUES ($1, $2, 'Al Haadi Academy', 'enc', 'active', now(), now(), now())`,
      [SCHOOL, REALM],
    );

    // Saleh: a subsidy family. Parent invoices net of the grant; the grant invoices never count.
    fam.saleh = await seedFamily('Saleh family', '670', {
      subsidy: true,
      students: [{ name: 'Omar Saleh', grade: '4' }],
      contacts: [{ name: 'Karim Saleh', email: 'karim.saleh@example.com' }, { name: 'Rania Saleh', email: 'rania.saleh@example.com' }],
    });
    await seedInvoice({ id: '101', customer: '670', docNumber: '9506', txnDate: '2025-09-01', total: 450, balance: 0, lines: [
      { description: 'Omar Saleh - Tuition', amount: 500, item: '4' },
      { description: "Al-Ma'arif Subsidy - Omar Saleh", amount: -250, item: '19' },
      { description: 'Registration Fee - Omar Saleh', amount: 200, item: '16' },
    ] });
    await seedInvoice({ id: '102', customer: '670', docNumber: '9611', txnDate: '2025-10-01', total: 250, balance: 250 });
    await seedInvoice({ id: '103', customer: '670', docNumber: '9507', txnDate: '2025-09-01', total: 250, balance: 250, kind: 'subsidy_grant' });
    await seedPayment({ id: '5001', customer: '670', txnDate: '2025-09-05', amount: 450, apply: [['101', 450]] });

    // Younes: paid in full with a credit.
    fam.younes = await seedFamily('Younes family', '680', {
      students: [{ name: 'Sara Younes', grade: 'SK' }],
      contacts: [{ name: 'Maha Younes', email: 'maha.younes@example.com' }],
    });
    await seedInvoice({ id: '201', customer: '680', docNumber: '9510', txnDate: '2025-09-01', total: 650, balance: 0 });
    await seedPayment({ id: '5002', customer: '680', txnDate: '2025-09-02', amount: 900, unapplied: 250, apply: [['201', 650]] });

    // Nasser: owes, no email address.
    fam.nasser = await seedFamily('Nasser family', '690', { students: [{ name: 'Yusuf Nasser', grade: '1' }] });
    await seedInvoice({ id: '301', customer: '690', docNumber: '9520', txnDate: '2025-11-01', total: 650, balance: 650 });

    // Ibrahim: no QuickBooks customer linked.
    fam.ibrahim = await seedFamily('Ibrahim family', null, { contacts: [{ name: 'Amal Ibrahim', email: 'amal.ibrahim@example.com' }] });
  });

  it('is admin-only', async () => {
    await get('/api/finance/statements/setup', 403, { userId: '550e8400-e29b-41d4-a716-446655440399', role: 'TEACHER', email: 'teacher.x@example.com' });
    await post('/api/finance/statements/send', {}, 403, { userId: '550e8400-e29b-41d4-a716-446655440399', role: 'TEACHER', email: 'teacher.x@example.com' });
  });

  it('starts from the year, its terms, the default words and the sync state', async () => {
    await pool.query(`INSERT INTO terms (school, name, start_date, end_date, school_year_id) VALUES ($1, 'Term 1', '2025-09-02', '2025-12-19', $2), ($1, 'Term 2', '2026-01-05', '2026-06-26', $2)`, [SCHOOL, yearId]);
    const { data } = await get('/api/finance/statements/setup');
    expect(data.year.months).toHaveLength(10);
    expect(data.year.months[0]).toBe('2025-09');
    expect(data.settings).toMatchObject({
      contactEmail: 'office@alhaadi.example.com',
      subject: 'Tuition statement: {period} – {school}',
      footerNote: '',
      isDefault: { contactEmail: true, subject: true, body: true, footerNote: true },
    });
    expect(data.sync).toMatchObject({ connected: true, stale: false });
    expect(data.lastPeriod).toBeNull();
    expect(data.terms.map(({ name, from, to }) => ({ name, from, to }))).toEqual([
      { name: 'Term 1', from: '2025-09', to: '2025-12' },
      { name: 'Term 2', from: '2026-01', to: '2026-06' },
    ]);
  });

  it('reviews every family from the grid: the subsidy family pays its share only', async () => {
    const list = await review();
    expect(list.period).toMatchObject({ label: 'September to December 2025', short: 'Sep-Dec 2025' });
    const by = Object.fromEntries(list.rows.map((r) => [r.familyId, r]));
    expect(by[fam.saleh]).toMatchObject({ status: 'owing', owing: 250, billed: 700, paid: 450, included: true, sendable: true, isSubsidy: true });
    expect(by[fam.saleh].recipients).toEqual(['karim.saleh@example.com', 'rania.saleh@example.com']);
    expect(by[fam.younes]).toMatchObject({ status: 'credit', owing: 0, credit: 250, sendable: true });
    expect(by[fam.nasser]).toMatchObject({ status: 'owing', owing: 650, included: true, sendable: false });
    expect(by[fam.nasser].flags).toContainEqual({ code: 'NO_EMAIL' });
    expect(by[fam.ibrahim]).toMatchObject({ included: false, reason: 'UNLINKED' });
    expect(list.totals).toMatchObject({ families: 3, owingCount: 2, totalOwing: 900, paidCount: 1, sendableCount: 2, addresses: 3 });
    expect(list.rows[0].snapshot).toBeUndefined();
    // The period is remembered.
    expect((await get('/api/finance/statements/setup')).data.lastPeriod).toEqual({ from: '2025-09', to: '2025-12', includeEarlier: false });
  });

  it('the owing on a statement equals the grid balances for its months', async () => {
    const grid = (await get('/api/finance/tuition/grid')).data;
    const list = await review({ from: '2025-10', to: '2025-12' });
    for (const row of list.rows) {
      const g = grid.families.find((f) => f.familyId === row.familyId);
      const sum = ['2025-10', '2025-11', '2025-12'].reduce((s, m) => s + g.parent.cells[m].balance, 0);
      if (row.included) expect(row.owing).toBeCloseTo(sum, 2);
    }
  });

  it('validates the period and the family', async () => {
    await post('/api/finance/statements/preview', { from: '2025-12', to: '2025-09' }, 400);
    await post('/api/finance/statements/preview', { from: '2024-09', to: '2024-12' }, 400);
    await post('/api/finance/statements/preview', { from: 'sep', to: '2025-12' }, 400);
    await get(`/api/finance/statements/families/not-a-uuid/pdf?from=2025-09&to=2025-12`, 404);
    await get(`/api/finance/statements/families/550e8400-e29b-41d4-a716-446655449999/pdf?from=2025-09&to=2025-12`, 404);
  });

  it('previews a family PDF, its picture and its email', async () => {
    const res = await expectStatus(authenticatedRequest('get', `/api/finance/statements/families/${fam.saleh}/pdf?from=2025-09&to=2025-12&download=1`, ADMIN), 200);
    expect(res.headers['content-type']).toMatch(/application\/pdf/);
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(decodeURIComponent(res.headers['x-file-name'])).toBe('Tuition statement - Saleh family - Sep-Dec 2025.pdf');
    const html = lastPdfHtml();
    expect(html).toContain('Saleh family');
    expect(html).toContain('$250.00');
    expect(html).toContain('#9506');
    expect(html).toContain('office@alhaadi.example.com');
    // Never the grant invoice, a QuickBooks id or a private note.
    expect(html).not.toContain('9507');
    expect(html).not.toContain('internal note');
    expect(html).not.toMatch(/>670</);

    const png = await expectStatus(authenticatedRequest('get', `/api/finance/statements/families/${fam.younes}/png?from=2025-09&to=2025-12`, ADMIN), 200);
    expect(png.headers['content-type']).toMatch(/image\/png/);

    const { data: email } = await post(`/api/finance/statements/families/${fam.younes}/email`, { ...PERIOD });
    expect(email.to).toEqual(['maha.younes@example.com']);
    expect(email.subject).toBe('Tuition statement: September to December 2025 – Al Haadi Academy');
    expect(email.text).toContain('Dear Maha Younes,');
    expect(email.text).toContain('paid in full, with a credit of $250.00 that will go toward upcoming months.');
    expect(email.text).toContain('please contact us at office@alhaadi.example.com.');

    await post(`/api/finance/statements/families/${fam.younes}/email`, { ...PERIOD, subject: 'Hi {amount}' }, 400);
  });

  it('sends a test only to the person asking, marked [Test], with the PDF', async () => {
    const { data } = await post(`/api/finance/statements/families/${fam.saleh}/test`, { ...PERIOD, subject: 'Statement {period}' });
    expect(data.to).toBe(ADMIN.email);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ to: [ADMIN.email], subject: '[Test] Statement September to December 2025', replyTo: ['office@alhaadi.example.com'] });
    expect(sent()[0].attachments[0].filename).toBe('Tuition statement - Saleh family - Sep-Dec 2025.pdf');
    expect(JSON.stringify(sent())).not.toContain('karim.saleh@example.com');
    expect(await outboxRows(pool)).toHaveLength(0);
  });

  it('refuses a send whose numbers changed since the review (a sync landed): 409 STALE', async () => {
    const list = await review();
    await seedPayment({ id: '5003', customer: '670', txnDate: '2025-10-03', amount: 250, apply: [['102', 250]] });
    await pool.query(`UPDATE qbo_invoices SET balance = 0 WHERE qbo_id = '102'`);
    const res = await expectStatus(authenticatedRequest('post', '/api/finance/statements/send', ADMIN).send({ ...PERIOD, families: reviewed(list, [fam.saleh, fam.younes]) }), 409);
    expect(res.body).toMatchObject({ status: 'failed', code: 'STALE', data: { families: [{ familyId: fam.saleh, name: 'Saleh family' }] } });
    expect(await outboxRows(pool)).toHaveLength(0);
    const fresh = await review();
    expect(fresh.rows.find((r) => r.familyId === fam.saleh)).toMatchObject({ status: 'paid', owing: 0 });
  });

  it('refuses families that cannot be sent', async () => {
    const list = await review();
    await post('/api/finance/statements/send', { ...PERIOD, families: reviewed(list, [fam.nasser]) }, 400);
    await post('/api/finance/statements/send', { ...PERIOD, families: [] }, 400);
    await post('/api/finance/statements/send', { ...PERIOD, families: [{ familyId: fam.saleh }] }, 400);
  });

  it('queues one email per address, then sends each from the snapshot with the PDF attached', async () => {
    const list = await review();
    const { data: run } = await post('/api/finance/statements/send', { ...PERIOD, scope: 'all', families: reviewed(list, [fam.saleh, fam.younes]) }, 201);
    expect(run).toMatchObject({ periodLabel: 'September to December 2025', familyCount: 2, owingCount: 1, paidCount: 1, totalOwing: 250, counts: { pending: 2, sent: 0, failed: 0, skipped: 0 } });

    const rows = await outboxRows(pool);
    expect(rows.map((r) => r.recipient_email).sort()).toEqual(['karim.saleh@example.com', 'maha.younes@example.com', 'rania.saleh@example.com']);
    expect(rows.every((r) => r.kind === 'tuition_statement' && r.status === 'pending')).toBe(true);

    // A payment lands after the send: the email still says what was reviewed.
    await seedPayment({ id: '5004', customer: '670', txnDate: '2025-10-03', amount: 250, apply: [['102', 250]] });
    await pool.query(`UPDATE qbo_invoices SET balance = 0 WHERE qbo_id = '102'`);

    await drain();
    const messages = sent();
    expect(messages).toHaveLength(3);
    const karim = messages.find((m) => m.to[0] === 'karim.saleh@example.com');
    expect(karim).toMatchObject({ subject: 'Tuition statement: September to December 2025 – Al Haadi Academy', replyTo: ['office@alhaadi.example.com'] });
    expect(karim.text).toContain('Dear Karim Saleh,');
    expect(karim.text).toContain('your balance is $250.00.');
    expect(karim.attachments[0]).toMatchObject({ filename: 'Tuition statement - Saleh family - Sep-Dec 2025.pdf' });
    expect(Buffer.isBuffer(karim.attachments[0].content)).toBe(true);
    expect(messages.find((m) => m.to[0] === 'rania.saleh@example.com').text).toContain('Dear Rania Saleh,');
    // One render per family, shared by its addresses.
    expect(createPDFBuffer).toHaveBeenCalledTimes(2);
    expect(createPDFBuffer.mock.calls.some(([h]) => h.includes('Saleh family') && h.includes('Amount owing'))).toBe(true);

    const { data: detail } = await get(`/api/finance/statements/runs/${run.runId}`);
    expect(detail.counts).toEqual({ pending: 0, sent: 2, failed: 0, skipped: 0 });
    expect(detail.families.find((f) => f.familyId === fam.saleh).recipients).toHaveLength(2);

    const { data: runs } = await get('/api/finance/statements/runs');
    expect(runs[0]).toMatchObject({ runId: run.runId, familyCount: 2, totalOwing: 250, createdByName: 'Finance Admin', counts: { sent: 2 } });

    // The PDF as sent, from the snapshot: still $250 owing.
    createPDFBuffer.mockClear();
    const saleh = detail.families.find((f) => f.familyId === fam.saleh);
    await expectStatus(authenticatedRequest('get', `/api/finance/statements/runs/${run.runId}/items/${saleh.itemId}/pdf`, ADMIN), 200);
    expect(lastPdfHtml()).toContain('$250.00');

    // The audit log: ids and counts, never addresses.
    const { rows: audit } = await pool.query(`SELECT action, entity_id, summary, changes::text AS changes FROM audit_log WHERE action LIKE 'tuition_statements.%'`);
    expect(audit.map((a) => a.action)).toContain('tuition_statements.send');
    expect(JSON.stringify(audit)).not.toMatch(/@example\.com/);

    // The same period again: flagged, allowed.
    const again = await review();
    expect(again.rows.find((r) => r.familyId === fam.younes).flags.map((f) => f.code)).toContain('ALREADY_SENT');
    await post('/api/finance/statements/send', { ...PERIOD, families: reviewed(again, [fam.younes]) }, 201);
  });

  it('refuses a second send of the same period to a family still queued (409 BUSY)', async () => {
    const list = await review();
    await post('/api/finance/statements/send', { ...PERIOD, families: reviewed(list, [fam.younes]) }, 201);
    const res = await expectStatus(authenticatedRequest('post', '/api/finance/statements/send', ADMIN).send({ ...PERIOD, families: reviewed(list, [fam.younes]) }), 409);
    expect(res.body.code).toBe('BUSY');
  });

  it('skips an address taken off the family after it was queued', async () => {
    const list = await review();
    const { data: run } = await post('/api/finance/statements/send', { ...PERIOD, families: reviewed(list, [fam.saleh]) }, 201);
    await pool.query(`DELETE FROM family_contacts WHERE email = 'rania.saleh@example.com'`);
    await drain();
    expect(sent().map((m) => m.to[0])).toEqual(['karim.saleh@example.com']);
    const { data: detail } = await get(`/api/finance/statements/runs/${run.runId}`);
    expect(detail.families[0].recipients.find((r) => r.email === 'rania.saleh@example.com')).toMatchObject({ status: 'skipped', reason: 'No longer a family address' });
    expect(detail.families[0].status).toBe('sent');
  });

  it('cancels what is still queued; nothing goes out; a finished send can be removed', async () => {
    const list = await review();
    const { data: run } = await post('/api/finance/statements/send', { ...PERIOD, families: reviewed(list, [fam.saleh, fam.younes]) }, 201);
    await del(`/api/finance/statements/runs/${run.runId}`, 409);
    const { data } = await post(`/api/finance/statements/runs/${run.runId}/cancel`);
    expect(data.cancelled).toBe(3);
    expect(data.delivery.cancelledAt).toBeTruthy();
    expect(data.delivery.counts).toEqual({ pending: 0, sent: 0, failed: 0, skipped: 2 });
    await drain();
    expect(sent()).toHaveLength(0);

    await del(`/api/finance/statements/runs/${run.runId}`);
    expect((await get('/api/finance/statements/runs')).data).toHaveLength(0);
    await get(`/api/finance/statements/runs/${run.runId}`, 404);
  });

  it('retries failed emails, and resends one family the same snapshot', async () => {
    send().mockImplementation(async (msg) => (msg.to[0] === 'maha.younes@example.com'
      ? { data: null, error: { name: 'validation_error', message: 'Invalid `to` field.' } }
      : { data: { id: 'email-ok' }, error: null }));
    const list = await review();
    const { data: run } = await post('/api/finance/statements/send', { ...PERIOD, families: reviewed(list, [fam.saleh, fam.younes]) }, 201);
    await drain();
    let { data: detail } = await get(`/api/finance/statements/runs/${run.runId}/delivery`);
    expect(detail.counts).toEqual({ pending: 0, sent: 1, failed: 1, skipped: 0 });
    expect(detail.families.find((f) => f.familyId === fam.younes).recipients[0]).toMatchObject({ status: 'failed', error: 'Invalid `to` field.' });

    send().mockReset();
    send().mockResolvedValue({ data: { id: 'email-2' }, error: null });
    const retried = await post(`/api/finance/statements/runs/${run.runId}/retry`);
    expect(retried.data.retried).toBe(1);
    await drain();
    expect(sent().map((m) => m.to[0])).toEqual(['maha.younes@example.com']);
    ({ data: detail } = await get(`/api/finance/statements/runs/${run.runId}`));
    expect(detail.counts).toEqual({ pending: 0, sent: 2, failed: 0, skipped: 0 });

    // Resend Saleh after a payment changed the grid: the same snapshot ($250) goes again.
    await pool.query(`UPDATE qbo_invoices SET balance = 0 WHERE qbo_id = '102'`);
    send().mockClear();
    const saleh = detail.families.find((f) => f.familyId === fam.saleh);
    await post(`/api/finance/statements/runs/${run.runId}/items/${saleh.itemId}/resend`);
    await post(`/api/finance/statements/runs/${run.runId}/items/${saleh.itemId}/resend`, {}, 409);
    await drain();
    expect(sent().map((m) => m.to[0]).sort()).toEqual(['karim.saleh@example.com', 'rania.saleh@example.com']);
    expect(sent()[0].text).toContain('your balance is $250.00.');
    ({ data: detail } = await get(`/api/finance/statements/runs/${run.runId}`));
    expect(detail.families.find((f) => f.familyId === fam.saleh)).toMatchObject({ status: 'sent' });
    await post(`/api/finance/statements/runs/${run.runId}/items/550e8400-e29b-41d4-a716-446655449999/resend`, {}, 404);
  });

  it('retry and resend leave a family to another send of the period still going out; two resends at once queue one', async () => {
    send().mockImplementation(async (msg) => (msg.to[0] === 'maha.younes@example.com'
      ? { data: null, error: { name: 'validation_error', message: 'Invalid `to` field.' } }
      : { data: { id: 'email-ok' }, error: null }));
    const { data: first } = await post('/api/finance/statements/send', { ...PERIOD, families: reviewed(await review(), [fam.younes]) }, 201);
    await drain();
    const younes = (await get(`/api/finance/statements/runs/${first.runId}`)).data.families[0];
    expect(younes.status).toBe('failed');

    // A second send of the period to the same family, not gone yet.
    const { data: second } = await post('/api/finance/statements/send', { ...PERIOD, families: reviewed(await review(), [fam.younes]) }, 201);
    expect((await post(`/api/finance/statements/runs/${first.runId}/retry`)).data.retried).toBe(0);
    const busy = await expectStatus(authenticatedRequest('post', `/api/finance/statements/runs/${first.runId}/items/${younes.itemId}/resend`, ADMIN).send({}), 409);
    expect(busy.body.code).toBe('BUSY');

    // The whole send waits behind the school's other mail.
    const priorities = async (runId) => (await pool.query(
      `SELECT o.priority FROM email_outbox o JOIN tuition_statement_items i ON i.item_id = o.subject_id WHERE i.run_id = $1 AND o.status = 'pending'`, [runId],
    )).rows.map((r) => r.priority);
    expect(await priorities(second.runId)).toEqual([6]);

    send().mockReset();
    send().mockResolvedValue({ data: { id: 'email-3' }, error: null });
    await drain();
    send().mockClear();
    // Two resends at once: the send lock lets one in; the other finds it queued.
    const both = await Promise.all([1, 2].map(() => authenticatedRequest('post', `/api/finance/statements/runs/${first.runId}/items/${younes.itemId}/resend`, ADMIN).send({})));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await priorities(first.runId)).toEqual([2]);
    await drain();
    expect(sent().map((m) => m.to[0])).toEqual(['maha.younes@example.com']);
  });

  it('saves the message as the default from a send', async () => {
    const list = await review();
    await post('/api/finance/statements/send', { ...PERIOD, families: reviewed(list, [fam.younes]), subject: 'Your statement for {period}', saveAsDefault: true }, 201);
    expect((await get('/api/finance/statements/settings')).data).toMatchObject({ subject: 'Your statement for {period}', isDefault: { subject: false, body: true } });
  });

  it('edits and resets the settings', async () => {
    const { data: saved } = await put('/api/finance/statements/settings', { contactEmail: 'Accounts@Alhaadi.example.com', footerNote: 'E-transfer to accounts@alhaadi.example.com', body: 'Dear {parent},\n\n{balance sentence}' });
    expect(saved).toMatchObject({ contactEmail: 'accounts@alhaadi.example.com', footerNote: 'E-transfer to accounts@alhaadi.example.com', isDefault: { contactEmail: false, body: false, subject: true } });
    await put('/api/finance/statements/settings', { subject: 'Hi {name}' }, 400);
    await put('/api/finance/statements/settings', { contactEmail: 'not an email' }, 400);
    await put('/api/finance/statements/settings', { body: 42 }, 400);

    createPDFBuffer.mockClear();
    await expectStatus(authenticatedRequest('get', `/api/finance/statements/families/${fam.saleh}/pdf?from=2025-09&to=2025-12`, ADMIN), 200);
    expect(lastPdfHtml()).toContain('accounts@alhaadi.example.com');
    expect(lastPdfHtml()).toContain('E-transfer to accounts@alhaadi.example.com');

    const { data: reset } = await post('/api/finance/statements/settings/reset');
    expect(reset).toMatchObject({ contactEmail: 'office@alhaadi.example.com', footerNote: '', subject: 'Tuition statement: {period} – {school}', isDefault: { contactEmail: true, subject: true, body: true, footerNote: true } });
    const { rows } = await pool.query(`SELECT action FROM audit_log WHERE action LIKE 'tuition_statements.settings%' ORDER BY ts`);
    expect(rows.map((r) => r.action)).toEqual(['tuition_statements.settings', 'tuition_statements.settings_reset']);
  });

  it('with no QuickBooks connection the review says so', async () => {
    await pool.query(`DELETE FROM finance_qbo_connections WHERE school = $1`, [SCHOOL]);
    const list = await review();
    expect(list.sync).toMatchObject({ connected: false });
  });

  it('warns when the last sync is more than a day old', async () => {
    await pool.query(`UPDATE finance_qbo_connections SET last_success_at = now() - interval '30 hours' WHERE school = $1`, [SCHOOL]);
    expect((await review()).sync).toMatchObject({ connected: true, stale: true });
    expect((await get('/api/finance/statements/setup')).data.sync.stale).toBe(true);
  });
});
