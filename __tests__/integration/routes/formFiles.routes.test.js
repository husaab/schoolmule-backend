// File upload, tick box and signature questions against the real schema: a
// family's upload and submission, who may open a file, edits after signing,
// spreadsheets, and that deleting anything deletes its files. Storage is a map.
const request = require('supertest');
const supabase = require('../../../config/supabaseClient');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const cleanup = require('../../../services/forms/cleanup');

const SCHOOL = 'ALHAADIACADEMY';
const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440000';
const TEACHER = { userId: '550e8400-e29b-41d4-a716-446655440001', username: 'Teacher User', email: 'teacher@test.com', role: 'TEACHER' };
const OTHER_ADMIN = { userId: '550e8400-e29b-41d4-a716-446655440009', email: 'other@test.com', school: 'PLAYGROUND' };
const PARENT = { userId: '550e8400-e29b-41d4-a716-446655440008', email: 'parent@test.com', role: 'PARENT' };
const URL_BASE = '/api/registration/public/maple/trip';
const PDF = Buffer.from('%PDF-1.7 hello');

const pool = () => getTestPool();
const stored = new Map();
const realFetch = global.fetch;
let ip = 0;
const post = (url, body) => request(getApp()).post(url).set('X-Forwarded-For', `203.0.113.${(ip += 1) % 250}`).send(body);
const getForm = async () => (await request(getApp()).get(URL_BASE).set('X-Forwarded-For', `198.51.100.${(ip += 1) % 250}`)).body.data;

let ids;
beforeEach(async () => {
  stored.clear();
  const bucket = supabase._mockStorage;
  bucket.createSignedUrl.mockImplementation(async (path) => ({ data: { signedUrl: `https://files.test/${path}` }, error: null }));
  bucket.remove.mockImplementation(async (paths) => { paths.forEach((p) => stored.delete(p)); return { data: [], error: null }; });
  global.fetch = jest.fn(async (url) => {
    const body = stored.get(String(url).replace('https://files.test/', ''));
    return body ? new Response(body, { status: 200, headers: { 'content-length': String(body.length) } }) : new Response('', { status: 404 });
  });

  await pool().query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, 'admin@test.com', 'admin', 'x', 'Test', 'Admin', $2, 'ADMIN', true, true) ON CONFLICT DO NOTHING`, [ADMIN_ID, SCHOOL]);
  await pool().query(`UPDATE schools SET slug = 'maple' WHERE school_code = $1`, [SCHOOL]);
  await pool().query(`INSERT INTO registration_statuses (school, key, label, is_builtin, is_default) VALUES ($1, 'new', 'New', true, true) ON CONFLICT DO NOTHING`, [SCHOOL]);
  const { rows: [form] } = await pool().query(
    `INSERT INTO registration_forms (school, title, slug, status, created_by) VALUES ($1, 'Trip', 'trip', 'draft', $2) RETURNING form_id`, [SCHOOL, ADMIN_ID]);
  const res = await authenticatedRequest('put', `/api/registration/forms/${form.form_id}/fields`).send({
    fields: [
      { fieldType: 'text', label: 'Student name', isRequired: true },
      { fieldType: 'file', label: 'Health card', helpText: 'Both sides', isRequired: true },
      { fieldType: 'checkbox', label: 'I agree', isRequired: true },
      { fieldType: 'checkbox', label: 'Terms', options: ['Fall', ' Fall', 'Winter'] },
      { fieldType: 'signature', label: 'Signature', helpText: 'I agree to the trip rules.', isRequired: true },
    ],
  });
  expect(res.status).toBe(200);
  const [name, file, agree, terms, sign] = res.body.data;
  expect(terms.options).toEqual(['Fall', 'Winter']);
  expect(file.helpText).toBe('Both sides');
  ids = { formId: form.form_id, name: name.fieldId, file: file.fieldId, agree: agree.fieldId, terms: terms.fieldId, sign: sign.fieldId };
  await pool().query(`UPDATE registration_forms SET status = 'published' WHERE form_id = $1`, [form.form_id]);
});
afterEach(() => { global.fetch = realFetch; });

async function upload(name = 'card.pdf', body = PDF, { fieldId = ids.file, complete = true } = {}) {
  const res = await post(`${URL_BASE}/uploads`, { fieldId, fileName: name, sizeBytes: body.length });
  expect(res.status).toBe(201);
  const { fileId, secret, upload: link } = res.body.data;
  stored.set(link.path, body);
  if (complete) expect((await post(`${URL_BASE}/uploads/${fileId}/complete`, { secret })).status).toBe(200);
  return { fileId, secret, path: link.path };
}
const signature = { name: 'Sam Lee', method: 'typed' };
const answers = (files, over = {}) => ({
  [ids.name]: 'Test Child', [ids.file]: files.map(({ fileId, secret }) => ({ fileId, secret })), [ids.agree]: 'Yes', [ids.terms]: ['Winter'], [ids.sign]: signature, ...over,
});
const submit = async (a, wordingVersion) => post(`${URL_BASE}/submit`, { answers: a, wordingVersion: wordingVersion ?? (await getForm()).wordingVersion });
const submissions = async () => (await authenticatedRequest('get', `/api/registration/forms/${ids.formId}/submissions`)).body;
const onlySubmissionId = async () => (await pool().query('SELECT submission_id FROM registration_form_submissions')).rows[0].submission_id;

describe('uploading', () => {
  it('gives a link to one private path without the file’s name, and the form says the limit', async () => {
    const f = await upload('Health card.pdf');
    expect(f.path).toMatch(new RegExp(`^${SCHOOL}/${ids.formId}/[0-9a-f-]{36}\\.pdf$`));
    expect((await getForm()).uploads.maxBytes).toBe(50 * 1024 * 1024);
  });

  it('refuses scripts, oversize files, and a question that takes no files', async () => {
    const tryIt = (body) => post(`${URL_BASE}/uploads`, { fieldId: ids.file, fileName: 'a.pdf', sizeBytes: 10, ...body });
    expect((await tryIt({ fileName: 'a.exe' })).status).toBe(400);
    expect((await tryIt({ sizeBytes: 51 * 1024 * 1024 })).status).toBe(413);
    expect((await tryIt({ fieldId: ids.name })).status).toBe(400);
  });

  it('checks what arrived: nothing, or a program called .pdf', async () => {
    const f = await upload('a.pdf', PDF, { complete: false });
    stored.delete(f.path);
    expect((await post(`${URL_BASE}/uploads/${f.fileId}/complete`, { secret: f.secret })).body.code).toBe('FILE_NOT_ARRIVED');
    stored.set(f.path, Buffer.from('MZ\x90\x00 program'));
    expect((await post(`${URL_BASE}/uploads/${f.fileId}/complete`, { secret: f.secret })).body.code).toBe('FILE_CONTENTS');
    expect(stored.has(f.path)).toBe(false);
  });

  it('only the browser that uploaded a file can finish or remove it', async () => {
    const f = await upload('a.pdf', PDF, { complete: false });
    expect((await post(`${URL_BASE}/uploads/${f.fileId}/complete`, { secret: 'wrong' })).status).toBe(404);
    await post(`${URL_BASE}/uploads/${f.fileId}/remove`, { secret: 'wrong' });
    expect(stored.has(f.path)).toBe(true);
    await post(`${URL_BASE}/uploads/${f.fileId}/remove`, { secret: f.secret });
    expect(stored.has(f.path)).toBe(false);
  });
});

describe('submitting', () => {
  it('keeps several files, ticks and the signature with its wording', async () => {
    const files = [await upload('front.pdf'), await upload('back.pdf')];
    expect((await submit(answers(files))).status).toBe(201);
    const { data: [s] } = await submissions();
    expect(s.answers).toMatchObject({ [ids.file]: 'front.pdf, back.pdf', [ids.agree]: 'Yes', [ids.terms]: 'Winter', [ids.sign]: 'Signed by Sam Lee' });
    expect(s.choices).toEqual({ [ids.terms]: ['Winter'] });
    expect(s.files.map((f) => f.fileName)).toEqual(['front.pdf', 'back.pdf']);
    expect(JSON.stringify(s)).not.toMatch(/storage|secret/i);

    await pool().query(`UPDATE registration_form_fields SET help_text = 'New rules' WHERE field_id = $1`, [ids.sign]);
    const one = (await authenticatedRequest('get', `/api/registration/forms/${ids.formId}/submissions/${s.submissionId}`)).body.data;
    expect(one.signatures[0]).toMatchObject({ signerName: 'Sam Lee', method: 'typed', changedAnswers: [] });
    expect(one.signatures[0].wording.fields.find((f) => f.fieldId === ids.sign).helpText).toBe('I agree to the trip rules.');
  });

  it.each([
    ['no file', () => ({ [ids.file]: [] })],
    ['text where files go', () => ({ [ids.file]: 'card.pdf' })],
    ['an unticked box', () => ({ [ids.agree]: 'No' })],
    ['no signature', () => ({ [ids.sign]: '' })],
  ])('a required question refuses %s', async (_, over) => {
    const res = await submit(answers([await upload()], over()));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Missing required/);
  });

  it('refuses a file with the wrong secret, unfinished, or on another response', async () => {
    const f = await upload();
    expect((await submit(answers([{ ...f, secret: 'x' }]))).body.code).toBe('FILES_GONE');
    expect((await submit(answers([await upload('b.pdf', PDF, { complete: false })]))).body.code).toBe('FILES_GONE');
    expect((await submit(answers([f]))).status).toBe(201);
    expect((await submit(answers([f]))).body.code).toBe('ALREADY_SENT');
    expect((await submissions()).data).toHaveLength(1);
  });

  it('won’t take a signature to words the school has since changed', async () => {
    const { wordingVersion } = await getForm();
    await pool().query(`UPDATE registration_form_fields SET help_text = 'Different' WHERE field_id = $1`, [ids.sign]);
    const res = await submit(answers([await upload()]), wordingVersion);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('FORM_CHANGED');
  });
});

describe('who may open a file', () => {
  it('the form’s staff only: not a teacher without access, another school, a parent or nobody', async () => {
    const f = await upload();
    await submit(answers([f]));
    const id = await onlySubmissionId();
    for (const url of [`/api/registration/submissions/${id}/files/${f.fileId}`, `/api/registration/submissions/${id}/files.zip`]) {
      expect((await authenticatedRequest('get', url)).status).toBe(200);
      for (const who of [TEACHER, OTHER_ADMIN, PARENT]) {
        const res = await authenticatedRequest('get', url, who);
        expect([401, 403, 404]).toContain(res.status);
        expect(JSON.stringify(res.body)).not.toContain('files.test');
      }
      expect((await request(getApp()).get(url)).status).toBe(401);
    }
  });

  it('a file can’t be reached through another response', async () => {
    const f = await upload();
    await submit(answers([f]));
    await submit(answers([await upload('b.pdf')]));
    const { rows } = await pool().query('SELECT submission_id FROM registration_form_files WHERE file_id <> $1', [f.fileId]);
    expect((await authenticatedRequest('get', `/api/registration/submissions/${rows[0].submission_id}/files/${f.fileId}`)).status).toBe(404);
  });

  it('zips every file, names that repeat included', async () => {
    await submit(answers([await upload('card.pdf'), await upload('card.pdf', Buffer.from('%PDF-1.7 second'))]));
    const res = await authenticatedRequest('get', `/api/registration/submissions/${await onlySubmissionId()}/files.zip`)
      .buffer(true).parse((r, cb) => { const parts = []; r.on('data', (c) => parts.push(c)); r.on('end', () => cb(null, Buffer.concat(parts))); });
    const text = res.body.toString('latin1');
    expect(text).toContain('Health card/card.pdf');
    expect(text).toContain('Health card/card (2).pdf');
    expect(text).toContain('second');
  });
});

describe('after submitting', () => {
  const edit = async (over) => {
    const id = await onlySubmissionId();
    return authenticatedRequest('patch', `/api/registration/submissions/${id}/answers`).send({
      answers: { [ids.name]: 'Test Child', [ids.agree]: 'Yes', [ids.terms]: 'Winter', ...over },
    });
  };

  it('staff can’t touch files or the signature, and a change after signing shows', async () => {
    await submit(answers([await upload()]));
    const same = await edit({});
    expect(same.body.data.answersEditedAt).toBeNull();
    const res = await edit({ [ids.name]: 'Other Name', [ids.file]: 'x.pdf', [ids.sign]: 'Signed by Someone' });
    expect(res.status).toBe(200);
    expect(res.body.data.answers).toMatchObject({ [ids.file]: 'card.pdf', [ids.sign]: 'Signed by Sam Lee', [ids.name]: 'Other Name' });
    expect(res.body.data.answersEditedByName).toBeTruthy();
    expect(res.body.data.signatures[0].changedAnswers).toEqual([{ fieldId: ids.name, label: 'Student name', before: 'Test Child', after: 'Other Name' }]);
    await expect(pool().query(`UPDATE registration_form_signatures SET signer_name = 'X'`)).rejects.toThrow(/never be changed/);
  });

  it('filters by ticks, files and signature', async () => {
    await submit(answers([await upload()]));
    const count = async (fieldId, value) => {
      const q = encodeURIComponent(JSON.stringify([{ fieldId, values: [value] }]));
      return (await authenticatedRequest('get', `/api/registration/forms/${ids.formId}/submissions?fieldFilters=${q}`)).body;
    };
    for (const [field, yes, no] of [[ids.terms, 'Winter', 'Fall'], [ids.agree, 'Yes', 'No'], [ids.file, '__given__', '__missing__'], [ids.file, 'card', 'nothing'], [ids.sign, 'sam', '__missing__']]) {
      expect((await count(field, yes)).data).toHaveLength(1);
      expect((await count(field, no)).data).toHaveLength(0);
    }
  });

  it('the export has names and a link to the response, never a file link', async () => {
    await submit(answers([await upload()]));
    const res = await authenticatedRequest('get', `/api/registration/forms/${ids.formId}/submissions/export`);
    expect(res.text).toContain(`card.pdf · `);
    expect(res.text).toContain(`?submission=${await onlySubmissionId()}`);
    expect(res.text).not.toContain('files.test');
  });

  it('deleting the response deletes its files', async () => {
    const f = await upload();
    await submit(answers([f]));
    expect((await authenticatedRequest('delete', `/api/registration/submissions/${await onlySubmissionId()}`)).status).toBe(200);
    expect(stored.has(f.path)).toBe(false);
  });

  it('the sweep drops only old files nobody sent', async () => {
    const [kept, old, fresh] = [await upload('kept.pdf'), await upload('old.pdf'), await upload('new.pdf')];
    await submit(answers([kept]));
    await pool().query(`UPDATE registration_form_files SET created_at = NOW() - INTERVAL '3 days' WHERE file_id = ANY($1::uuid[])`, [[kept.fileId, old.fileId]]);
    await cleanup.tick();
    expect([kept, old, fresh].map((f) => stored.has(f.path))).toEqual([true, false, true]);
  });

  it('a stored answer type can’t be turned into another', async () => {
    const res = await authenticatedRequest('put', `/api/registration/forms/${ids.formId}/fields`).send({
      fields: [{ fieldId: ids.file, fieldType: 'text', label: 'Health card' }],
    });
    expect(res.status).toBe(400);
  });
});
