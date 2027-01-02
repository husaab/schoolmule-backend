// Unit: what "Delete my workspace" keeps, and what a new workspace starts
// from, with the database mocked. The same is covered against real Postgres
// in integration/timetable/workspaces.int.test.js.

const db = require('../../../../config/database');
const workspaces = require('../../../../services/timetable/workspaces');
const { emailKey } = require('../../../../services/timetable/emailCode');

const EMAIL = 'test.teacher@example.test';
const WS_ID = '00000000-0000-4000-8000-0000000000aa';
const PEPPER = 'unit-test-pepper-not-a-real-secret';

let savedPepper;
beforeAll(() => {
  savedPepper = process.env.TIMETABLE_CODE_PEPPER;
  process.env.TIMETABLE_CODE_PEPPER = PEPPER;
});
afterAll(() => {
  if (savedPepper === undefined) delete process.env.TIMETABLE_CODE_PEPPER;
  else process.env.TIMETABLE_CODE_PEPPER = savedPepper;
});

// Every statement the transaction runs: [sql, params].
let calls;
const answer = (rowsFor) => {
  calls = [];
  db._mockClient.query.mockReset();
  db._mockClient.query.mockImplementation(async (sql, params) => {
    calls.push([sql, params]);
    const rows = rowsFor(sql) || [];
    return { rows, rowCount: rows.length };
  });
};
const statements = () => calls.map(([sql]) => sql.replace(/\s+/g, ' ').trim());
const tombstoneCall = () => calls.find(([sql]) => /timetable_email_runs/.test(sql) && /INSERT/i.test(sql));

describe('removeWorkspace', () => {
  it('keeps the free timetables used under a keyed hash of the email, in the same transaction', async () => {
    answer((sql) => (/DELETE FROM timetable_workspaces/.test(sql) ? [{ runs_used: 3 }] : []));
    await workspaces.removeWorkspace({ id: WS_ID, email: EMAIL });

    const said = statements();
    expect(said[0]).toBe('BEGIN');
    expect(said.at(-1)).toBe('COMMIT');
    const [sql, params] = tombstoneCall();
    expect(said.indexOf(sql.replace(/\s+/g, ' ').trim())).toBeGreaterThan(said.findIndex((s) => /DELETE FROM timetable_workspaces/.test(s)));
    expect(params).toEqual([emailKey(EMAIL), 3]);
    // The higher count wins when the email deleted a workspace before.
    expect(sql).toMatch(/ON CONFLICT \(email_key\) DO UPDATE/);
    expect(sql).toMatch(/GREATEST\(timetable_email_runs\.runs_used, EXCLUDED\.runs_used\)/);
  });

  it('never gives the tombstone the plain email, in its values or its SQL', async () => {
    answer((sql) => (/DELETE FROM timetable_workspaces/.test(sql) ? [{ runs_used: 1 }] : []));
    await workspaces.removeWorkspace({ id: WS_ID, email: EMAIL });
    const [sql, params] = tombstoneCall();
    const sent = JSON.stringify([sql, params]);
    expect(sent).not.toContain(EMAIL);
    expect(sent).not.toContain('test.teacher');
    expect(params[0]).toMatch(/^[0-9a-f]{32}$/);
  });

  it('keeps nothing when the workspace never used a free timetable, or was already gone', async () => {
    for (const rows of [[{ runs_used: 0 }], []]) {
      answer((sql) => (/DELETE FROM timetable_workspaces/.test(sql) ? rows : []));
      await workspaces.removeWorkspace({ id: WS_ID, email: EMAIL });
      expect(tombstoneCall()).toBeUndefined();
      expect(statements().at(-1)).toBe('COMMIT');
    }
  });

  it('rolls back, keeping the workspace, when the tombstone cannot be written', async () => {
    db._mockClient.query.mockReset();
    calls = [];
    db._mockClient.query.mockImplementation(async (sql, params) => {
      calls.push([sql, params]);
      if (/DELETE FROM timetable_workspaces/.test(sql)) return { rows: [{ runs_used: 2 }] };
      if (/timetable_email_runs/.test(sql)) throw new Error('relation "timetable_email_runs" does not exist');
      return { rows: [] };
    });
    await expect(workspaces.removeWorkspace({ id: WS_ID, email: EMAIL })).rejects.toThrow(/timetable_email_runs/);
    expect(statements()).toContain('ROLLBACK');
    expect(statements()).not.toContain('COMMIT');
  });
});

describe('openWorkspace: a new workspace for an email that deleted one', () => {
  it('starts from the count kept under the email key, never the email', async () => {
    answer((sql) => {
      if (/DELETE FROM timetable_email_codes/.test(sql)) return [{ id: 'code-1' }];
      if (/INSERT INTO timetable_workspaces/.test(sql)) return [{ id: WS_ID, email: EMAIL, runs_used: 3 }];
      return [];
    });
    const create = { schoolName: 'Maple Grove Academy', personName: 'Test Teacher', role: null, template: 'school', marketingConsent: false, setup: null };
    const out = await workspaces.openWorkspace({ email: EMAIL, code: { id: 'code-1', codeHash: 'h' }, create, tokenHash: 'th', ip: null });
    expect(out).toMatchObject({ status: 'ok', created: true });
    const [sql, params] = calls.find(([s]) => /INSERT INTO timetable_workspaces/.test(s));
    expect(sql).toMatch(/SELECT runs_used FROM timetable_email_runs WHERE email_key = \$11/);
    expect(params[10]).toBe(emailKey(EMAIL));
  });
});
