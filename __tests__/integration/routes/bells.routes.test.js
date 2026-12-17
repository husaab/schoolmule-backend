// School bells: the office's page (/api/bells) and the bell device by the
// speakers (/api/bells/device). Synthetic identities only.
const request = require('supertest');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const time = require('../../../services/bells/time');
const worker = require('../../../services/bells/healthWorker');
const { bellAlertHandler } = require('../../../services/bells/alertEmail');
const supabase = require('../../../config/supabaseClient');

const SCHOOL = 'ALHAADIACADEMY';
const OTHER = 'PLAYGROUND';
const ADMIN = { userId: '550e8400-e29b-41d4-a716-446655440b01', email: 'office@example.test', role: 'ADMIN' };
const TEACHER = { userId: '550e8400-e29b-41d4-a716-446655440b02', email: 'teacher@example.test', role: 'TEACHER' };
const PARENT = { userId: '550e8400-e29b-41d4-a716-446655440b03', email: 'parent@example.test', role: 'PARENT' };
const OTHER_ADMIN = { userId: '550e8400-e29b-41d4-a716-446655440b04', email: 'other@example.test', role: 'ADMIN', school: OTHER };
const ZONE = 'America/Toronto';
const MP3 = Buffer.concat([Buffer.from('ID3\x04', 'latin1'), Buffer.alloc(64)]);
const BELL = { timeMin: 495, days: [1, 2, 3, 4, 5], label: 'School starts', sound: 'builtin:bell', ringSeconds: 5 };

describe('Integration: school bells', () => {
  let pool;
  let today;
  beforeAll(() => { getApp(); pool = getTestPool(); });
  beforeEach(async () => {
    await pool.query(`INSERT INTO schools (school_code, name) VALUES ($1, 'Playground School')`, [OTHER]);
    await pool.query(`UPDATE school_years SET start_date = CURRENT_DATE - 60, end_date = CURRENT_DATE + 200`);
    today = time.schoolNow(ZONE).date;
  });

  const api = async (method, path, { who = ADMIN, body, status = 200 } = {}) => {
    const req = authenticatedRequest(method, `/api/bells${path}`, who);
    const res = await (body === undefined ? req : req.send(body));
    if (res.status !== status) throw new Error(`${method} ${path}: expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body.data ?? res.body;
  };
  const page = (who) => api('get', '', { who });
  const addBell = (extra = {}, status = 201, who = ADMIN) => api('post', '', { who, body: { ...BELL, ...extra }, status });

  const device = async (path, body, token, status = 200) => {
    const req = request(getApp()).post(`/api/bells/device${path}`);
    if (token) req.set('Authorization', `Bearer ${token}`);
    const res = await req.send(body);
    if (res.status !== status) throw new Error(`device ${path}: expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body.data ?? res.body;
  };
  const UP = { running: true, audio: 'ok', foreground: true, platform: 'android', version: '1' };
  const sync = (token, extra = {}, status = 200) => device('/sync', { rev: 0, status: UP, ...extra }, token, status);
  // Pairing straight through the service: the route's limiter is for networks, not tests.
  const paired = async (who = ADMIN, name = 'Office tablet') => {
    const made = await api('post', '/devices', { who, body: { name }, status: 201 });
    const got = await require('../../../services/bells/devices').pair({ code: made.pairingCode, platform: 'android' });
    return { token: got.token, id: made.device.id };
  };

  describe('who may use it', () => {
    it('admins yes; teachers and parents no; a custom role only with the bells permission', async () => {
      await page();
      await api('get', '', { who: TEACHER, status: 403 });
      await api('get', '', { who: PARENT, status: 403 });
      await api('post', '/ring', { who: TEACHER, body: {}, status: 403 });
      await addBell({}, 403, TEACHER);

      const role = async (permissions) => (await pool.query(
        `INSERT INTO staff_roles (school, name, permissions) VALUES ($1, $2, $3) RETURNING role_id`, [SCHOOL, `Role ${permissions}`, permissions],
      )).rows[0].role_id;
      await pool.query(`UPDATE users SET staff_role_id = $1 WHERE user_id = $2`, [await role(['school_setup']), TEACHER.userId]);
      require('../../../services/access/accessStore').invalidateAll();
      await api('get', '', { who: TEACHER, status: 403 });
      await pool.query(`UPDATE users SET staff_role_id = $1 WHERE user_id = $2`, [await role(['bells']), TEACHER.userId]);
      require('../../../services/access/accessStore').invalidateAll();
      await page(TEACHER);
    });

    it('works with a past school year selected, which refuses other changes', async () => {
      const { rows: [past] } = await pool.query(
        `INSERT INTO school_years (school, school_id, label, start_date, end_date)
         SELECT $1, school_id, '2019-2020', '2019-09-01', '2020-06-30' FROM schools WHERE school_code = $1 RETURNING school_year_id`, [SCHOOL],
      );
      const res = await authenticatedRequest('post', '/api/bells', ADMIN).set('X-School-Year', past.school_year_id).send(BELL);
      expect(res.status).toBe(201);
    });
  });

  describe('the bell list', () => {
    it('adds, changes, switches off and deletes', async () => {
      const bell = await addBell();
      expect(bell).toMatchObject({ ...BELL, enabled: true, fromTimetable: false });
      expect(await api('patch', `/${bell.id}`, { body: { enabled: false } })).toMatchObject({ ...BELL, enabled: false });
      expect(await api('patch', `/${bell.id}`, { body: { timeMin: 500, label: ' Late start ', ringSeconds: null } }))
        .toMatchObject({ timeMin: 500, label: 'Late start', ringSeconds: null, enabled: false, sound: 'builtin:bell' });
      await api('delete', `/${bell.id}`);
      expect((await page()).bells).toEqual([]);
      await api('delete', `/${bell.id}`, { status: 404 });
      await api('patch', '/not-an-id', { body: { enabled: true }, status: 404 });
    });

    it('refuses two bells at once, unless their days differ or one is off', async () => {
      await addBell();
      const clash = await addBell({ days: [5, 6] }, 409);
      expect(clash).toMatchObject({ code: 'BELL_CLASH', message: "There's already a bell at 8:15 a.m., Friday." });
      await addBell({ days: [6] });
      const off = await addBell({ enabled: false });
      await api('patch', `/${off.id}`, { body: { enabled: true }, status: 409 });
    });

    it.each([
      ['no time', { timeMin: undefined }], ['a time past midnight', { timeMin: 1440 }], ['a time as text', { timeMin: '8:15' }],
      ['no days', { days: [] }], ['a day that is not one', { days: [8] }], ['a long label', { label: 'x'.repeat(61) }],
      ['a made-up sound', { sound: 'builtin:airhorn' }], ['an odd length', { ringSeconds: 7 }],
    ])('refuses %s', async (_what, extra) => { await addBell(extra, 400); });

    it('pauses everything and turns it back on', async () => {
      expect(await api('patch', '/settings', { body: { enabled: false } })).toEqual({ enabled: false });
      expect((await page()).settings.enabled).toBe(false);
      await api('patch', '/settings', { body: { enabled: 'yes' }, status: 400 });
    });
  });

  describe('one-day changes', () => {
    it('saves a silent day or its own bells, and removes them', async () => {
      const date = time.addDays(today, 3);
      await api('put', `/days/${date}`, { body: { silent: true } });
      expect((await page()).days).toEqual([{ date, silent: true, bells: [], note: null }]);
      const saved = await api('put', `/days/${date}`, { body: { bells: [{ timeMin: 720, label: 'Dismissal' }, { timeMin: 500 }], note: 'Early dismissal' } });
      expect(saved).toMatchObject({ silent: false, note: 'Early dismissal', bells: [{ timeMin: 500 }, { timeMin: 720, label: 'Dismissal', sound: 'builtin:bell', ringSeconds: null }] });
      await api('delete', `/days/${date}`);
      await api('delete', `/days/${date}`, { status: 404 });
    });
    it('refuses a past day, a bad date, an empty list and two bells in a minute', async () => {
      await api('put', `/days/${time.addDays(today, -1)}`, { body: { silent: true }, status: 400 });
      await api('put', '/days/2026-02-30', { body: { silent: true }, status: 400 });
      await api('put', `/days/${today}`, { body: { bells: [] }, status: 400 });
      await api('put', `/days/${today}`, { body: { bells: [{ timeMin: 500 }, { timeMin: 500 }] }, status: 409 });
    });
  });

  describe('the timetable', () => {
    it('says when none is published', async () => {
      expect((await page()).timetable).toBeNull();
      await api('get', '/timetable', { status: 404 });
    });
    it('suggests times without a bell and adds the ticked ones', async () => {
      const { rows: [{ school_year_id: year, school_id: schoolId }] } = await pool.query(`SELECT * FROM school_years WHERE school = $1 AND is_active`, [SCHOOL]);
      const { rows: [{ schedule_id: id }] } = await pool.query(
        `INSERT INTO planner_schedules (school, school_id, name, status, school_year_id, published_at) VALUES ($1, $2, 'Winter timetable', 'published', $3, NOW()) RETURNING schedule_id`, [SCHOOL, schoolId, year],
      );
      const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'planner_schedule_fixed_blocks'`)).rows.map((r) => r.column_name);
      expect(cols).toEqual(expect.arrayContaining(['day_of_week', 'start_min', 'end_min', 'label']));
      await pool.query(
        `INSERT INTO planner_schedule_fixed_blocks (schedule_id, school, school_id, class_group_ids, label, day_of_week, start_min, end_min, school_year_id)
         VALUES ($1, $2, $3, '[]', 'Lunch', 1, 720, 760, $4), ($1, $2, $3, '[]', 'Recess', 1, 600, 615, $4)`, [id, SCHOOL, schoolId, year],
      );
      await addBell({ timeMin: 615, label: 'Back to class' });
      const { name, bells } = await api('get', '/timetable');
      expect(name).toBe('Winter timetable');
      expect(bells.map((b) => [b.timeMin, b.label])).toEqual([[600, 'Recess'], [720, 'Lunch'], [760, 'Dismissal']]);
      const added = await api('post', '/timetable', { body: { bells: bells.slice(0, 2), sound: 'builtin:chime', ringSeconds: 10 }, status: 201 });
      expect(added).toHaveLength(2);
      expect(added[0]).toMatchObject({ timeMin: 600, days: [1], sound: 'builtin:chime', ringSeconds: 10, fromTimetable: true });
      expect((await api('get', '/timetable')).bells.map((b) => b.timeMin)).toEqual([760]);
      // All or nothing: a clash part-way adds none of them.
      await api('post', '/timetable', { body: { bells: [{ timeMin: 800, days: [1] }, { timeMin: 600, days: [1] }] }, status: 409 });
      expect((await page()).bells).toHaveLength(3);
    });
  });

  describe('sounds', () => {
    // Form fields go as text, the way a browser sends them.
    const upload = (file, name, status = 201, fields = {}) => {
      const req = authenticatedRequest('post', '/api/bells/sounds', ADMIN).field('name', name);
      Object.entries(fields).forEach(([key, value]) => req.field(key, String(value)));
      return req.attach('file', file, 'bell.mp3').then((res) => {
        if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
        return res.body.data ?? res.body;
      });
    };
    const rev = async () => (await page()).settings.rev;

    it('keeps an mp3, renames it, and will not delete one a bell uses', async () => {
      const sound = await upload(MP3, 'Morning nasheed');
      expect(sound).toMatchObject({
        name: 'Morning nasheed', bytes: MP3.length, url: expect.stringContaining(`${SCHOOL}/`), durationMs: null, startMs: null, endMs: null,
      });
      expect(await api('patch', `/sounds/${sound.id}`, { body: { name: 'Nasheed' } })).toMatchObject({ name: 'Nasheed' });
      const bell = await addBell({ sound: sound.id });
      expect(await api('delete', `/sounds/${sound.id}`, { status: 409 })).toMatchObject({ code: 'SOUND_IN_USE' });
      await api('delete', `/${bell.id}`);
      await api('delete', `/sounds/${sound.id}`);
      expect(supabase._mockStorage.remove).toHaveBeenCalled();
    });
    it('refuses a file that is not audio, or too big', async () => {
      expect(await upload(Buffer.from('<html>not a sound at all</html>'), 'Nope', 400)).toMatchObject({ code: 'NOT_AUDIO' });
      expect(await upload(Buffer.concat([MP3, Buffer.alloc(20 * 1024 * 1024)]), 'Huge', 400))
        .toMatchObject({ code: 'SOUND_TOO_BIG', message: 'A sound can be up to 20 MB.' });
    });

    it('keeps where an upload starts and ends, and how long the file is', async () => {
      const sound = await upload(MP3, 'Athan', 201, { startMs: 1500, endMs: 61000, durationMs: 240000.4 });
      expect(sound).toMatchObject({ name: 'Athan', startMs: 1500, endMs: 61000, durationMs: 240000 });
      expect((await page()).sounds).toEqual([{
        id: sound.id, name: 'Athan', bytes: MP3.length, url: expect.any(String), durationMs: 240000, startMs: 1500, endMs: 61000,
      }]);
      // An empty field is no start: the sound plays from the top.
      expect(await upload(MP3, 'Chime', 201, { startMs: '', endMs: 500 })).toMatchObject({ startMs: null, endMs: 500 });
    });

    it('refuses a part under half a second, a made-up time, and a file over 10 minutes, before storing it', async () => {
      supabase._mockStorage.upload.mockClear();
      const refused = await upload(MP3, 'Short', 400, { startMs: 1000, endMs: 1499 });
      expect(refused).toMatchObject({ code: 'BAD_TRIM', message: 'Choose where the sound starts and ends.' });
      expect(await upload(MP3, 'Odd', 400, { startMs: 'soon' })).toMatchObject({ code: 'BAD_TRIM' });
      expect(await upload(MP3, 'Late', 400, { startMs: 3600001 })).toMatchObject({ code: 'BAD_TRIM' });
      const long = await upload(MP3, 'Long', 400, { durationMs: 600001 });
      expect(long).toMatchObject({ code: 'SOUND_TOO_LONG', message: 'A sound can be up to 10 minutes long.' });
      expect(supabase._mockStorage.upload).not.toHaveBeenCalled();
      expect((await page()).sounds).toEqual([]);
    });

    it('changes where a sound starts and ends, and tells the devices', async () => {
      const sound = await upload(MP3, 'Athan', 201, { durationMs: 240000 });
      const before = await rev();
      expect(await api('patch', `/sounds/${sound.id}`, { body: { startMs: 2000, endMs: 90000 } }))
        .toMatchObject({ id: sound.id, name: 'Athan', durationMs: 240000, startMs: 2000, endMs: 90000, url: expect.any(String) });
      expect(await rev()).toBeGreaterThan(before);

      // null clears only the key given; a key left out stays.
      expect(await api('patch', `/sounds/${sound.id}`, { body: { endMs: null } })).toMatchObject({ startMs: 2000, endMs: null });
      expect(await api('patch', `/sounds/${sound.id}`, { body: { name: 'Athan (short)' } }))
        .toMatchObject({ name: 'Athan (short)', startMs: 2000, endMs: null });

      // The pair is checked as it would be saved; a refusal changes nothing.
      const kept = await rev();
      expect(await api('patch', `/sounds/${sound.id}`, { body: { endMs: 2400 }, status: 400 })).toMatchObject({ code: 'BAD_TRIM' });
      expect(await api('patch', `/sounds/${sound.id}`, { body: {}, status: 400 })).toMatchObject({ code: 'BAD_REQUEST' });
      expect(await rev()).toBe(kept);
      await api('patch', '/sounds/not-an-id', { body: { name: 'x' }, status: 404 });
      await api('patch', `/sounds/${sound.id}`, { who: OTHER_ADMIN, body: { startMs: 0 }, status: 404 });
      expect((await page()).sounds[0]).toMatchObject({ name: 'Athan (short)', startMs: 2000, endMs: null });
    });

    it('gives a device each sound with where it starts and ends', async () => {
      const { token } = await paired();
      const sound = await upload(MP3, 'Athan', 201, { startMs: 1000, endMs: 30000, durationMs: 240000 });
      const first = await sync(token);
      expect(first.schedule.sounds).toEqual([{ id: sound.id, url: expect.any(String), startMs: 1000, endMs: 30000 }]);
      await api('patch', `/sounds/${sound.id}`, { body: { startMs: null } });
      const next = await sync(token, { rev: first.rev });
      expect(next.rev).toBeGreaterThan(first.rev);
      expect(next.schedule.sounds).toEqual([{ id: sound.id, url: expect.any(String), startMs: null, endMs: 30000 }]);
    });
  });

  describe('a bell device', () => {
    it('pairs with its code once, and the code is not kept', async () => {
      const made = await api('post', '/devices', { body: { name: 'Office tablet' }, status: 201 });
      expect(made.pairingCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(made.device).toMatchObject({ name: 'Office tablet', paired: false, codeWaiting: true, health: { state: 'waiting' } });
      const { rows: [row] } = await pool.query(`SELECT * FROM school_bell_devices`);
      expect(JSON.stringify(row)).not.toContain(made.pairingCode.replace('-', ''));

      await device('/pair', { code: 'WRNGCDE2' }, null, 400);
      const got = await device('/pair', { code: made.pairingCode.toLowerCase(), platform: 'ios' });
      expect(got).toMatchObject({ name: 'Office tablet', schoolName: 'Al Haadi Academy', token: expect.stringMatching(/^smbd_/) });
      expect(JSON.stringify((await pool.query(`SELECT * FROM school_bell_devices`)).rows)).not.toContain(got.token);
      await device('/pair', { code: made.pairingCode }, null, 400);
    });

    it('refuses a code that has run out; a new one works and retires the old device', async () => {
      const { token, id } = await paired();
      await sync(token);
      const again = await api('post', `/devices/${id}/code`);
      await sync(token); // still rings until the new code is used
      await pool.query(`UPDATE school_bell_devices SET pair_expires_at = NOW() - interval '1 second'`);
      await device('/pair', { code: again.pairingCode }, null, 400);
      const third = await api('post', `/devices/${id}/code`);
      const { token: fresh } = await device('/pair', { code: third.pairingCode });
      await sync(fresh);
      expect(await sync(token, {}, 401)).toMatchObject({ code: 'BELL_DEVICE_REVOKED' });
    });

    it('gets the schedule when its copy is old, and nothing more', async () => {
      const { token } = await paired();
      await addBell();
      await addBell({ timeMin: 600, enabled: false });
      await pool.query(
        `INSERT INTO school_calendar_events (school, title, category, start_date, end_date, is_school_closed) VALUES ($1, 'Winter break', 'holiday', $2, $3, true)`,
        [SCHOOL, time.addDays(today, 2), time.addDays(today, 3)],
      );
      const first = await sync(token);
      expect(first.schedule).toMatchObject({
        rev: first.rev, timezone: ZONE, enabled: true, schoolName: 'Al Haadi Academy',
        bells: [{ timeMin: 495, days: [1, 2, 3, 4, 5], label: 'School starts' }],
        closed: [{ date: time.addDays(today, 2), reason: 'calendar', title: 'Winter break' }, { date: time.addDays(today, 3) }],
      });
      expect((await sync(token, { rev: first.rev })).schedule).toBeUndefined();
      expect((await sync(token, { rev: first.rev, full: true })).schedule).toBeDefined();
      await addBell({ timeMin: 700 });
      const next = await sync(token, { rev: first.rev });
      expect(next.rev).toBeGreaterThan(first.rev);
      expect(next.schedule.bells).toHaveLength(2);
    });

    it('is shown to the office: running, how its last bell went, and gone when removed', async () => {
      const { token, id } = await paired();
      await sync(token, { status: { ...UP, lastRing: { date: today, timeMin: 495, at: 1, lateSec: 2 }, nextBell: { date: today, timeMin: 600 } } });
      const [d] = await api('get', '/devices');
      expect(d).toMatchObject({ id, paired: true, codeWaiting: false, health: { state: 'running', line: 'Running, next bell 10:00 a.m.' }, lastRing: { timeMin: 495, lateSec: 2 } });
      expect(JSON.stringify(d)).not.toMatch(/hash|token/i);
      // The app (1.0.5 on) rings with its screen off: that's running, not "behind another window".
      await sync(token, { status: { ...UP, foreground: false, background: 'ok', nextBell: { date: today, timeMin: 600 } } });
      expect((await api('get', '/devices'))[0].health).toEqual({ state: 'running', line: 'Running with the screen off, next bell 10:00 a.m.' });
      await api('patch', `/devices/${id}`, { body: { name: 'Gym tablet' } });
      expect((await sync(token)).name).toBe('Gym tablet');
      await api('delete', `/devices/${id}`);
      expect(await sync(token, {}, 401)).toMatchObject({ code: 'BELL_DEVICE_REVOKED' });
    });

    it('can disconnect itself', async () => {
      const { token } = await paired();
      await device('/unpair', {}, token);
      expect((await page()).devices).toEqual([]);
    });

    it('is limited to five a school, and needs a real token', async () => {
      for (let i = 0; i < 5; i += 1) await api('post', '/devices', { body: { name: `Tablet ${i}` }, status: 201 });
      await api('post', '/devices', { body: { name: 'One more' }, status: 409 });
      await api('post', '/devices', { body: { name: ' ' }, status: 400 });
      await sync('smbd_madeup', {}, 401);
      await device('/sync', {}, null, 401);
    });

    it('cannot open anything else with its token', async () => {
      const { token } = await paired();
      for (const path of ['/api/bells', '/api/students', '/api/auth/me']) {
        const res = await request(getApp()).get(path).set('Authorization', `Bearer ${token}`);
        expect([401, 403]).toContain(res.status);
      }
    });
  });

  describe('Ring now', () => {
    it('reaches the device once, and the office hears it rang', async () => {
      const { token } = await paired();
      const { commandId } = await api('post', '/ring', { body: { sound: 'builtin:chime', ringSeconds: 5 } });
      expect((await api('get', '/devices'))[0].command).toEqual({ id: commandId, kind: 'ring', state: 'pending' });
      expect((await sync(token)).command).toEqual({ id: commandId, kind: 'ring', sound: 'builtin:chime', ringSeconds: 5 });
      expect((await sync(token, { result: { id: 'another', state: 'rang' } })).command).not.toBeNull();
      expect((await sync(token, { result: { id: commandId, state: 'rang' } })).command).toBeNull();
      expect((await sync(token)).command).toBeNull();
      expect((await api('get', '/devices'))[0].command.state).toBe('rang');
      const { rows } = await pool.query(`SELECT action, actor_user_id FROM audit_log`);
      expect(rows).toEqual([{ action: 'bells.ring', actor_user_id: ADMIN.userId }]);
    });
    it('never rings late', async () => {
      const { token } = await paired();
      await api('post', '/ring', { body: {} });
      await pool.query(`UPDATE school_bell_devices SET command = jsonb_set(command, '{expiresAt}', to_jsonb(to_char((NOW() - interval '1 second') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))`);
      expect((await sync(token)).command).toBeNull();
      expect((await api('get', '/devices'))[0].command.state).toBe('expired');
    });
    it('is replaced by Stop, and needs a paired device', async () => {
      await api('post', '/ring', { body: {}, status: 409 });
      await api('post', '/devices', { body: { name: 'Not paired yet' }, status: 201 });
      await api('post', '/ring', { body: {}, status: 409 });
      const { token } = await paired();
      await api('post', '/ring', { body: {} });
      const { commandId } = await api('post', '/stop', { body: {} });
      expect((await sync(token)).command).toEqual({ id: commandId, kind: 'stop' });
    });
  });

  it("keeps schools apart: bells, days, sounds, devices and Ring now", async () => {
    const bell = await addBell();
    await api('put', `/days/${today}`, { body: { silent: true } });
    const { token, id } = await paired();
    const theirs = await page(OTHER_ADMIN);
    expect(theirs).toMatchObject({ bells: [], days: [], sounds: [], devices: [] });
    await api('patch', `/${bell.id}`, { who: OTHER_ADMIN, body: { enabled: false }, status: 404 });
    await api('delete', `/${bell.id}`, { who: OTHER_ADMIN, status: 404 });
    await api('delete', `/days/${today}`, { who: OTHER_ADMIN, status: 404 });
    await api('delete', `/devices/${id}`, { who: OTHER_ADMIN, status: 404 });
    await api('post', `/devices/${id}/code`, { who: OTHER_ADMIN, status: 404 });
    await api('post', '/ring', { who: OTHER_ADMIN, body: {}, status: 409 });
    await paired(OTHER_ADMIN);
    await api('post', '/ring', { who: OTHER_ADMIN, body: { deviceIds: [id] }, status: 409 });
    await api('post', '/ring', { who: OTHER_ADMIN, body: {} });
    const mine = await sync(token);
    expect(mine.command).toBeNull();
    expect(mine.schedule.bells).toHaveLength(1);
  });

  describe('when a device stops', () => {
    // A Monday at 8:00 a.m. in Toronto, 15 minutes before the first bell.
    const MONDAY = '2026-12-14';
    const at = (hhmmss) => new Date(`${MONDAY}T${hhmmss}-05:00`);
    const outbox = async () => (await pool.query(`SELECT * FROM email_outbox WHERE kind = 'bell_device_alert'`)).rows;
    const lastSeen = (when, extra = '') => pool.query(`UPDATE school_bell_devices SET last_seen_at = $1 ${extra}`, [when]);

    beforeEach(async () => {
      await pool.query(`UPDATE school_years SET start_date = '2026-09-01', end_date = '2027-06-30'`);
      await api('get', '', {}); // makes the admin account, which holds `bells`
      await addBell();
      await addBell({ timeMin: 930 });
      const { token } = await paired();
      await sync(token);
    });

    it('emails once, after three minutes, and starts over when it is back', async () => {
      await lastSeen(at('07:50:00'));
      expect(await worker.tick(at('08:00:00'))).toBe(0);
      expect(await worker.tick(at('08:02:00'))).toBe(0);
      expect(await worker.tick(at('08:03:00'))).toBe(1);
      expect(await worker.tick(at('08:04:00'))).toBe(0);
      const rows = await outbox();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ recipient_email: ADMIN.email, recipient_user_id: ADMIN.userId });
      await lastSeen(at('08:10:00'));
      await worker.tick(at('08:10:30'));
      expect((await pool.query(`SELECT unhealthy_since, alert_open FROM school_bell_devices`)).rows[0]).toEqual({ unhealthy_since: null, alert_open: false });
      // Down again within the hour: no second email. After it, one more.
      await worker.tick(at('08:20:00'));
      expect(await worker.tick(at('08:25:00'))).toBe(0);
      expect(await worker.tick(at('09:04:00'))).toBe(1);
    });

    it('stays quiet outside bell hours, at weekends, on closed days, and for a device behind a window', async () => {
      await lastSeen(at('06:00:00'));
      for (const t of ['06:30:00', '06:40:00', '15:31:00', '15:40:00', '22:00:00']) expect(await worker.tick(at(t))).toBe(0);
      for (const m of [0, 5, 10]) expect(await worker.tick(new Date(`2026-12-13T09:${String(m).padStart(2, '0')}:00-05:00`))).toBe(0);
      await pool.query(`INSERT INTO school_calendar_events (school, title, category, start_date, is_school_closed) VALUES ($1, 'PA day', 'pa-day', $2, true)`, [SCHOOL, MONDAY]);
      for (const t of ['09:00:00', '09:05:00']) expect(await worker.tick(at(t))).toBe(0);
      await pool.query(`DELETE FROM school_calendar_events`);
      await lastSeen(at('10:00:00'), `, status = status || '{"foreground": false}'`);
      for (const t of ['10:00:30', '10:01:00']) expect(await worker.tick(at(t))).toBe(0);
      expect(await outbox()).toEqual([]);
    });

    it('says nothing about a device that has never run, or a school that paused its bells', async () => {
      await lastSeen(at('07:00:00'), ', first_started_at = NULL');
      for (const t of ['08:00:00', '08:05:00']) expect(await worker.tick(at(t))).toBe(0);
      await lastSeen(at('07:00:00'), ', first_started_at = NOW()');
      await api('patch', '/settings', { body: { enabled: false } });
      for (const t of ['09:00:00', '09:05:00']) expect(await worker.tick(at(t))).toBe(0);
    });

    it('builds the email when it is sent, and drops it if the device is back', async () => {
      await lastSeen(at('07:48:00'));
      const { rows: [{ device_id: id }] } = await pool.query(`SELECT device_id FROM school_bell_devices`);
      const job = { subject_id: id, recipient_email: ADMIN.email };
      const { message, push } = await bellAlertHandler.build(job, [], { now: at('08:00:00') });
      expect(message.subject).toBe("The school bells aren't running (Office tablet)");
      expect(message.html).toContain('has been offline since 7:48 a.m.');
      expect(message.html).toContain('The next bell is at 8:15 a.m.');
      expect(push).toMatchObject({ category: 'reminders', path: '/admin-panel/bells' });
      await lastSeen(at('08:00:30'));
      expect(await bellAlertHandler.build(job, [], { now: at('08:01:00') })).toEqual({ skip: 'Running again' });
      await pool.query(`DELETE FROM school_bell_devices`);
      expect(await bellAlertHandler.build(job, [], { now: at('08:01:00') })).toEqual({ skip: 'Device removed' });
    });

    it('never starts on a laptop', () => {
      expect(worker.enabled()).toBe(false);
    });
  });
});
