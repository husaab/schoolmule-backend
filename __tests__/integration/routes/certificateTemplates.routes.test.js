// Certificate Templates on a real Postgres: the migration's objects and the
// /api/certificate-templates API end to end, with the Student View that
// remembers a template. Storage is the Supabase mock; no PDF is printed here
// (the print is covered by the template's unit tests).

jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({}) } })),
}));

const fs = require('fs');
const path = require('path');
const { getTestPool } = require('../setup/setupTestDB');
const { authenticatedRequest } = require('../setup/integrationApp');
const sharp = require('sharp');
const supabase = require('../../../config/supabaseClient');
const { DEFAULT_DESIGN } = require('../../../services/certificates/design');

const SCHOOL = 'ALHAADIACADEMY';
const OTHER_SCHOOL = 'PLAYGROUND';
const BASE = '/api/certificate-templates';
const TEACHER_ID = '6a1f0c2e-1d3b-4c5a-9e8f-0000000000aa';
const OTHER_ADMIN_ID = '6a1f0c2e-1d3b-4c5a-9e8f-0000000000bb';
const MIGRATION = path.resolve(__dirname, '../../../database/migrations/certificate_templates_migration.sql');

const admin = (method, url) => authenticatedRequest(method, url);
const teacher = (method, url) => authenticatedRequest(method, url, { userId: TEACHER_ID, role: 'TEACHER', email: 'teacher.ct@example.test', username: 'Teacher CT' });
const otherAdmin = (method, url) => authenticatedRequest(method, url, { userId: OTHER_ADMIN_ID, school: OTHER_SCHOOL, email: 'admin.ct@example.test' });

const NAVY = { color: '#062f6e', accent: '#d6b25b', frame: 'double', lettering: 'classic' };

let pool;
beforeAll(() => { pool = getTestPool(); });

async function create(name, design = NAVY, extra = {}) {
  const res = await admin('post', BASE).send({ name, design, ...extra });
  expect(res.status).toBe(201);
  return res.body;
}

/** A write needs the caller's school to have a school year: give the other school one. */
async function otherSchoolYear() {
  await pool.query(`INSERT INTO schools (school_code, name) VALUES ($1, 'Playground Academy') ON CONFLICT DO NOTHING`, [OTHER_SCHOOL]);
  await pool.query(
    `INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active)
     SELECT $1, school_id, '2025-2026', '2025-09-01', '2026-06-30', TRUE FROM schools WHERE school_code = $1
     ON CONFLICT DO NOTHING`,
    [OTHER_SCHOOL],
  );
}

async function createView(overrides = {}) {
  const { rows } = await pool.query(
    `INSERT INTO student_views (school, owner_user_id, name, description, is_shared, is_system, criteria)
     VALUES ($1, NULL, $2, 'Students with an average of 90% or higher.', TRUE, TRUE, $3::jsonb)
     RETURNING view_id`,
    [overrides.school || SCHOOL, overrides.name || 'Academic Excellence', JSON.stringify({ termScope: 'active', thresholdPercent: 90, aggregationMode: 'overall_avg' })],
  );
  return rows[0].view_id;
}

describe('the migration', () => {
  it('runs again on a database that already has it', async () => {
    const sql = fs.readFileSync(MIGRATION, 'utf8');
    await expect(pool.query(sql)).resolves.toBeDefined();
    await expect(pool.query(sql)).resolves.toBeDefined();
  });

  it('keeps one default per school and one template per name', async () => {
    const insert = (name, isDefault) => pool.query(
      `INSERT INTO certificate_templates (school, name, design, is_default) VALUES ($1, $2, '{}'::jsonb, $3)`,
      [SCHOOL, name, isDefault],
    );
    await insert('First', true);
    await expect(insert('Second', true)).rejects.toMatchObject({ code: '23505' });
    await expect(insert('first', false)).rejects.toMatchObject({ code: '23505' });
  });
});

describe('templates', () => {
  it('saves a design, makes the first one the default, and lists it', async () => {
    const first = await create('Al Haadi navy');
    expect(first).toMatchObject({ name: 'Al Haadi navy', isDefault: true });
    expect(first.design).toMatchObject({ ...NAVY, paper: 'letter', datePosition: 'above' });

    const second = await create('Honour Roll', { ...NAVY, frame: 'band', title: 'Honour Roll' });
    expect(second.isDefault).toBe(false);

    const list = await admin('get', BASE);
    expect(list.status).toBe(200);
    expect(list.body.templates.map((t) => [t.name, t.isDefault])).toEqual([['Al Haadi navy', true], ['Honour Roll', false]]);
    expect(list.body.canDesign).toBe(true);
    // What prints for a school with no default of its own: Al Haadi's navy.
    expect(list.body.builtIn.design.color).toBe('#062f6e');
  });

  it('stores only what a design can hold', async () => {
    const saved = await create('Odd input', {
      color: 'red;background:url(x)',
      frame: '<script>alert(1)</script>',
      title: '  Honour   Roll  ',
      extra: 'dropped',
      signers: [{ name: 'A'.repeat(300), title: 'Teacher' }],
    });
    expect(saved.design.color).toBe(DEFAULT_DESIGN.color);
    expect(saved.design.frame).toBe('double');
    expect(saved.design.title).toBe('Honour Roll');
    expect(saved.design).not.toHaveProperty('extra');
    expect(saved.design.signers[0].name).toHaveLength(60);
    const { rows } = await pool.query(`SELECT design FROM certificate_templates WHERE template_id = $1`, [saved.templateId]);
    expect(rows[0].design).toEqual(saved.design);
  });

  it('refuses a missing name, a missing design and a name already used', async () => {
    expect((await admin('post', BASE).send({ design: NAVY })).status).toBe(400);
    expect((await admin('post', BASE).send({ name: 'No design' })).status).toBe(400);
    await create('Honour Roll');
    const again = await admin('post', BASE).send({ name: 'honour roll', design: NAVY });
    expect(again.status).toBe(409);
  });

  it('renames, redesigns and moves the default', async () => {
    const first = await create('First');
    const second = await create('Second');

    const renamed = await admin('patch', `${BASE}/${second.templateId}`).send({ name: 'Second, renamed' });
    expect(renamed.body).toMatchObject({ name: 'Second, renamed', isDefault: false });
    expect(renamed.body.design).toEqual(second.design);

    const redesigned = await admin('patch', `${BASE}/${second.templateId}`).send({ design: { ...second.design, lettering: 'script', paper: 'a4' } });
    expect(redesigned.body.design).toMatchObject({ lettering: 'script', paper: 'a4' });
    expect(redesigned.body.name).toBe('Second, renamed');

    const promoted = await admin('patch', `${BASE}/${second.templateId}`).send({ isDefault: true });
    expect(promoted.body.isDefault).toBe(true);
    const list = await admin('get', BASE);
    expect(list.body.templates.filter((t) => t.isDefault).map((t) => t.templateId)).toEqual([second.templateId]);
    expect((await admin('get', `${BASE}/${first.templateId}`)).body.isDefault).toBe(false);

    const clash = await admin('patch', `${BASE}/${first.templateId}`).send({ name: 'second, RENAMED' });
    expect(clash.status).toBe(409);
  });

  it('deletes a template and sends its views back to the default', async () => {
    const keep = await create('Keep');
    const gone = await create('Gone');
    const viewId = await createView();
    const remembered = await admin('put', `/api/student-views/${viewId}/certificate-template`).send({ templateId: gone.templateId });
    expect(remembered.status).toBe(200);
    expect((await admin('get', BASE)).body.templates.find((t) => t.templateId === gone.templateId).viewCount).toBe(1);
    expect((await admin('get', `/api/student-views/${viewId}`)).body.data.certificateTemplateId).toBe(gone.templateId);

    const deleted = await admin('delete', `${BASE}/${gone.templateId}`);
    expect(deleted.status).toBe(200);
    expect((await admin('get', `${BASE}/${gone.templateId}`)).status).toBe(404);
    expect((await admin('get', `/api/student-views/${viewId}`)).body.data.certificateTemplateId).toBeNull();
    expect((await admin('get', BASE)).body.templates.map((t) => t.templateId)).toEqual([keep.templateId]);
  });

  it("never shows or changes another school's template", async () => {
    // A write needs the caller's school to have a school year.
    await otherSchoolYear();
    const mine = await create('Mine');
    expect((await otherAdmin('get', BASE)).body.templates).toEqual([]);
    expect((await otherAdmin('get', `${BASE}/${mine.templateId}`)).status).toBe(404);
    expect((await otherAdmin('patch', `${BASE}/${mine.templateId}`).send({ name: 'Theirs' })).status).toBe(404);
    expect((await otherAdmin('delete', `${BASE}/${mine.templateId}`)).status).toBe(404);
    // Nor can a view of one school remember a template of another.
    const theirView = await createView({ school: OTHER_SCHOOL });
    const cross = await otherAdmin('put', `/api/student-views/${theirView}/certificate-template`).send({ templateId: mine.templateId });
    expect(cross.status).toBe(404);
  });

  it('lets a teacher pick and preview a template, not design one', async () => {
    const template = await create('Shared');
    const list = await teacher('get', BASE);
    expect(list.status).toBe(200);
    expect(list.body.canDesign).toBe(false);
    expect(list.body.templates).toHaveLength(1);
    expect((await teacher('post', `${BASE}/preview`).send({ templateId: template.templateId })).status).toBe(200);
    expect((await teacher('post', BASE).send({ name: 'Mine', design: NAVY })).status).toBe(403);
    expect((await teacher('patch', `${BASE}/${template.templateId}`).send({ name: 'Renamed' })).status).toBe(403);
    expect((await teacher('delete', `${BASE}/${template.templateId}`)).status).toBe(403);
    expect((await teacher('post', `${BASE}/suggest`).send({ prompt: 'Honour roll' })).status).toBe(403);
  });
});

describe('the builder', () => {
  it('says what the school has on file and what a design is made of', async () => {
    const res = await admin('get', `${BASE}/setup`);
    expect(res.status).toBe(200);
    expect(res.body.school.name).toBeTruthy();
    expect(res.body.school.name).not.toBe(SCHOOL);
    expect(res.body.has).toEqual({ logo: false, principalSignature: false, stamp: false });
    expect(res.body.options).toMatchObject({ frames: ['double', 'corners', 'band', 'plain'], letterings: ['classic', 'modern', 'script'], papers: ['letter', 'a4'] });
    expect(res.body.defaultDesign.color).toBe('#062f6e');
  });

  it('draws a preview of an unsaved design as a small page', async () => {
    const res = await admin('post', `${BASE}/preview`).send({
      design: { ...NAVY, lettering: 'script', title: 'Kindness Award', body: 'For {student}, at {school}.' },
      sample: { studentName: 'Zaynab <Haidar>', grade: 'SK', metric: 91.257, viewName: 'Ignored by the title' },
    });
    expect(res.status).toBe(200);
    expect(res.body.page).toEqual({ width: 1056, height: 816 });
    const { html } = res.body;
    expect(html).toContain('<div class="title">Kindness Award</div>');
    expect(html).toContain('Zaynab &lt;Haidar&gt;');
    expect(html).toContain('Senior Kindergarten');
    expect(html).toContain('<strong>91.26%</strong>');
    // Fonts are the web app's own files, not inlined.
    expect(html).toContain('url(/certificate-fonts/pinyon-script-latin-400-normal.woff2)');
    expect(html).not.toContain('data:font/woff2');
    expect(html.length).toBeLessThan(40000);
  });

  it('prints the preview as a real PDF and as a picture', async () => {
    const binary = (req) => req.buffer(true).parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    const pdf = await binary(admin('post', `${BASE}/preview.pdf`).send({ design: { ...NAVY, lettering: 'script', paper: 'a4' } }));
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toMatch(/application\/pdf/);
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');

    const png = await binary(admin('post', `${BASE}/preview.png`).send({ design: NAVY }));
    expect(png.status).toBe(200);
    expect(png.headers['content-type']).toMatch(/image\/png/);
    expect(png.body.subarray(1, 4).toString()).toBe('PNG');
    // A Letter page at one CSS pixel per pixel.
    expect(png.body.readUInt32BE(16)).toBe(1056);
    expect(png.body.readUInt32BE(20)).toBe(816);
  }, 60000);

  it('previews a real student without an average or a grade as they will print', async () => {
    const res = await admin('post', `${BASE}/preview`).send({
      design: NAVY,
      sample: { studentName: 'Bilal Bashir', grade: '', metric: null, viewName: 'Perfect Attendance', viewDescription: '' },
    });
    expect(res.status).toBe(200);
    expect(res.body.html).toContain('Bilal Bashir');
    expect(res.body.html).not.toContain('Achieved Average');
    expect(res.body.html).not.toContain('class="grade"');
    expect(res.body.html).not.toContain('class="body"');
    // With no student at all, the sample fills everything in.
    const sample = await admin('post', `${BASE}/preview`).send({ design: NAVY });
    expect(sample.body.html).toContain('Achieved Average: <strong>94.5%</strong>');
  });

  it('previews what prints today when no design or template is given', async () => {
    const before = await admin('post', `${BASE}/preview`).send({});
    expect(before.body.design.color).toBe('#062f6e');
    await create('Now the default', { color: '#14532d', accent: '#9aa5b1', frame: 'plain' });
    const after = await admin('post', `${BASE}/preview`).send({ paper: 'a4' });
    expect(after.body.design).toMatchObject({ color: '#14532d', frame: 'plain', paper: 'a4' });
    expect(after.body.page).toEqual({ width: 1123, height: 794 });
  });
});

describe('free layout', () => {
  beforeEach(() => supabase._reset());

  it('turns a simple design into loose pieces without saving anything, and saves them when asked', async () => {
    const res = await admin('post', `${BASE}/free-layout`).send({ design: { ...NAVY, title: 'Honour Roll' } });
    expect(res.status).toBe(200);
    const { design } = res.body;
    expect(design.layout.orientation).toBe('landscape');
    expect(design.layout.elements.length).toBeGreaterThan(8);
    expect(design.layout.elements.map((e) => e.text)).toContain('Honour Roll');
    expect((await admin('get', BASE)).body.templates).toEqual([]);

    // Moved, restyled and turned portrait, then saved and read back the same.
    const name = design.layout.elements.find((e) => e.text === '{student}');
    Object.assign(name, { x: 5, y: 30, size: 6, color: '#14532d' });
    design.layout.orientation = 'portrait';
    const saved = await create('Free one', design);
    expect(saved.design.layout.orientation).toBe('portrait');
    expect(saved.design.layout.elements.find((e) => e.id === name.id)).toMatchObject({ x: 5, y: 30, size: 6, color: '#14532d' });
    expect((await admin('get', `${BASE}/${saved.templateId}`)).body.design.layout).toEqual(saved.design.layout);

    const preview = await admin('post', `${BASE}/preview`).send({ templateId: saved.templateId });
    expect(preview.body.page).toEqual({ width: 816, height: 1056 });
    expect(preview.body.html).toContain(`data-el="${name.id}"`);
    expect(preview.body.html).toContain('Sample Student');

    // Asking again for a design that already has a layout changes nothing.
    const again = await admin('post', `${BASE}/free-layout`).send({ design: saved.design });
    expect(again.body.design.layout).toEqual(saved.design.layout);
    expect((await teacher('post', `${BASE}/free-layout`).send({ design: NAVY })).status).toBe(403);
  });

  it("keeps an uploaded picture as WebP in the school's own folder, and prints it only for that school", async () => {
    const png = await sharp({ create: { width: 40, height: 20, channels: 4, background: '#062f6e' } }).png().toBuffer();
    const res = await admin('post', `${BASE}/uploads`).attach('file', png, { filename: 'border.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body.path).toMatch(/^ALHAADIACADEMY\/certificates\/[0-9a-f-]{36}\.webp$/);
    const [path, bytes, options] = supabase._mockStorage.upload.mock.calls.at(-1);
    expect(path).toBe(res.body.path);
    expect(options).toMatchObject({ contentType: 'image/webp', upsert: false });
    expect((await sharp(bytes).metadata()).format).toBe('webp');

    const layout = { orientation: 'landscape', elements: [{ id: 'art', type: 'image', x: 0, y: 0, w: 100, h: 100, source: 'upload', path: res.body.path, fit: 'cover' }] };
    const mine = await admin('post', `${BASE}/preview`).send({ design: { ...NAVY, layout } });
    expect(mine.body.html).toMatch(/data-el="art"[^>]*><img src="https:\/\/mock-signed-url\.com/);
    // Another school naming this school's picture gets nothing printed.
    await otherSchoolYear();
    const theirs = await otherAdmin('post', `${BASE}/preview`).send({ design: { ...NAVY, layout } });
    expect(theirs.status).toBe(200);
    expect(theirs.body.html).not.toContain('<img');
  });

  it('refuses a file that is not a picture, and anyone who cannot design', async () => {
    const notPicture = await admin('post', `${BASE}/uploads`).attach('file', Buffer.from('<svg onload=alert(1)>'), { filename: 'x.svg', contentType: 'image/svg+xml' });
    expect(notPicture.status).toBe(400);
    const fake = await admin('post', `${BASE}/uploads`).attach('file', Buffer.from('not really a png'), { filename: 'x.png', contentType: 'image/png' });
    expect(fake.status).toBe(400);
    expect(supabase._mockStorage.upload).not.toHaveBeenCalled();
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#fff' } }).png().toBuffer();
    expect((await teacher('post', `${BASE}/uploads`).attach('file', png, { filename: 'a.png', contentType: 'image/png' })).status).toBe(403);
  });
});
