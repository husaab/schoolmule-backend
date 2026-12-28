const fs = require('fs');
const path = require('path');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { record } = require('../../../services/observe/appUsage');

// Synthetic identities only.
const OWNER = '550e8400-e29b-41d4-a716-446655440000';
const TEACHER = '550e8400-e29b-41d4-a716-446655440001';
const PARENT = '550e8400-e29b-41d4-a716-446655440002';
const WEB_PARENT = '550e8400-e29b-41d4-a716-446655440003';
const LEFT = '550e8400-e29b-41d4-a716-446655440004';

const migration = fs.readFileSync(path.resolve(__dirname, '../../../database/migrations/app_usage_migration.sql'), 'utf8');
const ago = (minutes) => new Date(Date.now() - minutes * 60000);
const DAY = 24 * 60;
const get = (email = 'owner@test.com', userId = OWNER) => authenticatedRequest('get', '/api/observe/app-users?window=7d', { userId, email, role: 'ADMIN' });

describe('Integration: /api/observe/app-users', () => {
  let pool;
  const user = (id, email, first, role, lastSeen, archived = false) =>
    pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school, last_seen_at, is_archived)
       VALUES ($1,$2,$3,'hashed',$3,'Test','ALHAADIACADEMY',$4,true,true,$5,$6)`,
      [id, email, first, role, lastSeen, archived]
    );
  const usage = (id, platform, { version = null, build = null, first = ago(DAY), last = ago(5) } = {}) =>
    pool.query('INSERT INTO app_usage (user_id, platform, app_version, build, first_seen_at, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6)', [id, platform, version, build, first, last]);
  const request = (id, ua, ts, impersonator = null) =>
    pool.query(
      `INSERT INTO request_events (ts, user_id, impersonator_id, school, role, method, route, path, status, duration_ms, user_agent)
       VALUES ($1,$2,$3,'ALHAADIACADEMY','TEACHER','GET','/api/classes','/api/classes',200,5,$4)`,
      [ts, id, impersonator, ua]
    );
  const rows = async () => (await pool.query('SELECT * FROM app_usage ORDER BY user_id, platform')).rows;

  beforeAll(() => { getApp(); pool = getTestPool(); process.env.PLATFORM_OWNER_EMAILS = 'owner@test.com'; process.env.OBSERVE_DISABLED = 'true'; });
  afterAll(() => { delete process.env.PLATFORM_OWNER_EMAILS; });
  beforeEach(async () => {
    await user(OWNER, 'owner@test.com', 'Olive', 'ADMIN', ago(1));
    await user(TEACHER, 'teacher@test.com', 'Tariq', 'TEACHER', ago(5));
    await user(PARENT, 'parent@test.com', 'Petra', 'PARENT', ago(DAY));
    await user(WEB_PARENT, 'web@test.com', 'Wanda', 'PARENT', ago(DAY * 2));
    await user(LEFT, 'left@test.com', 'Lena', 'TEACHER', ago(DAY), true);
  });

  it('is for the platform owner only', async () => {
    expect((await get('teacher@test.com', TEACHER)).status).toBe(403);
  });

  it('is empty, not broken, before anyone has used the app', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.data.people).toEqual([]);
    expect(res.body.data.reach.every((r) => r.onApp === 0)).toBe(true);
  });

  it('lists each person once with their phones, latest first, and leaves archived accounts out', async () => {
    await usage(TEACHER, 'ios', { build: '22', first: ago(DAY * 9), last: ago(DAY) });
    await usage(TEACHER, 'android', { first: ago(DAY * 3), last: ago(5) });
    await usage(PARENT, 'ios', { version: '1.0.5', build: '24', last: ago(DAY * 40) });
    await usage(LEFT, 'ios');
    await pool.query("INSERT INTO push_devices (token, user_id, platform, app_version) VALUES ('t1', $1, 'android', '1.0.3'), ('t2', $1, 'android', '1.0.3')", [TEACHER]);

    const { people, reach, reachDays } = (await get()).body.data;
    expect(people.map((p) => p.name)).toEqual(['Tariq Test', 'Petra Test']);
    expect(people[0].devices).toEqual([
      expect.objectContaining({ platform: 'android', version: '1.0.3', notifications: true }),
      expect.objectContaining({ platform: 'ios', version: '1.0.4', build: '22', notifications: false }),
    ]);
    expect(people[0].lastUsedAt).toBe(people[0].devices[0].lastUsedAt);
    expect(Date.now() - new Date(people[0].firstUsedAt)).toBeGreaterThan(8 * DAY * 60000);

    // Two parents used SchoolMule in the last 30 days, neither on the app since.
    expect(reachDays).toBe(30);
    const of = (role) => reach.find((r) => r.role === role);
    expect(of('TEACHER')).toEqual(expect.objectContaining({ school: 'ALHAADIACADEMY', active: 1, onApp: 1 }));
    expect(of('PARENT')).toEqual(expect.objectContaining({ active: 2, onApp: 0 }));
  });

  it('keeps the version when a request leaves it out, and drops it when the build moves on', async () => {
    await record(TEACHER, { platform: 'ios', version: '1.0.5', build: '24' });
    await record(TEACHER, { platform: 'ios', version: null, build: '24' });
    expect(await rows()).toEqual([expect.objectContaining({ app_version: '1.0.5', build: '24' })]);
    await record(TEACHER, { platform: 'ios', version: null, build: '30' });
    expect(await rows()).toEqual([expect.objectContaining({ app_version: null, build: '30' })]);
  });

  it('the migration fills in who is already on the app, and can run twice', async () => {
    await request(TEACHER, 'SchoolMule/22 CFNetwork/3896.200.61 Darwin/27.2.0', ago(DAY * 5));
    await request(TEACHER, 'SchoolMule/24 CFNetwork/3896.200.61 Darwin/27.2.0', ago(DAY));
    await request(PARENT, 'okhttp/4.12.0', ago(DAY * 2));
    await request(WEB_PARENT, 'Mozilla/5.0 (iPhone)', ago(DAY));
    await request(WEB_PARENT, 'SchoolMule/24 CFNetwork/1 Darwin/1', ago(DAY), OWNER); // an admin's preview
    await request('550e8400-e29b-41d4-a716-446655449999', 'okhttp/4.12.0', ago(DAY)); // an account that is gone
    await pool.query("INSERT INTO push_devices (token, user_id, platform, app_version, created_at) VALUES ('t3', $1, 'android', '1.0.3', $2)", [PARENT, ago(DAY * 12)]);

    await pool.query(migration);
    const first = await rows();
    expect(first.map((r) => [r.user_id, r.platform, r.app_version, r.build])).toEqual([[TEACHER, 'ios', null, '24'], [PARENT, 'android', '1.0.3', null]]);
    expect(Date.now() - first[1].first_seen_at).toBeGreaterThan(11 * DAY * 60000);

    await pool.query('DELETE FROM request_events');
    await pool.query(migration);
    expect(await rows()).toEqual(first);
  });
});
