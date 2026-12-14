// Staff check-in's pure rules: Toronto time, the network key, the expected
// time, a person's day from its events, and which reminders are due.
const clock = require('../../../../services/staffCheckIn/clock');
const network = require('../../../../services/staffCheckIn/network');
const { resolveExpected, describeExpected, firstClassIndex } = require('../../../../services/staffCheckIn/expected');
const { summarizeDay, payStatusFor, nextAction, canMarkAbsent, tapConflict } = require('../../../../services/staffCheckIn/day');
const { dueReminders } = require('../../../../services/staffCheckIn/reminders');

// 2026-12-14 is a Monday; Toronto is UTC-5 in winter.
const at = (hhmm, date = '2026-12-14') => clock.instantAt(date, clock.parseTime(hhmm));
let n = 0;
const ev = (action, time, extra = {}) => ({
  id: `e${++n}`, action, outcome: 'accepted', network: 'school', occurredAt: at(time), source: 'app',
  correctsEventId: null, voids: false, note: null, recordedByName: null, ...extra,
});

describe('clock', () => {
  it('reads Toronto time, winter and summer', () => {
    expect(clock.torontoNow(new Date('2026-12-14T13:05:00Z'))).toEqual({ date: '2026-12-14', isoDay: 1, minute: 8 * 60 + 5 });
    expect(clock.torontoNow(new Date('2027-06-14T12:05:00Z'))).toEqual({ date: '2027-06-14', isoDay: 1, minute: 8 * 60 + 5 });
    // 11:30 p.m. in Toronto is already tomorrow in UTC.
    expect(clock.torontoNow(new Date('2026-12-15T04:30:00Z')).date).toBe('2026-12-14');
  });

  it('turns a Toronto wall time into the instant, across daylight saving', () => {
    expect(at('08:30').toISOString()).toBe('2026-12-14T13:30:00.000Z');
    expect(at('08:30', '2027-06-14').toISOString()).toBe('2027-06-14T12:30:00.000Z');
    expect(at('08:30', '2026-03-08').toISOString()).toBe('2026-03-08T12:30:00.000Z'); // spring forward day
    expect(at('08:30', '2026-11-01').toISOString()).toBe('2026-11-01T13:30:00.000Z'); // fall back day
    expect(at('01:30', '2026-11-01').toISOString()).toBe('2026-11-01T05:30:00.000Z'); // the first 1:30
  });

  it('parses and writes times', () => {
    expect(clock.parseTime('08:05')).toBe(485);
    expect(clock.parseTime('8:05')).toBeNull();
    expect(clock.parseTime('24:00')).toBeNull();
    expect(clock.minuteOfTime('08:30:00')).toBe(510);
    expect(clock.minuteOfTime(null)).toBeNull();
    expect(clock.hhmm(485)).toBe('08:05');
    expect(clock.label(510)).toBe('8:30 a.m.');
    expect(clock.isDate('2026-02-30')).toBe(false);
    expect(clock.addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('network', () => {
  it('keys IPv4 exactly and IPv6 by its /64', () => {
    expect(network.keyOf('203.0.113.7')).toBe('203.0.113.7');
    expect(network.keyOf('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(network.keyOf('2607:FEA8:0001:0002:abcd::1')).toBe('2607:fea8:1:2::/64');
    expect(network.keyOf('2607:fea8:1:2:9999:8888:7777:6666')).toBe('2607:fea8:1:2::/64');
    expect(network.keyOf('2607:fea8::1')).toBe('2607:fea8:0:0::/64');
    expect(network.keyOf('not an ip')).toBeNull();
    expect(network.keyOf('203.0.113.7, 10.0.0.1')).toBeNull();
  });

  it('matches every phone on the same IPv6 network, and nothing else', () => {
    const saved = [{ network_id: 'a', network_key: '2607:fea8:1:2::/64' }, { network_id: 'b', network_key: '203.0.113.7' }];
    expect(network.matchNetwork('2607:fea8:1:2:aaaa::5', saved)?.network_id).toBe('a');
    expect(network.matchNetwork('2607:fea8:1:3::5', saved)).toBeNull();
    expect(network.matchNetwork('203.0.113.7', saved)?.network_id).toBe('b');
    expect(network.matchNetwork('203.0.113.8', saved)).toBeNull();
    expect(network.matchNetwork(undefined, saved)).toBeNull();
  });

  it('never accepts a private, shared or loopback address as a school network', () => {
    for (const ip of ['10.1.2.3', '172.20.0.1', '192.168.1.10', '100.64.0.9', '127.0.0.1', '169.254.1.1', '::1', 'fe80::1', 'fd12:3456::1', '::']) {
      expect([ip, network.isPublic(ip)]).toEqual([ip, false]);
    }
    for (const ip of ['203.0.113.7', '99.227.111.82', '172.32.0.1', '2607:fea8:1:2::1']) {
      expect([ip, network.isPublic(ip)]).toEqual([ip, true]);
    }
  });
});

describe('expected time', () => {
  const settings = (expectedRule, expectedMinute = null) => ({ expectedRule, expectedMinute });

  it('person first, then the school, then the school start', () => {
    expect(resolveExpected({ override: { rule: 'fixed', minute: 540 }, settings: settings('fixed', 495), workDayStart: 510, firstClass: 525 }))
      .toEqual({ minute: 540, rule: 'person_fixed' });
    expect(resolveExpected({ override: { rule: 'first_class' }, settings: settings('fixed', 495), workDayStart: 510, firstClass: 525 }))
      .toEqual({ minute: 525, rule: 'person_first_class' });
    expect(resolveExpected({ settings: settings('fixed', 495), workDayStart: 510, firstClass: 525 })).toEqual({ minute: 495, rule: 'school_fixed' });
    expect(resolveExpected({ settings: settings('first_class'), workDayStart: 510, firstClass: 525 })).toEqual({ minute: 525, rule: 'school_first_class' });
    expect(resolveExpected({ settings: settings('school_start'), workDayStart: 510, firstClass: 525 })).toEqual({ minute: 510, rule: 'school_start' });
  });

  it('a first-class rule on a day with no class falls through', () => {
    expect(resolveExpected({ override: { rule: 'first_class' }, settings: settings('fixed', 495), workDayStart: 510, firstClass: null }))
      .toEqual({ minute: 495, rule: 'school_fixed' });
    expect(resolveExpected({ settings: settings('first_class'), workDayStart: 510, firstClass: null })).toEqual({ minute: 510, rule: 'school_start' });
    expect(resolveExpected({ settings: settings('first_class'), workDayStart: null, firstClass: null })).toEqual({ minute: null, rule: 'none' });
  });

  it('describes it, and indexes first classes by person and weekday', () => {
    expect(describeExpected({ minute: 510, rule: 'school_start' })).toEqual({ time: '08:30', label: '8:30 a.m.', rule: 'school_start', ruleLabel: 'School start time' });
    const index = firstClassIndex([
      { user_id: 'u1', day_of_week: 1, first_min: 600 },
      { user_id: 'u1', day_of_week: 1, first_min: 525 },
      { user_id: 'u1', day_of_week: 3, first_min: 700 },
    ]);
    expect(index.get('u1').get(1)).toBe(525);
    expect(index.get('u1').get(3)).toBe(700);
  });
});

describe('a person\'s day', () => {
  const now = at('15:00');

  it('pairs in and out, several times a day', () => {
    const s = summarizeDay([ev('out', '12:00'), ev('in', '08:40'), ev('in', '13:00'), ev('out', '14:30')], { expectedMinute: 510, now, isToday: true });
    expect(s.status).toBe('out');
    expect(s.checkedInAt).toBe(at('08:40').toISOString());
    expect(s.checkedOutAt).toBe(at('14:30').toISOString());
    expect(s.minutesAtSchool).toBe(200 + 90);
    expect(s.minutesLate).toBe(10);
    expect(s.taps.map((t) => t.action)).toEqual(['in', 'out', 'in', 'out']);
    expect(payStatusFor(s)).toBe('PRESENT');
    expect(nextAction(s)).toBe('in');
  });

  it('counts an open day to now when it is today, and flags it afterwards', () => {
    const today = summarizeDay([ev('in', '08:00')], { expectedMinute: 510, now, isToday: true });
    expect(today).toMatchObject({ status: 'in', openIn: true, minutesAtSchool: 420, minutesLate: 0, missingCheckOut: false });
    expect(nextAction(today)).toBe('out');
    const past = summarizeDay([ev('in', '08:00')], { now, isToday: false });
    expect(past).toMatchObject({ minutesAtSchool: 0, missingCheckOut: true, minutesLate: null });
  });

  it('never counts a refused tap', () => {
    const s = summarizeDay([ev('in', '07:55', { outcome: 'refused', network: 'refused' }), ev('in', '08:10')], { expectedMinute: 510, now, isToday: true });
    expect(s.checkedInAt).toBe(at('08:10').toISOString());
    expect(s.refusedCount).toBe(1);
    expect(s.taps.map((t) => t.state)).toEqual(['refused', 'counted']);
    expect(summarizeDay([ev('in', '07:55', { outcome: 'refused', network: 'refused' })], { now }).status).toBe('none');
  });

  it('an office change replaces a tap and keeps the original', () => {
    const late = ev('in', '09:15');
    const fix = ev('in', '08:25', { source: 'office', correctsEventId: late.id, note: 'Was at the gate on duty', recordedByName: 'Office Person', network: 'not_checked' });
    const s = summarizeDay([late, fix], { expectedMinute: 510, now, isToday: true });
    expect(s.checkedInAt).toBe(at('08:25').toISOString());
    expect(s.minutesLate).toBe(0);
    expect(s.corrected).toBe(true);
    const original = s.taps.find((t) => t.id === late.id);
    expect(original).toMatchObject({ state: 'replaced', fixedBy: { by: 'Office Person', reason: 'Was at the gate on duty', removed: false } });
    expect(s.taps.find((t) => t.id === fix.id)).toMatchObject({ state: 'counted', office: { replaces: late.id } });
  });

  it('an office removal drops a tap; the removal itself is not a tap', () => {
    const wrong = ev('out', '09:00');
    const s = summarizeDay([ev('in', '08:00'), wrong, ev('out', '09:01', { source: 'office', correctsEventId: wrong.id, voids: true, note: 'Pressed by mistake' })], { now, isToday: true });
    expect(s.status).toBe('in');
    expect(s.taps).toHaveLength(2);
    expect(s.taps[1]).toMatchObject({ state: 'removed', fixedBy: { removed: true, reason: 'Pressed by mistake' } });
  });

  it('an absence is ABSENT for pay; coming in after all is PRESENT', () => {
    const absent = summarizeDay([ev('absent', '07:00', { note: 'Sick', network: 'not_checked' })], { now });
    expect(absent).toMatchObject({ status: 'absent', absentNote: 'Sick' });
    expect(payStatusFor(absent)).toBe('ABSENT');
    expect(canMarkAbsent(absent)).toBe(true);
    const cameIn = summarizeDay([ev('absent', '07:00'), ev('in', '10:00')], { now });
    expect(payStatusFor(cameIn)).toBe('PRESENT');
    expect(canMarkAbsent(cameIn)).toBe(false);
    expect(payStatusFor(summarizeDay([], { now }))).toBeNull();
  });

  it('refuses a tap that does not fit the day', () => {
    const none = summarizeDay([], { now });
    const inside = summarizeDay([ev('in', '08:00')], { now });
    expect(tapConflict(none, 'in')).toBeNull();
    expect(tapConflict(none, 'out')).toMatchObject({ code: 'NOT_IN' });
    expect(tapConflict(inside, 'in')).toMatchObject({ code: 'ALREADY_IN' });
    expect(tapConflict(inside, 'out')).toBeNull();
    expect(tapConflict(inside, 'absent')).toMatchObject({ code: 'ALREADY_IN' });
    expect(tapConflict(summarizeDay([ev('in', '08:00'), ev('out', '12:00')], { now }), 'in')).toBeNull();
  });
});

describe('reminders', () => {
  const settings = { graceMinutes: 10, morningReminder: true, leavingMinute: 16 * 60 };
  const none = summarizeDay([], { now: at('09:00') });
  const inside = summarizeDay([ev('in', '08:00')], { now: at('09:00') });
  const person = (userId, summary, extra = {}) => ({ userId, expectedMinute: 510, summary, seen: false, ...extra });

  it('morning: after the expected time and grace, until they check in or say absent', () => {
    expect(dueReminders({ minute: 519, settings, people: [person('a', none)], sent: new Set() })).toEqual([]);
    expect(dueReminders({ minute: 520, settings, people: [person('a', none)], sent: new Set() }))
      .toEqual([{ userId: 'a', kind: 'morning', title: 'Check in', body: "You haven't checked in yet today." }]);
    expect(dueReminders({ minute: 530, settings, people: [person('a', none, { seen: true })], sent: new Set() })[0].body)
      .toBe("You're at school but haven't checked in yet.");
    expect(dueReminders({ minute: 530, settings, people: [person('a', inside)], sent: new Set() })).toEqual([]);
    expect(dueReminders({ minute: 530, settings, people: [person('a', summarizeDay([ev('absent', '07:00')], { now: at('09:00') }))], sent: new Set() })).toEqual([]);
  });

  it('never twice, never stale, never without an expected time or with reminders off', () => {
    expect(dueReminders({ minute: 530, settings, people: [person('a', none)], sent: new Set(['a:morning']) })).toEqual([]);
    expect(dueReminders({ minute: 520 + 181, settings, people: [person('a', none)], sent: new Set() })).toEqual([]);
    expect(dueReminders({ minute: 600, settings, people: [person('a', none, { expectedMinute: null })], sent: new Set() })).toEqual([]);
    expect(dueReminders({ minute: 530, settings: { ...settings, morningReminder: false }, people: [person('a', none)], sent: new Set() })).toEqual([]);
  });

  it('leaving: at the set time, only while still checked in', () => {
    expect(dueReminders({ minute: 16 * 60, settings, people: [person('a', inside)], sent: new Set() }))
      .toEqual([{ userId: 'a', kind: 'leaving', title: 'Check out', body: "You're still checked in. Check out when you leave." }]);
    expect(dueReminders({ minute: 16 * 60, settings, people: [person('a', none, { expectedMinute: null })], sent: new Set() })).toEqual([]);
    expect(dueReminders({ minute: 16 * 60, settings: { ...settings, leavingMinute: null }, people: [person('a', inside)], sent: new Set() })).toEqual([]);
  });
});
