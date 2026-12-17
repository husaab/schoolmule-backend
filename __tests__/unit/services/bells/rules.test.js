const time = require('../../../../services/bells/time');
const { bellsForDate } = require('../../../../services/bells/resolve');
const { suggestBells } = require('../../../../services/bells/timetable');
const { healthOf } = require('../../../../services/bells/health');
const { sniffAudio, readTrim, readDuration } = require('../../../../services/bells/bells');
const devices = require('../../../../services/bells/devices');
const { shapeBells } = require('../../../../services/adminOverview/shape');

const ZONE = 'America/Toronto';
const bell = (timeMin, extra = {}) => ({ id: `b${timeMin}`, timeMin, days: [1, 2, 3, 4, 5], label: '', sound: 'builtin:bell', ringSeconds: 5, ...extra });
const schedule = (extra = {}) => ({ enabled: true, timezone: ZONE, bells: [bell(930), bell(495)], days: [], closed: [], ...extra });

describe('school time', () => {
  it('reads the school clock, summer and winter', () => {
    expect(time.schoolNow(ZONE, new Date('2026-12-14T15:15:05Z'))).toEqual({ date: '2026-12-14', isoDay: 1, secOfDay: 36905 });
    expect(time.schoolNow(ZONE, new Date('2027-06-14T14:15:00Z'))).toEqual({ date: '2027-06-14', isoDay: 1, secOfDay: 36900 });
    // Just before midnight in Toronto is already tomorrow in UTC.
    expect(time.schoolNow(ZONE, new Date('2026-12-14T04:59:59Z'))).toMatchObject({ date: '2026-12-13', isoDay: 7, secOfDay: 86399 });
  });

  it('falls back to Toronto for a missing or made-up zone', () => {
    expect(time.zoneOf(null)).toBe(ZONE);
    expect(time.zoneOf('Mars/Olympus')).toBe(ZONE);
    expect(time.zoneOf('America/Vancouver')).toBe('America/Vancouver');
  });

  it('keeps daylight saving when the school setting says EST', () => {
    // Every school in production is saved as "EST", which on its own is
    // UTC-5 all year: an 8:30 bell would ring at 9:30 from March to November.
    expect(time.zoneOf('EST')).toBe(ZONE);
    expect(time.zoneOf('EDT')).toBe(ZONE);
    expect(time.zoneOf('PST')).toBe('America/Vancouver');
    expect(time.schoolNow(time.zoneOf('EST'), new Date('2027-06-14T12:30:00Z')).secOfDay).toBe(8.5 * 3600);
  });

  it('knows a real date', () => {
    expect(time.isDate('2026-02-28')).toBe(true);
    expect(time.isDate('2026-02-30')).toBe(false);
    expect(time.isDate('14/12/2026')).toBe(false);
  });

  it('writes times the way the office reads them', () => {
    expect(['0', '495', '720', '930'].map((m) => time.clock(Number(m)))).toEqual(['12:00 a.m.', '8:15 a.m.', '12:00 p.m.', '3:30 p.m.']);
  });

  it('closes every day of a closure, and days outside the school years', () => {
    const closed = time.closedDates({
      from: '2026-06-29', to: '2026-07-01',
      closures: [{ title: 'Exam break', start: '2026-06-28', end: '2026-06-29' }],
      years: [{ start: '2025-09-01', end: '2026-06-30' }],
    });
    expect(closed).toEqual([
      { date: '2026-06-29', reason: 'calendar', title: 'Exam break' },
      { date: '2026-07-01', reason: 'outside_year', title: 'Outside the school year' },
    ]);
    expect(time.closedDates({ from: '2026-07-01', to: '2026-07-02', closures: [], years: [] })).toEqual([]);
  });
});

describe('bellsForDate', () => {
  const on = (s, date = '2026-12-14', isoDay = 1) => bellsForDate(s, date, isoDay);

  it("rings the weekday's bells in order", () => {
    expect(on(schedule()).bells.map((b) => b.timeMin)).toEqual([495, 930]);
    expect(on(schedule(), '2026-12-13', 7)).toEqual({ bells: [], reason: 'normal' });
  });
  it('is silent when paused, closed, or silenced for the day', () => {
    expect(on(schedule({ enabled: false })).reason).toBe('paused');
    expect(on(schedule({ closed: [{ date: '2026-12-14', title: 'Winter break' }] }))).toEqual({ bells: [], reason: 'closed', title: 'Winter break' });
    expect(on(schedule({ days: [{ date: '2026-12-14', silent: true, bells: [] }] })).reason).toBe('silent_day');
  });
  it("uses a day's own list instead, even on a closed day", () => {
    const s = schedule({ days: [{ date: '2026-12-14', silent: false, bells: [bell(720)] }], closed: [{ date: '2026-12-14', title: 'PA day' }] });
    expect(on(s)).toMatchObject({ reason: 'day_change', bells: [{ timeMin: 720 }] });
  });
  it('rings one bell a minute, and none that are off', () => {
    const s = schedule({ bells: [bell(495, { label: 'B' }), bell(495, { label: 'A' }), bell(600, { enabled: false })] });
    expect(on(s).bells.map((b) => b.label)).toEqual(['A']);
  });
});

describe('suggestBells', () => {
  const session = (day, start, end) => ({ day_of_week: day, start_min: start, end_min: end });
  it('merges the same time across days and names what it can', () => {
    const out = suggestBells({
      sessions: [session(1, 510, 600), session(2, 510, 600), session(1, 640, 700)],
      blocks: [1, 2].map((day_of_week) => ({ day_of_week, start_min: 600, end_min: 640, label: 'Recess' })),
      bells: [],
    });
    expect(out).toEqual([
      { timeMin: 510, days: [1, 2], label: 'School starts' },
      { timeMin: 600, days: [1, 2], label: 'Recess' },
      { timeMin: 640, days: [1, 2], label: 'End of Recess' },
      { timeMin: 700, days: [1], label: 'Dismissal' },
    ]);
  });
  it("names a time only when the name holds on every one of its days", () => {
    const out = suggestBells({
      sessions: [session(4, 500, 750), session(5, 500, 700), session(4, 750, 800), session(5, 750, 800)],
      blocks: [{ day_of_week: 5, start_min: 750, end_min: 790, label: 'Friday prayer' }],
      bells: [],
    });
    expect(out.map((b) => [b.timeMin, b.days, b.label])).toEqual([
      [500, [4, 5], 'School starts'], [700, [5], ''], [750, [4, 5], ''], [790, [5], 'End of Friday prayer'], [800, [4, 5], 'Dismissal'],
    ]);
  });
  it('leaves out times that already have a bell', () => {
    const out = suggestBells({ sessions: [session(1, 510, 600), session(2, 510, 600)], blocks: [], bells: [{ timeMin: 510, days: [1] }, { timeMin: 600, days: [1, 2] }] });
    expect(out).toEqual([{ timeMin: 510, days: [2], label: 'School starts' }]);
  });
  it('suggests nothing from an empty timetable', () => {
    expect(suggestBells({ sessions: [], blocks: [], bells: [] })).toEqual([]);
  });
});

describe('healthOf', () => {
  const now = new Date('2026-12-14T15:00:00Z');
  const at = { now, zone: ZONE, today: '2026-12-14' };
  const device = (status, seenSecondsAgo = 5, extra = {}) => ({
    token_hash: 'x', last_seen_at: new Date(now - seenSecondsAgo * 1000), status, ...extra,
  });
  const up = { running: true, audio: 'ok', foreground: true, nextBell: { date: '2026-12-14', timeMin: 615 } };

  it('tells the office how a device is doing', () => {
    expect(healthOf({ token_hash: null }, at)).toEqual({ state: 'waiting', line: 'Waiting for its code' });
    expect(healthOf(device(up), at)).toEqual({ state: 'running', line: 'Running, next bell 10:15 a.m.' });
    expect(healthOf(device({ ...up, nextBell: { date: '2026-12-15', timeMin: 495 } }), at).line).toBe('Running, next bell Tuesday 8:15 a.m.');
    expect(healthOf(device(up, 1200), at)).toEqual({ state: 'offline', line: 'Offline since 9:40 a.m.' });
    expect(healthOf(device({ ...up, running: false }), at).state).toBe('stopped');
    expect(healthOf(device({ ...up, audio: 'blocked' }), at).state).toBe('sound_blocked');
    expect(healthOf(device({ ...up, foreground: false }), at).state).toBe('hidden');
  });

  it('knows an app that rings with the screen off is fine', () => {
    expect(healthOf(device({ ...up, foreground: false, background: 'ok' }), at)).toEqual({ state: 'running', line: 'Running with the screen off, next bell 10:15 a.m.' });
    expect(healthOf(device({ ...up, foreground: false, background: 'limited' }), at)).toEqual({
      state: 'running', line: 'Running with the screen off, next bell 10:15 a.m. Finish its setup on the device, so it starts again by itself',
    });
    expect(healthOf(device({ ...up, background: 'limited' }), at).line).toBe('Running, next bell 10:15 a.m. Finish its setup on the device, so it starts again by itself');
  });
});

describe('the admin overview card', () => {
  it('counts today and names a device that has stopped, not one behind a window', () => {
    const now = new Date('2026-12-14T15:00:00Z');
    const facts = shapeBells(schedule(), [
      { name: 'Office tablet', token_hash: 'x', last_seen_at: null, status: {} },
      { name: 'Front desk', token_hash: 'x', last_seen_at: now, status: { running: true, foreground: false } },
      { name: 'New one', token_hash: null },
    ], now);
    expect(facts).toMatchObject({ bellCount: 2, bellsToday: 2, nextBellMin: 930, devices: 2, paused: false });
    expect(facts.unhealthy.map((d) => d.name)).toEqual(['Office tablet']);
  });
});

describe('what a device sends', () => {
  it('is cut down to the fields we use', () => {
    const s = devices.cleanStatus({
      running: true, audio: 'blocked', clockOffsetMs: 422341, nextBell: { date: 'soon', timeMin: 1 }, junk: 'x'.repeat(9999),
      lastRing: { date: '2026-12-14', timeMin: 495, at: 5, lateSec: 3.4 },
      missed: Array.from({ length: 50 }, (_, i) => ({ date: '2026-12-14', timeMin: i })),
    });
    expect(s).toMatchObject({ running: true, audio: 'blocked', clockOffsetMs: 420000, nextBell: null, lastRing: { timeMin: 495, lateSec: 3 } });
    expect(s.missed).toHaveLength(10);
    expect(s.junk).toBeUndefined();
    expect(devices.cleanStatus(null)).toMatchObject({ running: false, audio: 'ok', background: null });
    expect(devices.cleanStatus({ background: 'limited' }).background).toBe('limited');
    expect(devices.cleanStatus({ background: 'off' }).background).toBeNull();
    expect(devices.cleanStatus({ background: 'lots' }).background).toBeNull();
  });
  it('answers a command only with a state we know', () => {
    expect(devices.cleanResult({ id: 'a', state: 'rang' })).toMatchObject({ id: 'a', state: 'rang' });
    expect(devices.cleanResult({ id: 'a', state: 'exploded' })).toBeNull();
    expect(devices.cleanResult('rang')).toBeNull();
  });
  it('reads a code however it is typed', () => {
    expect(devices.cleanCode(' km4t-9xqp ')).toBe('KM4T9XQP');
  });
  it('knows how Ring now went', () => {
    const now = new Date('2026-12-14T15:00:00Z');
    const command = { id: 'c1', kind: 'ring', expiresAt: '2026-12-14T15:00:10Z' };
    expect(devices.commandOf({ command }, now).state).toBe('pending');
    expect(devices.commandOf({ command }, new Date('2026-12-14T15:00:11Z')).state).toBe('expired');
    expect(devices.commandOf({ command, command_result: { id: 'c1', state: 'rang' } }, now).state).toBe('rang');
    expect(devices.commandOf({ command, command_result: { id: 'old', state: 'rang' } }, now).state).toBe('pending');
    expect(devices.commandOf({ command: null }, now)).toBeNull();
  });
});

describe('sniffAudio', () => {
  const file = (head) => Buffer.concat([Buffer.from(head, 'latin1'), Buffer.alloc(32)]);
  it('tells an mp3 and a wav from anything else', () => {
    expect(sniffAudio(file('ID3\x04'))).toEqual({ mime: 'audio/mpeg', ext: 'mp3' });
    expect(sniffAudio(file('\xff\xfb\x90\x00'))).toEqual({ mime: 'audio/mpeg', ext: 'mp3' });
    expect(sniffAudio(file('RIFF\x00\x00\x00\x00WAVE'))).toEqual({ mime: 'audio/wav', ext: 'wav' });
    expect(sniffAudio(file('\x89PNG\r\n'))).toBeNull();
    expect(sniffAudio(file('<html>'))).toBeNull();
    expect(sniffAudio(undefined)).toBeNull();
  });
});

describe('where a sound starts and ends', () => {
  const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'ok'; };

  it('reads numbers or form text as whole milliseconds; blank is the file\'s own start or end', () => {
    expect(readTrim({})).toEqual({ startMs: null, endMs: null });
    expect(readTrim({ startMs: '', endMs: null })).toEqual({ startMs: null, endMs: null });
    expect(readTrim({ startMs: '1500.6', endMs: ' 61000 ' })).toEqual({ startMs: 1501, endMs: 61000 });
    expect(readTrim({ startMs: 0, endMs: 500 })).toEqual({ startMs: 0, endMs: 500 });
    expect(readTrim({ startMs: 3600000 })).toEqual({ startMs: 3600000, endMs: null });
  });

  it('refuses a part under half a second, a negative or made-up time, and past an hour', () => {
    for (const trim of [
      { endMs: 499 }, { startMs: 1000, endMs: 1499 }, { startMs: 2000, endMs: 1000 }, { startMs: -1 },
      { startMs: 'soon' }, { endMs: Infinity }, { startMs: NaN }, { startMs: true }, { startMs: [1] },
      { startMs: 3600001 }, { endMs: 3600001 },
    ]) expect(code(() => readTrim(trim))).toBe('BAD_TRIM');
  });

  it('keeps a file up to 10 minutes long', () => {
    expect(readDuration(undefined)).toBeNull();
    expect(readDuration('')).toBeNull();
    expect(readDuration('240000.4')).toBe(240000);
    expect(readDuration(600000)).toBe(600000);
    expect(code(() => readDuration(600001))).toBe('SOUND_TOO_LONG');
    expect(code(() => readDuration(0))).toBe('BAD_REQUEST');
    expect(code(() => readDuration('long'))).toBe('BAD_REQUEST');
  });
});
