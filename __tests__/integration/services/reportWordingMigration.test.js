// database/migrations/report_wording_migration.sql: the schools that were here
// keep what they print, new ones are neutral, and running it twice never
// takes back a school's own choice.
const fs = require('fs');
const path = require('path');
const { getTestPool } = require('../setup/setupTestDB');

const SQL = fs.readFileSync(path.join(__dirname, '../../../database/migrations/report_wording_migration.sql'), 'utf8');

describe('report_wording_migration.sql', () => {
  let pool;
  const wordings = async () => Object.fromEntries((await pool.query('SELECT school_code::text AS code, report_wording FROM schools')).rows.map((r) => [r.code, r.report_wording]));
  const settings = async () => Object.fromEntries((await pool.query('SELECT school::text AS code, settings FROM finance_qbo_connections')).rows.map((r) => [r.code, r.settings]));

  beforeEach(async () => {
    pool = getTestPool();
    await pool.query('DELETE FROM schools');
    await pool.query('ALTER TABLE schools DROP COLUMN report_wording'); // as it is before the migration
    await pool.query(`INSERT INTO schools (school_code, name, origin) VALUES
      ('ALHAADIACADEMY', 'Sample One', 'founder'), ('PLAYGROUND', 'Sample Two', 'self_serve')`);
    await pool.query(`INSERT INTO finance_qbo_connections (school, realm_id, settings) VALUES
      ('ALHAADIACADEMY', '1', '{"backfillStart":"2025-09-01"}'), ('PLAYGROUND', '2', '{"grantLabel":"Sample Fund"}')`);
    await pool.query(SQL);
  });

  it('keeps the wording of the schools SchoolMule set up, and the funder name they already showed', async () => {
    expect(await wordings()).toEqual({ ALHAADIACADEMY: 'islamic', PLAYGROUND: 'neutral' });
    expect(await settings()).toEqual({
      ALHAADIACADEMY: { backfillStart: '2025-09-01', grantLabel: "Al-Ma'arif" },
      PLAYGROUND: { grantLabel: 'Sample Fund' },
    });
  });

  it('makes every later school neutral, and takes no other word', async () => {
    await pool.query("DELETE FROM schools WHERE school_code = 'PLAYGROUND'");
    await pool.query("INSERT INTO schools (school_code, name, origin) VALUES ('PLAYGROUND', 'Sample Three', 'founder')");
    expect((await wordings()).PLAYGROUND).toBe('neutral');
    await expect(pool.query("UPDATE schools SET report_wording = 'other'")).rejects.toThrow(/schools_report_wording_check/);
  });

  it("run again, it leaves a school's own choice alone", async () => {
    await pool.query("UPDATE schools SET report_wording = 'neutral' WHERE school_code = 'ALHAADIACADEMY'");
    await pool.query("UPDATE finance_qbo_connections SET settings = '{}' WHERE school = 'ALHAADIACADEMY'");
    await pool.query(SQL);
    expect((await wordings()).ALHAADIACADEMY).toBe('neutral');
    expect((await settings()).ALHAADIACADEMY).toEqual({});
  });
});
