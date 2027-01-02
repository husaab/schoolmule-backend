// services/schools/schools.js as the self-serve sign-up uses it: a chosen link
// name, a trial, and the caller's own work inside the school's transaction.
// `now` stays outside 2025-2026: the test database's trigger gives every new
// school that year already.
const { getTestPool } = require('../setup/setupTestDB');
const db = require('../../../config/database');
const {
  SchoolError, createSchool, getSchool, deleteSchool, checkLinkName, setSchoolStatus,
} = require('../../../services/schools/schools');
const nameCache = require('../../../services/schools/nameCache');
const { getSchoolName } = require('../../../utils/schoolUtils');
const { LINK_NAME_RE } = require('../../../services/schools/schoolCode');

const NOW = new Date('2026-12-29T15:00:00Z');
const TRIAL_ENDS = new Date('2027-01-28T15:00:00Z');
const FOUNDER_ID = '550e8400-e29b-41d4-a716-446655440200';

const selfServe = (over = {}) => createSchool({
  name: 'Maple Grove Academy',
  code: 'MAPLEGROVE',
  showOnSignup: false,
  now: NOW,
  origin: 'self_serve',
  extras: { trialEndsAt: TRIAL_ENDS, sizeBand: '50_150', gradesOffered: ['JK', '1', '2'] },
  ...over,
});

const failure = async (promise) => {
  const err = await promise.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(SchoolError);
  return { status: err.status, code: err.code };
};

describe('createSchool for a self-serve school', () => {
  let pool;
  beforeAll(() => { pool = getTestPool(); });
  afterEach(() => nameCache.clear());

  const rowsFor = async (code) => {
    const count = async (sql) => (await pool.query(sql, [code])).rows[0].n;
    return {
      schools: await count('SELECT count(*)::int AS n FROM schools WHERE school_code::text = $1'),
      years: await count('SELECT count(*)::int AS n FROM school_years WHERE school::text = $1'),
      terms: await count('SELECT count(*)::int AS n FROM terms WHERE school::text = $1'),
      statuses: await count('SELECT count(*)::int AS n FROM registration_statuses WHERE school::text = $1'),
    };
  };
  const addFounder = (client, email = 'founder@example.test') => client.query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, $2, 'Test Founder', '!', 'Test', 'Founder', 'MAPLEGROVE', 'ADMIN', true, true)`, [FOUNDER_ID, email]);

  it('uses the chosen code and stores where it came from', async () => {
    const school = await selfServe();
    expect(school).toMatchObject({
      code: 'MAPLEGROVE', slug: 'maplegrove', name: 'Maple Grove Academy', showOnSignup: false, position: null, activeYear: '2026-2027',
      origin: 'self_serve', status: 'active', suspendedAt: null, suspendedReason: null,
      trialEndsAt: TRIAL_ENDS, sizeBand: '50_150', gradesOffered: ['JK', '1', '2'], founderEmail: null,
    });
    const { rows: [row] } = await pool.query("SELECT * FROM schools WHERE school_code::text = 'MAPLEGROVE'");
    expect(row).toMatchObject({
      slug: 'maple-grove-academy', signup_listed: false, signup_position: null,
      origin: 'self_serve', status: 'active', trial_ends_at: TRIAL_ENDS, size_band: '50_150', grades_offered: ['JK', '1', '2'],
    });
    const { rows: statuses } = await pool.query("SELECT key, is_default FROM registration_statuses WHERE school::text = 'MAPLEGROVE' ORDER BY sort_order");
    expect(statuses.map((s) => s.key)).toEqual(['new', 'reviewed', 'waitlist', 'archived']);
    expect(statuses.filter((s) => s.is_default)).toHaveLength(1);
  });

  it('answers with its real name in email from the moment it exists, and not before', async () => {
    await selfServe({ inTransaction: async () => { throw new Error('stop'); } }).catch(() => {});
    expect(nameCache.lookup('MAPLEGROVE')).toBeUndefined();
    await selfServe();
    expect(getSchoolName('MAPLEGROVE')).toBe('Maple Grove Academy');
    nameCache.clear();
    await nameCache.warm();
    expect(getSchoolName('MAPLEGROVE')).toBe('Maple Grove Academy');
  });

  it('answers with the school even when the database goes away right after it is made', async () => {
    let away;
    const school = await selfServe({
      inTransaction: async () => { away = jest.spyOn(db, 'query').mockRejectedValue(new Error('connection refused')); },
    }).finally(() => away.mockRestore());
    expect(school).toMatchObject({ code: 'MAPLEGROVE', name: 'Maple Grove Academy' });
    expect((await rowsFor('MAPLEGROVE')).schools).toBe(1);
  });

  it('as Observe calls it: code from the name, listed, founder, no trial, statuses seeded', async () => {
    const school = await createSchool({ name: 'Birch Hill School', now: NOW });
    expect(school).toMatchObject({
      code: 'BIRCHHILLSCHOOL', showOnSignup: true, position: 1,
      origin: 'founder', status: 'active', trialEndsAt: null, sizeBand: null, gradesOffered: null, founderEmail: null,
    });
    expect((await rowsFor('BIRCHHILLSCHOOL')).statuses).toBe(4);
  });

  describe('inTransaction', () => {
    it("runs with the school, year and terms already there, and its work is part of the school's", async () => {
      const seen = {};
      const school = await selfServe({
        inTransaction: async (client, { schoolId, code }) => {
          Object.assign(seen, { schoolId, code });
          const { rows } = await client.query(
            'SELECT count(*)::int AS n FROM terms t JOIN school_years y USING (school_year_id) WHERE t.school_id = $1 AND y.is_active', [schoolId]);
          seen.terms = rows[0].n;
          seen.outside = (await rowsFor(code)).schools;
          await addFounder(client);
          await client.query('UPDATE schools SET created_by_user_id = $2 WHERE school_id = $1', [schoolId, FOUNDER_ID]);
        },
      });
      const { rows: [row] } = await pool.query("SELECT school_id FROM schools WHERE school_code::text = 'MAPLEGROVE'");
      expect(seen).toEqual({ schoolId: row.school_id, code: 'MAPLEGROVE', terms: 2, outside: 0 });
      expect(school).toMatchObject({ users: 1, founderEmail: 'founder@example.test' });
    });

    it('a throw leaves nothing behind, and the same code works on the next try', async () => {
      const boom = new Error('no founder');
      await expect(selfServe({ inTransaction: async (client) => { await addFounder(client); throw boom; } })).rejects.toBe(boom);
      expect(await rowsFor('MAPLEGROVE')).toEqual({ schools: 0, years: 0, terms: 0, statuses: 0 });
      expect((await pool.query('SELECT 1 FROM users WHERE user_id = $1', [FOUNDER_ID])).rows).toHaveLength(0);

      expect((await selfServe()).code).toBe('MAPLEGROVE');
      expect(await rowsFor('MAPLEGROVE')).toMatchObject({ schools: 1, terms: 2, statuses: 4 });
    });

    it("a duplicate in the caller's own insert reaches the caller as it is, not as a taken code", async () => {
      await pool.query(
        `INSERT INTO users (email, username, password, first_name, last_name, school, role)
         VALUES ('founder@example.test', 'Test Person', '!', 'Test', 'Person', 'ALHAADIACADEMY', 'TEACHER')`);
      await expect(selfServe({ inTransaction: (client) => addFounder(client) }))
        .rejects.toMatchObject({ code: '23505', constraint: 'users_duplicate_email_key' });
      expect((await rowsFor('MAPLEGROVE')).schools).toBe(0);
    });
  });

  describe('refusals', () => {
    it('a reserved or malformed code', async () => {
      for (const code of ['ADMIN', 'FINANCE', 'MEDIALIBRARY', 'SCHOOLMULETWO', 'maplegrove', 'AB', '1STAVENUE', "X'; DROP TABLE users; --", '']) {
        expect(await failure(selfServe({ code }))).toEqual({ status: 400, code: 'BAD_CODE' });
      }
      const { rows } = await pool.query("SELECT unnest(enum_range(NULL::school))::text AS label");
      expect(rows.map((r) => r.label)).not.toContain('ADMIN');
    });

    // The owner types a name in Observe, and the link name comes from it.
    it("a name whose link would be one of the website's own pages, whoever makes the school", async () => {
      for (const name of ['Finance', 'Media Library', 'Pay']) expect([name, await failure(createSchool({ name }))]).toEqual([name, { status: 400, code: 'BAD_NAME' }]);
      expect((await createSchool({ name: 'Finance Academy' })).code).toBe('FINANCEACADEMY');
    });

    it('a taken code', async () => {
      await selfServe();
      expect(await failure(selfServe({ name: 'Maple Grove School' }))).toEqual({ status: 409, code: 'CODE_TAKEN' });
    });

    it('two at once with one code: one school', async () => {
      const results = await Promise.allSettled([selfServe(), selfServe()]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((r) => r.status === 'rejected').reason).toMatchObject({ status: 409, code: 'CODE_TAKEN' });
      expect((await rowsFor('MAPLEGROVE')).schools).toBe(1);
    });

    it("SchoolMule's own name", async () => {
      expect(await failure(selfServe({ name: 'School Mule Academy' }))).toEqual({ status: 400, code: 'BAD_NAME' });
    });
  });

  describe('forms slug', () => {
    const slugOf = async (code) => (await pool.query('SELECT slug FROM schools WHERE school_code::text = $1', [code])).rows[0].slug;

    it('is the link name when the school name has no Latin letters or is a word the website uses', async () => {
      await selfServe({ name: 'مدرسة النور', code: 'ALNOORTEST' });
      expect(await slugOf('ALNOORTEST')).toBe('alnoortest');
      await selfServe({ name: 'Get Started', code: 'BIRCHTEST' });
      expect(await slugOf('BIRCHTEST')).toBe('birchtest');
    });

    it('stays unique for schools that share a name, however long', async () => {
      await selfServe();
      await selfServe({ code: 'MAPLEGROVE2' });
      expect(await slugOf('MAPLEGROVE2')).toBe('maple-grove-academy-maplegrove2');

      const long = 'Maple '.repeat(19).trim();
      for (const code of ['LONGMAPLETESTONE', 'LONGMAPLETESTTWO', 'LONGMAPLETESTTHREE']) await selfServe({ name: long, code });
      expect(await slugOf('LONGMAPLETESTTHREE')).toMatch(/^maple-.*-longmapletestthree$/);
      // Cut right after a hyphen: still one hyphen, not two.
      await selfServe({ name: long, code: 'LONGMAPLETESTAB' });
      expect(await slugOf('LONGMAPLETESTAB')).toMatch(/maple-longmapletestab$/);
    });
  });

  it('deleting an empty school takes its statuses with it', async () => {
    await selfServe();
    await deleteSchool('MAPLEGROVE');
    expect(nameCache.lookup('MAPLEGROVE')).toBeUndefined();
    expect(await rowsFor('MAPLEGROVE')).toEqual({ schools: 0, years: 0, terms: 0, statuses: 0 });
  });

  describe('checkLinkName', () => {
    it('says a free name is free, and why another is not', async () => {
      expect(await checkLinkName(db, 'maplegrove')).toEqual({ available: true, reason: null, suggestion: null });
      expect(await checkLinkName(db, 'admin')).toEqual({ available: false, reason: 'reserved', suggestion: 'admin2' });
      expect(await checkLinkName(db, 'schoolmuleacademy')).toEqual({ available: false, reason: 'reserved', suggestion: null });
      for (const bad of ['', 'ab', '1stavenue', 'maple-grove', 'MapleGrove', undefined, 42]) {
        expect(await checkLinkName(db, bad)).toEqual({ available: false, reason: 'invalid', suggestion: null });
      }
    });

    it('suggests a name that is itself free', async () => {
      await selfServe();
      await selfServe({ code: 'MAPLEGROVE2' });
      expect(await checkLinkName(db, 'maplegrove')).toEqual({ available: false, reason: 'taken', suggestion: 'maplegrove3' });
    });

    it('fits the suggestion to a name of 40 characters', async () => {
      const longest = 'm'.repeat(40);
      await selfServe({ code: longest.toUpperCase() });
      const { suggestion } = await checkLinkName(db, longest);
      expect(suggestion).toMatch(LINK_NAME_RE);
      expect(suggestion).toBe(`${'m'.repeat(39)}2`);
    });

    it('a label left in the enum by a failed try is not a taken name', async () => {
      await selfServe({ code: 'FAILEDTRY', inTransaction: async () => { throw new Error('stop'); } }).catch(() => {});
      expect((await checkLinkName(db, 'failedtry')).available).toBe(true);
    });
  });

  describe('setSchoolStatus', () => {
    it('suspends with a reason and a time, and resuming clears both', async () => {
      await selfServe();
      const suspended = await setSchoolStatus('MAPLEGROVE', { status: 'suspended', reason: '  Spam  ' });
      expect(suspended).toMatchObject({ code: 'MAPLEGROVE', status: 'suspended', suspendedReason: 'Spam' });
      expect(Math.abs(Date.now() - suspended.suspendedAt.getTime())).toBeLessThan(60_000);

      const again = await setSchoolStatus('MAPLEGROVE', { status: 'suspended', reason: 'More spam' });
      expect(again.suspendedAt).toEqual(suspended.suspendedAt);
      expect(again.suspendedReason).toBe('More spam');

      expect(await setSchoolStatus('MAPLEGROVE', { status: 'active' })).toMatchObject({ status: 'active', suspendedAt: null, suspendedReason: null });
      expect((await getSchool('ALHAADIACADEMY')).status).toBe('active');
    });

    it('refuses an unknown school or status', async () => {
      expect(await failure(setSchoolStatus('NOSUCHSCHOOL', { status: 'suspended' }))).toEqual({ status: 404, code: 'SCHOOL_NOT_FOUND' });
      expect(await failure(setSchoolStatus('ALHAADIACADEMY', { status: 'closed' }))).toEqual({ status: 400, code: 'BAD_INPUT' });
    });
  });
});
