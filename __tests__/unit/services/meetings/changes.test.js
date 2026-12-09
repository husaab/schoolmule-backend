// The family's and the teacher's update emails: changes netted out per
// meeting, including a switch between in person and a phone call
// (services/meetings/emails.js), and who the teacher's is queued for.
const { collapseChanges, teacherLine } = require('../../../../services/meetings/emails');
const { cleanPhone, howOf, queueTeacherUpdate } = require('../../../../services/meetings/booking');

const base = {
  bookingId: 'b1', teacherName: 'Ms. Saleh', studentNames: 'Adam', day: '2027-02-01', start: 930, end: 940, mode: 'in_person', phone: null,
};
const moved = (over) => ({ ...base, type: 'moved', fromDay: '2027-02-01', fromStart: 930, fromEnd: 940, fromMode: 'in_person', fromPhone: null, ...over });

describe('collapseChanges', () => {
  it('keeps a switch to a phone call at the same time', () => {
    const out = collapseChanges([moved({ mode: 'phone', phone: '416-555-0100' })]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'moved', mode: 'phone', fromMode: 'in_person' });
  });

  it('says nothing when a meeting is switched and switched back', () => {
    const out = collapseChanges([
      moved({ mode: 'phone', phone: '416-555-0100' }),
      moved({ fromMode: 'phone', fromPhone: '416-555-0100' }),
    ]);
    expect(out).toEqual([]);
  });

  it('says nothing when a meeting is moved and moved back', () => {
    const out = collapseChanges([
      moved({ start: 950, end: 1000 }),
      moved({ fromStart: 950, fromEnd: 1000 }),
    ]);
    expect(out).toEqual([]);
  });

  it('booked then switched reads as booked the new way', () => {
    const out = collapseChanges([{ ...base, type: 'booked' }, moved({ mode: 'phone', phone: '416-555-0100' })]);
    expect(out).toEqual([expect.objectContaining({ type: 'booked', mode: 'phone', fromMode: null })]);
  });

  it('a new number on a phone call counts as a change', () => {
    const out = collapseChanges([moved({ mode: 'phone', phone: '647-555-0199', fromMode: 'phone', fromPhone: '416-555-0100' })]);
    expect(out).toHaveLength(1);
  });

  it('older queued changes (no mode) still read as moves', () => {
    const { mode, phone, ...old } = base;
    const out = collapseChanges([{ ...old, type: 'moved', fromDay: '2027-02-01', fromStart: 920, fromEnd: 930 }]);
    expect(out).toHaveLength(1);
  });
});

describe("a teacher's change lines", () => {
  const family = { fullNames: 'Adam Haddad' };

  it('a booking names the family in full, and the number for a phone call', () => {
    expect(teacherLine({ ...base, type: 'booked', fullNames: 'Adam & Lina Haddad' })).toBe('Adam & Lina Haddad: booked for Mon, Feb 1 at 3:30 PM');
    expect(teacherLine({ ...base, type: 'booked', fullNames: 'Sara Nasser', start: 960, mode: 'phone', phone: '416-555-0100' }))
      .toBe('Sara Nasser: booked for Mon, Feb 1 at 4:00 PM, a phone call to 416-555-0100');
  });

  it('a switch keeps the time and says how it happens now', () => {
    expect(teacherLine(moved({ ...family, mode: 'phone', phone: '416-555-0100' }))).toBe('Adam Haddad, Mon, Feb 1 at 3:30 PM: now a phone call to 416-555-0100');
    expect(teacherLine(moved({ ...family, fromMode: 'phone', fromPhone: '416-555-0100' }))).toBe('Adam Haddad, Mon, Feb 1 at 3:30 PM: now in person');
  });

  it('a move says from and to; a cancellation says when it was', () => {
    expect(teacherLine(moved({ ...family, day: '2027-02-02', start: 550, end: 560 })))
      .toBe('Adam Haddad: moved from Mon, Feb 1 at 3:30 PM to Tue, Feb 2 at 9:10 AM');
    expect(teacherLine({ ...base, ...family, type: 'cancelled' })).toBe('Adam Haddad, Mon, Feb 1 at 3:30 PM: cancelled');
  });

  it('nets out the same way: booked then cancelled says nothing, moved then cancelled is cancelled at the old time', () => {
    expect(collapseChanges([{ ...base, ...family, type: 'booked' }, { ...base, ...family, type: 'cancelled' }])).toEqual([]);
    const later = { ...base, ...family, day: '2027-02-02', start: 550, end: 560 };
    expect(collapseChanges([moved(later), { ...later, type: 'cancelled' }]).map(teacherLine)).toEqual(['Adam Haddad, Mon, Feb 1 at 3:30 PM: cancelled']);
    expect(collapseChanges([{ ...base, ...family, type: 'booked' }, moved(later)]).map(teacherLine)).toEqual(['Adam Haddad: booked for Tue, Feb 2 at 9:10 AM']);
  });
});

describe("queueing a teacher's update", () => {
  const kid = (id, name, guardian) => [id, { id, name, firstName: name.split(' ')[0], lastName: name.split(' ')[1], guardians: [{ name: guardian }] }];
  const people = {
    students: new Map([kid('adam', 'Adam Haddad', 'Amal Haddad'), kid('lina', 'Lina Haddad', 'Amal Haddad'), kid('sara', 'Sara Nasser', 'Rasha Nasser')]),
    teachers: new Map([['saleh', { id: 'saleh', email: 'saleh@example.com' }], ['farouk', { id: 'farouk', email: 'farouk@example.com' }]]),
  };
  const event = { event_id: 'e1', school: 'ALHAADIACADEMY', email_teacher_updates: true };
  const change = (teacherId, studentIds) => ({ ...base, type: 'booked', teacherId, studentIds });
  const queued = async ({ on = true, actorId = 'amal', byOffice = false, changes }) => {
    const client = { query: jest.fn(async () => ({ rows: [] })) };
    await queueTeacherUpdate(client, { state: { event: { ...event, email_teacher_updates: on } }, people, changes, byOffice, actorId });
    return client.query.mock.calls.flatMap(([, [json]]) => JSON.parse(json));
  };

  it('one row per teacher, with only their meetings, each family named in full with its guardians', async () => {
    const rows = await queued({ changes: [change('saleh', ['adam', 'lina']), change('farouk', ['sara']), change('saleh', ['sara'])] });
    expect(rows.map((r) => [r.kind, r.recipient_email, r.coalesce_key, r.delay_seconds])).toEqual([
      ['ptm_teacher_update', 'saleh@example.com', 'ptm:e1', 300],
      ['ptm_teacher_update', 'farouk@example.com', 'ptm:e1', 300],
    ]);
    expect(rows[0].payload.changes.map((c) => [c.fullNames, c.guardianNames])).toEqual([
      ['Adam & Lina Haddad', 'Amal Haddad'], ['Sara Nasser', 'Rasha Nasser'],
    ]);
    expect(rows[1].payload.changes.map((c) => c.teacherId)).toEqual(['farouk']);
  });

  it("the office's changes wait a minute; children of different families are named one by one", async () => {
    const [row] = await queued({ byOffice: true, actorId: 'office', changes: [change('farouk', ['adam', 'sara'])] });
    expect(row.delay_seconds).toBe(60);
    expect(row.payload.changes[0].fullNames).toBe('Adam Haddad & Sara Nasser');
  });

  it('never to the teacher who made the change, nor once the office has turned these emails off', async () => {
    expect((await queued({ actorId: 'saleh', changes: [change('saleh', ['adam']), change('farouk', ['adam'])] })).map((r) => r.recipient_email))
      .toEqual(['farouk@example.com']);
    expect(await queued({ on: false, changes: [change('saleh', ['adam'])] })).toEqual([]);
  });
});

describe('a phone call meeting', () => {
  const parent = { kind: 'parent' };
  const office = { kind: 'office' };

  it('takes a real number, tidied', () => {
    expect(cleanPhone(' 416  555-0100 ')).toBe('416 555-0100');
    expect(cleanPhone('(416) 555-0100 ext. 12')).toBe('(416) 555-0100 ext. 12');
    expect(cleanPhone('555-01')).toBeNull();
    expect(cleanPhone('call my cell')).toBeNull();
    expect(cleanPhone('')).toBeNull();
  });

  it('defaults to in person and keeps what a change leaves out', () => {
    expect(howOf({}, { allow_phone: true }, parent)).toEqual({ mode: 'in_person', phone: null });
    const current = { mode: 'phone', phone: '416-555-0100' };
    expect(howOf({}, { allow_phone: true }, parent, current)).toEqual(current);
    expect(howOf({ phone: '647-555-0199' }, { allow_phone: true }, parent, current)).toEqual({ mode: 'phone', phone: '647-555-0199' });
  });

  it('is the office\'s to allow for parents; the office can always book one', () => {
    const off = { allow_phone: false };
    expect(() => howOf({ mode: 'phone', phone: '416-555-0100' }, off, parent)).toThrow(expect.objectContaining({ code: 'NO_PHONE' }));
    expect(howOf({ mode: 'phone', phone: '416-555-0100' }, off, office)).toEqual({ mode: 'phone', phone: '416-555-0100' });
    // A phone call booked before the office turned them off can still change its number.
    expect(howOf({ phone: '647-555-0199' }, off, parent, { mode: 'phone', phone: '416-555-0100' }).phone).toBe('647-555-0199');
  });
});
