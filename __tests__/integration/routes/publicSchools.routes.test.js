// Finding a school that isn't in the /signup list: by its own link and by a
// search. Only the four facts a sign-up page shows, and never a school the
// owner hides or has suspended. Made-up schools only.
const request = require('supertest');
const { getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const nameCache = require('../../../services/schools/nameCache');
const { createSchool, setSchoolStatus } = require('../../../services/schools/schools');

const HIDDEN = 'ALHAADIACADEMY'; // the test database's founder school, not on /signup unless a test lists it
const MAPLE = { code: 'MAPLEGROVE', slug: 'maplegrove', name: 'Maple Grove Academy', logoUrl: null };

describe('Integration: finding one school without signing in', () => {
  let app, pool;
  let network = 0;

  beforeAll(() => {
    app = getApp();
    pool = getTestPool();
  });
  beforeEach(async () => {
    network += 1; // the limiter's counters live for the whole file
    await createSchool({ name: MAPLE.name, code: MAPLE.code, origin: 'self_serve', showOnSignup: false });
  });
  afterEach(() => nameCache.clear());

  // A browser may still carry an old session: these routes must not look at it.
  const get = (path) => request(app).get(`/api/public/schools${path}`)
    .set('X-Forwarded-For', `198.51.100.${network}`).set('Authorization', 'Bearer an-old-session');
  const bySlug = (slug) => get(`/by-slug/${slug}`);
  const find = (q) => get(`/find?q=${encodeURIComponent(q)}`);
  const refusal = (res) => ({ status: res.status, body: res.body });
  const failed = (status, code) => ({ status, body: { status: 'failed', code, message: expect.any(String) } });
  const found = async (q) => {
    const res = await find(q);
    expect(res.status).toBe(200);
    return res.body.data.map((s) => s.name);
  };
  const list = (code, listed = true) => pool.query('UPDATE schools SET signup_listed = $2 WHERE school_code::text = $1', [code, listed]);

  describe('by its link', () => {
    it('a school that made itself, listed or not, in any capitals: four facts and no more', async () => {
      for (const slug of ['maplegrove', 'MAPLEGROVE', 'MapleGrove']) {
        const res = await bySlug(slug);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'success', data: MAPLE });
      }
      await list('MAPLEGROVE');
      expect((await bySlug('maplegrove')).body.data).toEqual(MAPLE);
    });

    it('says how far its grades go only while high school is on', async () => {
      await pool.query("INSERT INTO school_secondary_settings (school, enabled, top_grade) VALUES ('MAPLEGROVE', true, '10')");
      expect((await bySlug('maplegrove')).body.data).toEqual({ ...MAPLE, topGrade: '10' });
      await pool.query("UPDATE school_secondary_settings SET enabled = false WHERE school::text = 'MAPLEGROVE'");
      expect((await bySlug('maplegrove')).body.data).toEqual(MAPLE);
    });

    it('carries an uploaded logo', async () => {
      await pool.query("UPDATE schools SET logo_path = 'MAPLEGROVE/brand/logo.webp' WHERE school_code::text = 'MAPLEGROVE'");
      expect((await bySlug('maplegrove')).body.data.logoUrl).toMatch(/\/school-assets\/MAPLEGROVE\/brand\/logo\.webp\?v=\d+$/);
    });

    it("a school the owner made is there only while it is on /signup", async () => {
      expect(refusal(await bySlug('alhaadiacademy'))).toEqual(failed(404, 'SCHOOL_NOT_FOUND'));
      await list(HIDDEN);
      expect((await bySlug('alhaadiacademy')).body.data).toMatchObject({ code: HIDDEN, slug: 'alhaadiacademy' });
    });

    it('a suspended school is not there, listed or not, until it is resumed', async () => {
      await list(HIDDEN);
      for (const code of ['MAPLEGROVE', HIDDEN]) {
        await setSchoolStatus(code, { status: 'suspended' });
        expect(refusal(await bySlug(code.toLowerCase()))).toEqual(failed(404, 'SCHOOL_NOT_FOUND'));
        await setSchoolStatus(code, { status: 'active' });
        expect((await bySlug(code.toLowerCase())).status).toBe(200);
      }
    });

    it('unknown, malformed and missing: 404, never a 401', async () => {
      for (const slug of ['nosuchschool', 'maple-grove', 'maplegrov%25', '%00', '']) {
        expect(refusal(await bySlug(slug))).toEqual(failed(404, expect.any(String)));
      }
    });
  });

  describe('by a search', () => {
    it('finds part of a name in any capitals, listed or not: the same four facts', async () => {
      const res = await find('  mAp ');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'success', data: [MAPLE] });
      expect(await found('grove  acad')).toEqual([MAPLE.name]);
      await list('MAPLEGROVE');
      expect(await found('map')).toEqual([MAPLE.name]);
    });

    it("leaves out a school the owner hides, and a suspended one", async () => {
      await pool.query("UPDATE schools SET name = 'Maple Hill School' WHERE school_code::text = $1", [HIDDEN]);
      expect(await found('maple')).toEqual([MAPLE.name]);
      await list(HIDDEN);
      expect(await found('maple')).toEqual([MAPLE.name, 'Maple Hill School']);
      await setSchoolStatus('MAPLEGROVE', { status: 'suspended' });
      await setSchoolStatus(HIDDEN, { status: 'suspended' });
      expect(await found('maple')).toEqual([]);
    });

    it('takes 3 to 60 characters, counted after trimming', async () => {
      for (const q of ['ma', ' ma ', '', '   ', 'm'.repeat(61), 'map\u0000']) {
        expect(refusal(await find(q))).toEqual(failed(400, 'BAD_INPUT'));
      }
      for (const path of ['/find', '/find?q=map&q=grove', '/find?q[a]=map']) {
        expect(refusal(await get(path))).toEqual(failed(400, 'BAD_INPUT'));
      }
      expect(await found('m'.repeat(60))).toEqual([]);
    });

    it('reads % _ and \\ as themselves', async () => {
      for (const q of ['%%%', '___', 'map%', 'm_ple', 'map\\', '\\\\\\']) expect(await found(q)).toEqual([]);
      await pool.query("UPDATE schools SET name = '100% Maple_Grove' WHERE school_code::text = 'MAPLEGROVE'");
      expect(await found('00% map')).toEqual(['100% Maple_Grove']);
      expect(await found('le_g')).toEqual(['100% Maple_Grove']);
    });

    it('answers with eight at most, the names that begin with it first', async () => {
      for (let n = 1; n <= 8; n += 1) await createSchool({ name: `North Maple School ${n}`, code: `NORTHMAPLE${n}`, origin: 'self_serve', showOnSignup: false });
      const names = await found('maple');
      expect(names).toHaveLength(8);
      expect(names[0]).toBe(MAPLE.name);
    });

    it('60 searches in 15 minutes from one network, and the link lookup is not part of it', async () => {
      const statuses = new Set();
      for (let n = 0; n < 60; n += 1) statuses.add((await find('map')).status);
      expect([...statuses]).toEqual([200]);
      expect(refusal(await find('map'))).toEqual(failed(429, 'TOO_MANY'));
      expect((await bySlug('maplegrove')).status).toBe(200);
      network += 100;
      expect((await find('map')).status).toBe(200);
      network -= 100;
    });
  });

  it('the /signup list itself is as it was: listed schools only', async () => {
    await list(HIDDEN);
    const res = await get('');
    expect(res.status).toBe(200);
    expect(res.body.data.map((s) => s.code)).toEqual([HIDDEN]);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(['code', 'logoUrl', 'name', 'position', 'slug']);
  });
});
