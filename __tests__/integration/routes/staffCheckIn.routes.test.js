// Staff check-in (/api/staff-check-in): taps on and off the school network,
// absences, "seen at school", the office's board, fixes, settings and export,
// the reminder worker, and the old /checkin. Synthetic identities only; the
// address a request comes from is X-Real-IP (middleware/realClientIp.js).
const ExcelJS = require('exceljs');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const clock = require('../../../services/staffCheckIn/clock');
const worker = require('../../../services/staffCheckIn/reminderWorker');

const SCHOOL = 'ALHAADIACADEMY';
const OFFICE = { userId: '550e8400-e29b-41d4-a716-446655440c01', email: 'office@example.test', role: 'ADMIN' };
const TEACHER = { userId: '550e8400-e29b-41d4-a716-446655440c02', email: 'teacher@example.test', role: 'TEACHER' };
const PARENT = { userId: '550e8400-e29b-41d4-a716-446655440c03', email: 'parent@example.test', role: 'PARENT' };
const SCHOOL_IP = '203.0.113.7';
const HOME_IP = '198.51.100.9';

describe('Integration: staff check-in', () => {
  let pool;
  let today;
  beforeAll(() => { getApp(); pool = getTestPool(); });
  beforeEach(async () => {
    await pool.query(`UPDATE school_years SET start_date = CURRENT_DATE - 60, end_date = CURRENT_DATE + 200`);
    today = clock.torontoNow().date;
  });

  const api = async (method, path, { who = TEACHER, body, ip = SCHOOL_IP, status = 200 } = {}) => {
    const req = authenticatedRequest(method, path, who).set('X-Real-IP', ip);
    const res = await (body === undefined ? req : req.send(body));
    if (res.status !== status) throw new Error(`${method} ${path}: expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res;
  };
  const own = (method, path, opts) => api(method, `/api/staff-check-in${path}`, opts).then((r) => r.body.data ?? r.body);
  const tap = (action, opts = {}) => own('post', '/tap', { body: { action }, ...opts });
  const saveSchoolNetwork = () => own('post', '/setup/networks', { who: OFFICE, body: { label: 'Main Wi-Fi' }, status: 201 });
  const events = async () => (await pool.query(`SELECT * FROM staff_check_in_events ORDER BY created_at`)).rows;
  const payRecord = async () => (await pool.query(
    `SELECT status, to_char(attendance_date, 'YYYY-MM-DD') AS day FROM teacher_attendance WHERE teacher_id = $1`, [TEACHER.userId],
  )).rows;

  describe('without a school network saved', () => {
    it('taps are timed by the server and anyone may tap from anywhere', async () => {
      const day = await own('post', '/tap', { body: { action: 'in', date: '2020-01-01' }, ip: HOME_IP });
      expect(day).toMatchObject({ date: today, networkCheck: false, onSchoolNetwork: null, canTapHere: true, nextAction: 'out' });
      expect(day.summary.status).toBe('in');
      expect(await payRecord()).toEqual([{ status: 'PRESENT', day: today }]);
      expect((await events())[0]).toMatchObject({ action: 'in', network: 'not_checked', network_key: null, source: 'web' });

      await tap('in', { status: 409 });
      await tap('out', { ip: HOME_IP });
      const back = await own('post', '/tap', { body: { action: 'in', source: 'app' } });
      expect(back.summary.taps.map((t) => t.action)).toEqual(['in', 'out', 'in']);
      expect((await events()).at(-1).source).toBe('app');
    });

    it('a parent account has no check-in', async () => {
      await api('get', '/api/staff-check-in/today', { who: PARENT, status: 403 });
    });
  });

  describe('with the school network saved', () => {
    it('only the office saves a network, from the device asking, never a private address', async () => {
      await own('post', '/setup/networks', { who: TEACHER, body: {}, status: 403 });
      await own('post', '/setup/networks', { who: OFFICE, body: {}, ip: '192.168.1.20', status: 400 });
      const setup = await saveSchoolNetwork();
      expect(setup.networks).toEqual([expect.objectContaining({ label: 'Main Wi-Fi', address: SCHOOL_IP, family: 'v4' })]);
      expect(setup.device).toEqual({ address: SCHOOL_IP, usable: true, savedAs: setup.networks[0].id });
      await own('post', '/setup/networks', { who: OFFICE, body: {}, status: 409 });

      const renamed = await own('patch', `/setup/networks/${setup.networks[0].id}`, { who: OFFICE, body: { label: 'Staff room' } });
      expect(renamed.networks[0].label).toBe('Staff room');
      const removed = await own('delete', `/setup/networks/${setup.networks[0].id}`, { who: OFFICE });
      expect(removed.networks).toEqual([]);
    });

    it('refuses a tap from elsewhere and keeps the try; takes one from the school', async () => {
      await saveSchoolNetwork();
      const away = await own('get', '/today', { ip: HOME_IP });
      expect(away).toMatchObject({ networkCheck: true, onSchoolNetwork: false, canTapHere: false });

      const res = await api('post', '/api/staff-check-in/tap', { body: { action: 'in' }, ip: HOME_IP, status: 403 });
      expect(res.body).toMatchObject({ code: 'OFF_NETWORK', data: { summary: { status: 'none', refusedCount: 1 } } });
      expect(await payRecord()).toEqual([]);
      expect((await events())[0]).toMatchObject({ outcome: 'refused', network: 'refused', network_key: HOME_IP });

      const day = await tap('in');
      expect(day.summary).toMatchObject({ status: 'in', refusedCount: 1 });
      expect((await events()).at(-1)).toMatchObject({ outcome: 'accepted', network: 'school', network_key: SCHOOL_IP });
      expect(await payRecord()).toEqual([{ status: 'PRESENT', day: today }]);
    });

    it('absent works from anywhere, and coming in after all makes the day present', async () => {
      await saveSchoolNetwork();
      const day = await own('post', '/absent', { body: { note: 'Dentist' }, ip: HOME_IP });
      expect(day.summary).toMatchObject({ status: 'absent', absentNote: 'Dentist' });
      expect(await payRecord()).toEqual([{ status: 'ABSENT', day: today }]);
      const notes = await pool.query(`SELECT notes FROM teacher_attendance WHERE teacher_id = $1`, [TEACHER.userId]);
      expect(notes.rows[0].notes).toBe('Dentist');

      await tap('in');
      expect(await payRecord()).toEqual([{ status: 'PRESENT', day: today }]);
      await own('post', '/absent', { body: {}, status: 409 });
    });

    it('on a day the Wi-Fi is not needed, a tap from anywhere is taken and marked', async () => {
      await saveSchoolNetwork();
      const setup = await own('post', '/setup/wifi-free-days', { who: OFFICE, body: { startDate: today, reason: 'Internet is down' }, status: 201 });
      expect(setup.wifiFreeDays).toEqual([{ id: expect.any(String), startDate: today, endDate: today, reason: 'Internet is down' }]);

      const before = await own('get', '/today', { ip: HOME_IP });
      expect(before).toMatchObject({ onSchoolNetwork: false, canTapHere: true, wifiFree: { reason: 'Internet is down' } });
      await tap('in', { ip: HOME_IP });
      expect((await events())[0]).toMatchObject({ outcome: 'accepted', network: 'waived' });

      const id = setup.wifiFreeDays[0].id;
      const edited = await own('patch', `/setup/wifi-free-days/${id}`, { who: OFFICE, body: { startDate: today, endDate: clock.addDays(today, 1), reason: 'ISP outage' } });
      expect(edited.wifiFreeDays[0]).toMatchObject({ endDate: clock.addDays(today, 1), reason: 'ISP outage' });
      await own('post', '/setup/wifi-free-days', { who: OFFICE, body: { startDate: clock.addDays(today, -3), endDate: clock.addDays(today, -2) }, status: 400 });
      const gone = await own('delete', `/setup/wifi-free-days/${id}`, { who: OFFICE });
      expect(gone.wifiFreeDays).toEqual([]);
      await tap('out', { ip: HOME_IP, status: 403 });
    });

    it('seen at school is history only, and says nothing back', async () => {
      await saveSchoolNetwork();
      await api('post', '/api/staff-check-in/seen', { ip: HOME_IP, status: 200 });
      expect((await pool.query(`SELECT * FROM staff_seen_days`)).rows).toEqual([]);
      // The next ping from the same person within a minute is ignored; another person's is not.
      await api('post', '/api/staff-check-in/seen', { who: OFFICE, status: 200 });
      const seen = (await pool.query(`SELECT user_id, to_char(work_date, 'YYYY-MM-DD') AS day FROM staff_seen_days`)).rows;
      expect(seen).toEqual([{ user_id: OFFICE.userId, day: today }]);
      expect(await events()).toEqual([]);
      const day = await own('get', '/today', { who: OFFICE });
      expect(day.seen.firstSeen).toEqual(expect.any(String));
      expect(day.summary.status).toBe('none');
    });

    it('the old app check-in goes through the network check, and staff can no longer edit their own days', async () => {
      await saveSchoolNetwork();
      const old = (ip, status, body = { status: 'PRESENT', date: today }) =>
        api('post', '/api/teacher-attendance/checkin', { body, ip, status });
      // Another day is the office's to change: never recorded as today.
      expect((await old(SCHOOL_IP, 403, { status: 'ABSENT', date: '2020-01-01' })).body.message).toMatch(/Ask the office/);
      expect(await events()).toEqual([]);
      expect((await old(HOME_IP, 403)).body.message).toMatch(/school Wi-Fi/);
      const res = await old(SCHOOL_IP, 200);
      expect(res.body.data).toMatchObject({ attendanceDate: today, status: 'PRESENT' });
      await old(SCHOOL_IP, 200); // "I'm in" twice is still a yes
      expect((await events()).filter((e) => e.outcome === 'accepted')).toHaveLength(1);
      expect((await events()).at(-1).source).toBe('app');

      await api('patch', `/api/teacher-attendance/me/${today}`, { body: { status: 'ABSENT' }, status: 403 });
      await api('delete', `/api/teacher-attendance/me/${today}`, { status: 403 });
    });
  });

  describe('the office', () => {
    it('sees everyone on the board; a teacher cannot', async () => {
      await tap('in');
      const board = await own('get', '/board', { who: OFFICE });
      const me = board.people.find((p) => p.userId === TEACHER.userId);
      expect(me.summary.status).toBe('in');
      expect(me.payStatus).toBe('PRESENT');
      await own('get', '/board', { status: 403 });
      await own('get', `/board?date=${clock.addDays(today, 1)}`, { who: OFFICE, status: 400 });
    });

    it('adds, changes and removes taps with a reason; nothing is ever overwritten', async () => {
      await own('get', '/today'); // creates the teacher's account
      const yesterday = clock.addDays(today, -1);
      const add = (body, status = 201) => own('post', '/taps', { who: OFFICE, body: { userId: TEACHER.userId, date: yesterday, ...body }, status });
      await add({ action: 'in', time: '08:05' }, 400); // no reason
      await add({ action: 'in', time: '08:05', reason: 'x', userId: PARENT.userId }, 404);
      const added = await add({ action: 'in', time: '08:05', reason: 'Forgot to tap' });
      const firstIn = added.person.summary.taps[0];
      expect(firstIn).toMatchObject({ action: 'in', state: 'counted', office: { reason: 'Forgot to tap' } });
      expect(await payRecord()).toEqual([{ status: 'PRESENT', day: yesterday }]);

      await add({ action: 'out', time: '15:30', reason: 'Left at the bell' });
      const changed = await own('patch', `/taps/${firstIn.id}`, { who: OFFICE, body: { time: '07:50', reason: '=Was on duty' } });
      expect(changed.person.summary.checkedInAt).toBe(clock.instantAt(yesterday, 7 * 60 + 50).toISOString());
      expect(changed.person.summary.taps.find((t) => t.id === firstIn.id).state).toBe('replaced');
      await own('patch', `/taps/${firstIn.id}`, { who: OFFICE, body: { time: '07:55', reason: 'Again' }, status: 409 });

      const out = changed.person.summary.taps.find((t) => t.action === 'out');
      const removed = await own('post', `/taps/${out.id}/remove`, { who: OFFICE, body: { reason: 'Wrong person' } });
      expect(removed.person.summary.status).toBe('in');
      expect(await events()).toHaveLength(4);

      await expect(pool.query(`UPDATE staff_check_in_events SET note = 'x'`)).rejects.toThrow(/append-only/);
      await expect(pool.query(`DELETE FROM staff_check_in_events`)).rejects.toThrow(/append-only/);

      // Erasing seeded test accounts says so for its own transaction, and only then.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL staff_check_in.erase_test_data = 'on'`);
        await client.query('DELETE FROM staff_check_in_events WHERE user_id = $1', [TEACHER.userId]);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      expect(await events()).toEqual([]);
      await expect(pool.query(`DELETE FROM staff_check_in_events`)).resolves.toBeTruthy(); // nothing left to block
    });

    it('exports Days and Every tap as Excel, or one as CSV, formulas neutralised', async () => {
      await tap('in');
      const yesterday = clock.addDays(today, -1);
      await own('post', '/taps', { who: OFFICE, body: { userId: TEACHER.userId, date: yesterday, action: 'in', time: '08:00', reason: '=HYPERLINK("x")' }, status: 201 });

      const res = await authenticatedRequest('get', `/api/staff-check-in/export?from=${yesterday}&to=${today}`, OFFICE)
        .buffer(true)
        .parse((r, cb) => { const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); });
      expect(res.status).toBe(200);
      expect(res.headers['content-disposition']).toContain(`staff-check-in-${yesterday}-to-${today}.xlsx`);
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(res.body);
      expect(book.worksheets.map((w) => w.name)).toEqual(['Days', 'Every tap']);
      const days = book.getWorksheet('Days');
      expect(days.getRow(1).values.slice(1, 4)).toEqual(['Date', 'Day', 'Staff member']);
      const taps = book.getWorksheet('Every tap');
      expect(taps.rowCount).toBe(3);

      const csv = await authenticatedRequest('get', `/api/staff-check-in/export?from=${yesterday}&to=${today}&format=csv&sheet=taps`, OFFICE);
      expect(csv.status).toBe(200);
      expect(csv.text).toContain(`"'=HYPERLINK(""x"")"`);
      await api('get', '/api/staff-check-in/export', { who: TEACHER, status: 403 });
      await api('get', `/api/staff-check-in/export?from=${today}&to=${yesterday}`, { who: OFFICE, status: 400 });
    });

    it('sets when staff are expected in, for the school and one person', async () => {
      await own('put', '/setup/settings', { who: OFFICE, body: { expectedRule: 'fixed', graceMinutes: 10, morningReminder: true }, status: 400 });
      const setup = await own('put', '/setup/settings', {
        who: OFFICE, body: { expectedRule: 'fixed', expectedTime: '08:15', graceMinutes: 5, morningReminder: true, leavingReminderTime: '16:00' },
      });
      expect(setup.settings).toEqual({ expectedRule: 'fixed', expectedTime: '08:15', graceMinutes: 5, morningReminder: true, leavingReminderTime: '16:00' });
      expect((await own('get', '/today')).expected).toMatchObject({ time: '08:15', rule: 'school_fixed' });

      const own1 = await own('put', `/setup/expected-times/${TEACHER.userId}`, { who: OFFICE, body: { rule: 'fixed', time: '09:30' } });
      expect(own1.people.find((p) => p.userId === TEACHER.userId).override).toEqual({ rule: 'fixed', time: '09:30' });
      expect((await own('get', '/today')).expected).toMatchObject({ time: '09:30', rule: 'person_fixed' });
      await own('delete', `/setup/expected-times/${TEACHER.userId}`, { who: OFFICE });
      expect((await own('get', '/today')).expected.rule).toBe('school_fixed');
    });
  });

  describe('reminders', () => {
    it('pushes the morning reminder once, only where the school checks the network', async () => {
      // The next Monday, 8:45 a.m.: expected at 8:30, 10 minutes' grace.
      let monday = clock.addDays(today, 1);
      while (clock.isoDayOf(monday) !== 1) monday = clock.addDays(monday, 1);
      const now = clock.instantAt(monday, 8 * 60 + 45);
      await pool.query(
        `INSERT INTO staff_pay_schedules (school, frequency, pay_day_of_month, default_hours_per_day, work_day_start)
         VALUES ($1, 'MONTHLY', 25, 7, '08:30')`, [SCHOOL],
      );
      await own('get', '/today'); // creates the teacher's account
      expect(await worker.remindSchool(SCHOOL, now)).toBe(0); // no network: no reminders
      const sent = async () => (await pool.query(`SELECT user_id, kind FROM staff_check_in_reminders`)).rows;
      expect(await sent()).toEqual([]);

      await saveSchoolNetwork();
      worker.stopWorker(); // forget the cached day
      await worker.remindSchool(SCHOOL, now);
      expect(await sent()).toEqual(expect.arrayContaining([{ user_id: TEACHER.userId, kind: 'morning' }]));
      const count = (await sent()).length;
      await worker.remindSchool(SCHOOL, new Date(now.getTime() + 60 * 1000));
      expect(await sent()).toHaveLength(count);
    });

    it('never reminds someone the office has already marked absent', async () => {
      let monday = clock.addDays(today, 1);
      while (clock.isoDayOf(monday) !== 1) monday = clock.addDays(monday, 1);
      const now = clock.instantAt(monday, 8 * 60 + 45);
      await pool.query(
        `INSERT INTO staff_pay_schedules (school, frequency, pay_day_of_month, default_hours_per_day, work_day_start)
         VALUES ($1, 'MONTHLY', 25, 7, '08:30')`, [SCHOOL],
      );
      await own('get', '/today');
      await saveSchoolNetwork();
      await pool.query(
        `INSERT INTO teacher_attendance (teacher_id, attendance_date, status, school) VALUES ($1, $2, 'ABSENT', $3)`,
        [TEACHER.userId, monday, SCHOOL],
      );
      worker.stopWorker();
      await worker.remindSchool(SCHOOL, now);
      const { rows } = await pool.query(`SELECT user_id FROM staff_check_in_reminders WHERE user_id = $1`, [TEACHER.userId]);
      expect(rows).toEqual([]);
    });
  });
});
