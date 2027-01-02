// Share links for a saved timetable: the token (an HMAC of the timetable's id
// and its share version, only its SHA-256 stored), the link, and what a shared
// page is given (names, days and lessons only). The database is mocked.

const crypto = require('crypto');
const db = require('../../../../config/database');
const share = require('../../../../services/timetable/share');
const { birchSetup, birchWeek, leagueSetup, campSetup, at } = require('./setupFixtures');

const ID = '11111111-2222-4333-8444-555555555555';
const OTHER = '11111111-2222-4333-8444-666666666666';
const WS = '99999999-2222-4333-8444-555555555555';

const saved = {};
beforeEach(() => {
  for (const k of ['TIMETABLE_SHARE_KEY', 'JWT_SECRET', 'FRONTEND_URL']) saved[k] = process.env[k];
  delete process.env.TIMETABLE_SHARE_KEY;
  process.env.JWT_SECRET = 'unit-test-jwt-secret-not-real';
  process.env.FRONTEND_URL = 'https://web.example.test';
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('tokens', () => {
  it('is 24 bytes of HMAC(key, id:version) as base64url, the same every time', () => {
    const token = share.tokenFor(ID, 0);
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(24);
    expect(share.tokenFor(ID, 0)).toBe(token);
    const key = crypto.createHmac('sha256', process.env.JWT_SECRET).update('timetable-share').digest();
    const expected = crypto.createHmac('sha256', key).update(`${ID}:0`).digest().subarray(0, 24).toString('base64url');
    expect(token).toBe(expected);
  });

  it('changes with the version and the timetable', () => {
    const tokens = new Set([share.tokenFor(ID, 0), share.tokenFor(ID, 1), share.tokenFor(OTHER, 0)]);
    expect(tokens.size).toBe(3);
  });

  it('uses TIMETABLE_SHARE_KEY when it is set', () => {
    const derived = share.tokenFor(ID, 0);
    process.env.TIMETABLE_SHARE_KEY = 'k'.repeat(32);
    const keyed = share.tokenFor(ID, 0);
    expect(keyed).not.toBe(derived);
    const expected = crypto.createHmac('sha256', 'k'.repeat(32)).update(`${ID}:0`).digest().subarray(0, 24).toString('base64url');
    expect(keyed).toBe(expected);
  });

  it('refuses a short TIMETABLE_SHARE_KEY without saying what it is', () => {
    process.env.TIMETABLE_SHARE_KEY = 'short-key-value';
    let error;
    try {
      share.tokenFor(ID, 0);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/TIMETABLE_SHARE_KEY must be at least 32 characters/);
    expect(error.message).not.toContain('short-key-value');
  });

  it('needs a key from somewhere', () => {
    delete process.env.JWT_SECRET;
    expect(() => share.tokenFor(ID, 0)).toThrow(/TIMETABLE_SHARE_KEY or JWT_SECRET/);
  });

  it('stores only the SHA-256 of a token', () => {
    const token = share.tokenFor(ID, 0);
    expect(share.hashToken(token)).toBe(crypto.createHash('sha256').update(token).digest('hex'));
  });

  it('knows a token by its shape', () => {
    expect(share.isTokenShape(share.tokenFor(ID, 0))).toBe(true);
    for (const bad of ['', 'abc', 'a'.repeat(31), 'a'.repeat(33), `${'a'.repeat(31)}=`, `${'a'.repeat(31)}/`, null, 42]) {
      expect(share.isTokenShape(bad)).toBe(false);
    }
  });

  it('makes the web page link from FRONTEND_URL', () => {
    process.env.FRONTEND_URL = 'https://web.example.test/';
    expect(share.shareUrl('abc')).toBe('https://web.example.test/timetable/abc');
  });
});

describe('shareSchedule', () => {
  it('stores the hash for the current version, scoped to the workspace', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: ID, share_version: 4 }] });
    db.query.mockResolvedValueOnce({ rows: [{ id: ID }] });
    const token = await share.shareSchedule(WS, ID);
    expect(token).toBe(share.tokenFor(ID, 4));
    const [select, update] = db.query.mock.calls;
    expect(select[1]).toEqual([ID, WS]);
    expect(update[1]).toEqual([ID, WS, share.hashToken(token), 4]);
    expect(update[0]).toMatch(/share_version = \$4/);
    expect(JSON.stringify(db.query.mock.calls)).not.toContain(token);
  });

  it('reads the version again when a revoke came in between', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: ID, share_version: 0 }] });
    db.query.mockResolvedValueOnce({ rows: [] });
    db.query.mockResolvedValueOnce({ rows: [{ id: ID, share_version: 1 }] });
    db.query.mockResolvedValueOnce({ rows: [{ id: ID }] });
    expect(await share.shareSchedule(WS, ID)).toBe(share.tokenFor(ID, 1));
  });

  it('makes the token from the id as the database has it, so an upper-case id in the address still gives a working link', async () => {
    // Postgres reads a uuid in any case and gives it back in lower case;
    // findShared checks a token against that lower-case id.
    const lower = 'abcdef12-3456-4789-8abc-def012345678';
    db.query.mockResolvedValueOnce({ rows: [{ id: lower, share_version: 2 }] });
    db.query.mockResolvedValueOnce({ rows: [{ id: lower }] });
    const token = await share.shareSchedule(WS, lower.toUpperCase());
    expect(token).toBe(share.tokenFor(lower, 2));
    expect(token).not.toBe(share.tokenFor(lower.toUpperCase(), 2));
    expect(db.query.mock.calls[0][0]).toMatch(/SELECT id, share_version/);
  });

  it('is null for a timetable that is not the workspace\'s, or not an id', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    expect(await share.shareSchedule(WS, ID)).toBeNull();
    expect(await share.shareSchedule(WS, 'not-an-id')).toBeNull();
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});

describe('unshareSchedule', () => {
  it('moves the version on and clears the hash', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: ID }], rowCount: 1 });
    expect(await share.unshareSchedule(WS, ID)).toBe(true);
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/share_version = share_version \+ 1/);
    expect(sql).toMatch(/share_token_hash = NULL/);
    expect(params).toEqual([ID, WS]);
  });

  it('is false for a timetable it does not find', async () => {
    db.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    expect(await share.unshareSchedule(WS, ID)).toBe(false);
    expect(await share.unshareSchedule(WS, 'nope')).toBe(false);
  });
});

describe('findShared', () => {
  const row = (o = {}) => ({
    id: ID, workspace_id: WS, title: 'Option 1', sessions: birchWeek(), share_version: 2,
    setup_snapshot: birchSetup(), school_name: 'Birch Lane School', ...o,
  });

  it('looks a token up by its hash only', async () => {
    const token = share.tokenFor(ID, 2);
    db.query.mockResolvedValueOnce({ rows: [row()] });
    const found = await share.findShared(token);
    expect(found).toMatchObject({ id: ID, workspaceId: WS, title: 'Option 1', schoolName: 'Birch Lane School' });
    expect(db.query.mock.calls[0][1]).toEqual([share.hashToken(token)]);
  });

  it('never asks the database about a token of the wrong shape', async () => {
    expect(await share.findShared('../../etc')).toBeNull();
    expect(await share.findShared('x'.repeat(200))).toBeNull();
    expect(db.query).not.toHaveBeenCalled();
  });

  it('is null for an unknown token, or one from another version or key', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    expect(await share.findShared(share.tokenFor(ID, 2))).toBeNull();
    // The hash matched, but the row is on a newer version (or the key changed).
    db.query.mockResolvedValueOnce({ rows: [row({ share_version: 3 })] });
    expect(await share.findShared(share.tokenFor(ID, 2))).toBeNull();
  });
});

describe('sharedView', () => {
  const view = (setup = birchSetup(), sessions = birchWeek()) =>
    share.sharedView({ title: 'Option 1', schoolName: 'Birch Lane School', setup, sessions });

  it('gives the names, days and lessons, and nothing else', () => {
    const out = view();
    expect(Object.keys(out).sort()).toEqual(['days', 'schoolName', 'sessions', 'setupNames', 'template', 'title']);
    expect(out).toMatchObject({ title: 'Option 1', schoolName: 'Birch Lane School', template: 'school' });
    expect(out.setupNames).toEqual({
      groups: [{ id: 'g4', name: 'Grade 4' }],
      people: [{ id: 'mr-patel', name: 'Mr. Patel' }, { id: 'test-teacher', name: 'Test Teacher' }],
      places: [{ id: 'gym', name: 'Gym' }],
      activities: [
        { id: 'g4-gym', name: 'Gym', groupIds: ['g4'], placeId: 'gym' },
        { id: 'g4-math', name: 'Math', groupIds: ['g4'] },
        { id: 'g4-english', name: 'English', groupIds: ['g4'] },
      ],
    });
    expect(out.days[0]).toEqual({
      id: 'mon', label: 'Monday', iso: 1,
      ranges: [{ startMin: 510, endMin: 790 }],
      breaks: [{ id: 'lunch', label: 'Lunch', startMin: 670, endMin: 710 }],
    });
    expect(out.sessions).toHaveLength(8);
  });

  it('never carries rules, counts, roles, emails, notes or the setup\'s text', () => {
    const setup = birchSetup();
    setup.people[0] = { ...setup.people[0], role: 'Gym teacher', email: 'patel@example.test', notes: 'private note', maxPerDay: 2 };
    setup.text = 'Our whole description';
    setup.notes = 'Owner notes';
    setup.groups[0].email = 'class@example.test';
    setup.days[0].notes = 'Day note';
    setup.days[0].breaks[0].note = 'Break note';
    const sessions = birchWeek().map((s) => ({ ...s, pinned: true, note: 'session note', email: 's@example.test' }));
    const text = JSON.stringify(view(setup, sessions));
    for (const leak of ['rules', 'perWeek', 'peopleIds', 'Gym teacher', 'patel@example.test', 'private note', 'maxPerDay',
      'Our whole description', 'Owner notes', 'class@example.test', 'Day note', 'Break note', 'session note',
      's@example.test', 'pinned', "doesn't teach", 'avoid_after', 'source', 'defaultMinutes']) {
      expect(text).not.toContain(leak);
    }
  });

  it('keeps each lesson to the fields a grid needs, with numbers that are numbers', () => {
    const sessions = [
      { ...birchWeek()[0], classGroupIds: ['g4'], extra: 'x' },
      { ...birchWeek()[1], startMin: '510;}</style>' },
      'not a lesson',
    ];
    const out = view(birchSetup(), sessions);
    expect(out.sessions).toEqual([{
      courseId: 'g4-math', sessionIndex: 0, courseName: 'Math', classGroupId: 'g4', classGroupIds: ['g4'],
      teacherId: 'test-teacher', roomId: null, day: 1, startMin: 510, endMin: 550,
    }]);
  });

  it('numbers a labelled template\'s days by their own iso, the way the build does', () => {
    const out = view(leagueSetup(), []);
    expect(out.template).toBe('league');
    expect(out.days.map((d) => [d.label, d.iso])).toEqual([['Saturday', 6], ['Sunday', 7]]);
    const older = leagueSetup();
    delete older.days[1].iso;
    expect(view(older, []).days.map((d) => [d.label, d.iso])).toEqual([['Saturday', 6], ['Sunday', 2]]);
  });

  it('a camp whose day 3 was deleted: each lesson is under its own day\'s name', () => {
    const swim = (sessionIndex, day) => ({
      courseId: 'otters-swim', sessionIndex, courseName: 'Swimming', classGroupId: 'otters', teacherId: 'sam', roomId: 'pool',
      day, startMin: at(10), endMin: at(11),
    });
    const out = view(campSetup(), [swim(0, 1), swim(1, 2), swim(2, 4)]);
    expect(out.days.map((d) => [d.iso, d.label])).toEqual([[1, 'Day 1'], [2, 'Day 2'], [4, 'Day 4']]);
    const label = (s) => out.days.find((d) => d.iso === s.day).label;
    expect(out.sessions.map(label)).toEqual(['Day 1', 'Day 2', 'Day 4']);
    expect(out.days.find((d) => d.iso === 4).breaks).toEqual([{ id: 'lunch', label: 'Lunch', startMin: at(12), endMin: at(13) }]);
    // A download names the same days.
    const args = share.exportArgs({ title: 'Option 1', schoolName: 'Cedar Day Camp', setup: campSetup(), sessions: [swim(2, 4)], view: 'class' });
    expect(args.names.days).toEqual([{ iso: 1, label: 'Day 1' }, { iso: 2, label: 'Day 2' }, { iso: 4, label: 'Day 4' }]);
  });

  it('names a round robin\'s games too', () => {
    const out = view(leagueSetup(), []);
    expect(out.setupNames.activities.length).toBeGreaterThan(0);
    expect(out.setupNames.activities[0]).toMatchObject({ name: expect.stringContaining(' vs '), groupIds: [expect.any(String), expect.any(String)] });
  });

  it('copes with a missing school name or setup', () => {
    const out = share.sharedView({ title: 'T', schoolName: null, setup: null, sessions: [] });
    expect(out).toEqual({
      title: 'T', schoolName: null, template: 'school',
      setupNames: { groups: [], people: [], places: [], activities: [] }, sessions: [], days: [],
    });
  });
});
