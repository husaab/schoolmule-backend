// services/meetings/booking.js
//
// Booking, moving and cancelling meetings, first come, first served.
//
// Every write to an event (a booking, or a change to its setup) runs inside
// withEvent: one transaction holding the event's advisory lock, reading the
// event fresh after taking it. So two families racing for 4:10 PM are
// served one after the other, and the second is told the time is gone.
//
// The rules (parents and office alike, except where noted):
// - the time is one of the teacher's times now, not closed, not booked, and
//   not already started;
// - each child is that teacher's (report-card classes or homeroom), and has
//   no other meeting with them;
// - the family (children joined by a shared guardian) has nothing else at
//   that time;
// - siblings share one meeting only when the school allows it;
// - parents: only their own children, only while the event is open and
//   before the day's cutoff. The office books any family, any time;
// - in person or a phone call (mode), with the number the teacher calls.
//   Parents choose a phone call only while the office allows them
//   (allow_phone); the office can always book one.
//
// Each change queues an update email (outbox kind ptm_family_update) to the
// guardians of the children it is about, and one (ptm_teacher_update) to the
// teacher unless they made it themself, inside the same transaction.

const crypto = require('crypto');
const db = require('../../config/database');
const q = require('../../queries/meetings.queries');
const outbox = require('../email/outbox');
const S = require('./state');
const { overlaps, timeLabel } = require('./slots');
const { cutoffAt, torontoAt, phaseOf, weekday, instantLabel } = require('./time');
const { cleanPhone } = require('../../utils/phone');

class MeetingError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const FAMILY_UPDATE = 'ptm_family_update';
const TEACHER_UPDATE = 'ptm_teacher_update';
const PARENT_HOLD_SECONDS = 120;
const OFFICE_HOLD_SECONDS = 60;
// Families book in bursts as booking opens: a teacher gets one email for them.
const TEACHER_PARENT_HOLD_SECONDS = 300;

/** Run `work` in a transaction holding the event's lock, with the event and its people read fresh. */
async function withEvent(school, eventId, work, { people: needPeople = true } = {}) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(q.lockKeys, [[`ptm:${eventId}`]]);
    const state = await S.loadEvent(client, eventId, school);
    if (!state) throw new MeetingError(404, 'NOT_FOUND', 'These meetings were not found');
    const people = needPeople ? await S.loadPeople(client, state.event) : null;
    if (people) S.orderBookings(state, people);
    const result = await work({ client, state, people });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const unique = (values) => [...new Set(values)];
const joinNames = (names) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`);

/** The children a parent account is a guardian of, this year. */
const childrenOf = (people, userId) =>
  new Set([...people.students.values()].filter((s) => s.guardians.some((g) => g.userId === userId)).map((s) => s.id));

function checkTime({ state, people, actor, item, now, extra = [], exceptBookingId = null }) {
  const { event } = state;
  const day = state.days.find((d) => d.day_id === item.dayId);
  if (!day) throw new MeetingError(404, 'DAY_NOT_FOUND', 'That day is not part of these meetings');
  const teacherId = item.teacherId;
  if (actor.userId === teacherId && actor.kind === 'parent') {
    throw new MeetingError(400, 'OWN_MEETING', "You can't book a meeting with yourself");
  }
  if (!S.takingPart(state, people, teacherId)) {
    throw new MeetingError(409, 'NOT_TAKING_PART', "This teacher isn't taking meetings");
  }
  const teacher = people.teachers.get(teacherId);
  const studentIds = S.byAge(people, unique(item.studentIds || []));
  if (!studentIds.length) throw new MeetingError(400, 'NO_CHILD', 'Choose which child the meeting is about');
  for (const id of studentIds) {
    if (actor.kind === 'parent' && !actor.childIds.has(id)) {
      throw new MeetingError(403, 'NOT_YOUR_CHILD', 'Not authorized for this student');
    }
    if (!teacher.studentIds.has(id)) {
      throw new MeetingError(400, 'NOT_THEIR_TEACHER', `${people.students.get(id)?.firstName || 'This child'} isn't in ${teacher.name}'s classes`);
    }
  }
  if (studentIds.length > 1) {
    if (!event.siblings_share) throw new MeetingError(400, 'SEPARATE_MEETINGS', 'Each child has their own meeting at this school');
    if (new Set(studentIds.map((id) => people.familyOf.get(id))).size > 1) {
      throw new MeetingError(400, 'NOT_ONE_FAMILY', 'A shared meeting is for one family');
    }
  }
  if (actor.kind === 'parent') {
    if (phaseOf(event, state.days, now) === 'draft' || event.status !== 'open') {
      throw new MeetingError(409, 'NOT_OPEN', "Booking isn't open yet");
    }
    if (now >= cutoffAt(event, day)) {
      throw new MeetingError(409, 'PAST_CUTOFF', `Booking for ${weekday(day.day_date)} closed ${instantLabel(cutoffAt(event, day))}`);
    }
  }
  const slot = S.planFor(state, teacherId, day).slots.find((s) => s.start === item.startMin);
  if (!slot || slot.closed || torontoAt(day.day_date, slot.start) <= now) {
    throw new MeetingError(409, 'TIME_GONE', "That time isn't available any more");
  }
  const others = [...state.bookings, ...extra].filter((b) => b.booking_id !== exceptBookingId);
  const asRange = (b) => ({ start: b.start_min, end: b.end_min });
  if (others.some((b) => b.teacher_id === teacherId && b.day_id === day.day_id && overlaps(asRange(b), slot))) {
    throw new MeetingError(409, 'TIME_TAKEN', 'Someone just booked that time. Please pick another.');
  }
  for (const id of studentIds) {
    if (others.some((b) => b.teacher_id === teacherId && b.student_ids.includes(id))) {
      throw new MeetingError(409, 'ALREADY_BOOKED', `${people.students.get(id).firstName} already has a meeting with ${teacher.name}`);
    }
  }
  const family = new Set([...S.familyStudents(people, studentIds), ...(actor.kind === 'parent' ? actor.childIds : [])]);
  const clash = others.find((b) => b.day_id === day.day_id && overlaps(asRange(b), slot) && b.student_ids.some((id) => family.has(id)));
  if (clash) {
    const who = people.teachers.get(clash.teacher_id)?.name || 'another teacher';
    throw new MeetingError(409, 'FAMILY_BUSY', `There's already a meeting at ${timeLabel(clash.start_min)} (${who})`);
  }
  return { day, slot, studentIds, teacher };
}

/**
 * How a meeting happens: { mode, phone }. A field left out keeps the
 * booking's current value (`current`, when changing one).
 */
function howOf(item, event, actor, current = null) {
  const mode = item.mode === undefined || item.mode === null ? (current?.mode || 'in_person') : item.mode;
  if (mode !== 'in_person' && mode !== 'phone') throw new MeetingError(400, 'BAD_MODE', 'Choose in person or a phone call');
  if (mode === 'in_person') return { mode, phone: null };
  if (actor.kind === 'parent' && !event.allow_phone && current?.mode !== 'phone') {
    throw new MeetingError(409, 'NO_PHONE', 'These meetings are in person only');
  }
  const phone = cleanPhone(item.phone === undefined ? current?.phone : item.phone);
  if (!phone) throw new MeetingError(400, 'BAD_PHONE', 'Enter the phone number the teacher should call');
  return { mode, phone };
}

/** A change as the update emails read it (kept in the outbox payload: a cancelled booking is gone). */
function changeOf(state, people, type, b, { from = null } = {}) {
  const day = state.days.find((d) => d.day_id === b.day_id);
  const fromDay = from ? state.days.find((d) => d.day_id === from.day_id) : null;
  return {
    type,
    bookingId: b.booking_id,
    sequence: b.sequence ?? 0,
    teacherId: b.teacher_id,
    teacherName: people.teachers.get(b.teacher_id)?.name || 'A teacher',
    // Who it's about: queueFamilyUpdate keeps each guardian's own children only.
    studentIds: b.student_ids,
    studentNames: joinNames(b.student_ids.map((id) => people.students.get(id)?.firstName).filter(Boolean)),
    day: day?.day_date || null,
    start: b.start_min,
    end: b.end_min,
    mode: b.mode || 'in_person',
    phone: b.phone || null,
    room: S.isPhone(b) ? null : S.roomFor(state, people, b.teacher_id, b.student_ids),
    fromDay: fromDay?.day_date || null,
    fromStart: from ? from.start_min : null,
    fromEnd: from ? from.end_min : null,
    fromMode: from ? from.mode || 'in_person' : null,
    fromPhone: from ? from.phone || null : null,
  };
}

/**
 * Queue the update email to every guardian account of these children, each
 * with only the changes about their own children, named for those children.
 * A sibling joined through another guardian (familyStudents) can be another
 * household's child: never theirs to hear about.
 */
async function queueFamilyUpdate(client, { state, people, studentIds, changes, byOffice, actorId }) {
  if (!changes.length) return 0;
  const seen = new Set();
  const rows = [];
  const actionId = crypto.randomUUID();
  const firstNames = (ids) => joinNames(ids.map((id) => people.students.get(id)?.firstName).filter(Boolean));
  for (const id of unique(studentIds)) {
    if (!people.students.has(id)) continue;
    for (const g of people.students.get(id).guardians) {
      if (!g.userId || !g.email || seen.has(g.userId)) continue;
      seen.add(g.userId);
      const own = childrenOf(people, g.userId);
      const theirs = changes
        .filter((c) => c.studentIds.some((x) => own.has(x)))
        .map((c) => ({ ...c, studentIds: c.studentIds.filter((x) => own.has(x)), studentNames: firstNames(c.studentIds.filter((x) => own.has(x))) }));
      if (!theirs.length) continue;
      rows.push({
        kind: FAMILY_UPDATE,
        school: state.event.school,
        recipientEmail: g.email,
        recipientUserId: g.userId,
        subjectType: 'ptm_event',
        subjectId: state.event.event_id,
        studentId: id,
        dedupeKey: `update:${actionId}`,
        coalesceKey: `ptm:${state.event.event_id}`,
        payload: { eventId: state.event.event_id, byOffice: Boolean(byOffice), changes: theirs },
        priority: 4,
        delaySeconds: byOffice ? OFFICE_HOLD_SECONDS : PARENT_HOLD_SECONDS,
        createdBy: actorId,
      });
    }
  }
  return outbox.enqueue(client, rows);
}

/** "Adam & Lina Haddad" when the children share a last name, else "Adam Haddad & Sara Nasser". */
function fullNames(people, ids) {
  const kids = ids.map((id) => people.students.get(id)).filter(Boolean);
  const last = kids[0]?.lastName;
  // Everything before the last name: '' for a one-word name, which is then named whole.
  const given = kids.map((s) => s.name.trim().split(/\s+/).slice(0, -1).join(' '));
  const shared = kids.length > 1 && kids.every((s, i) => s.lastName === last && given[i]);
  return shared ? `${joinNames(given)} ${last}` : joinNames(kids.map((s) => s.name)) || 'A family';
}

/**
 * Queue the update email to each teacher these changes are about, each with
 * only their own meetings, unless they made the change themself (an admin
 * who also teaches). Each change also names the family in full: a cancelled
 * booking, or a deleted event, is gone by the time the email is built.
 */
async function queueTeacherUpdate(client, { state, people, changes, byOffice, actorId }) {
  if (!state.event.email_teacher_updates) return 0;
  const actionId = crypto.randomUUID();
  const rows = unique(changes.map((c) => c.teacherId))
    .map((id) => people.teachers.get(id))
    .filter((t) => t?.email && t.id !== actorId)
    .map((t) => ({
      kind: TEACHER_UPDATE,
      school: state.event.school,
      recipientEmail: t.email,
      recipientUserId: t.id,
      subjectType: 'ptm_event',
      subjectId: state.event.event_id,
      dedupeKey: `update:${actionId}`,
      coalesceKey: `ptm:${state.event.event_id}`,
      payload: {
        eventId: state.event.event_id,
        changes: changes.filter((c) => c.teacherId === t.id)
          .map((c) => ({ ...c, fullNames: fullNames(people, c.studentIds), guardianNames: S.guardianNames(people, c.studentIds) })),
      },
      priority: 4,
      delaySeconds: byOffice ? OFFICE_HOLD_SECONDS : TEACHER_PARENT_HOLD_SECONDS,
      createdBy: actorId,
    }));
  return outbox.enqueue(client, rows);
}

async function insertBooking(client, state, { teacherId, day, slot, studentIds, actor, how }) {
  const { rows: [row] } = await client.query(q.insertBooking, [
    state.event.event_id, day.day_id, teacherId, slot.start, slot.end, actor.userId, actor.kind === 'office', how.mode, how.phone,
  ]);
  if (!row) throw new MeetingError(409, 'TIME_TAKEN', 'Someone just booked that time. Please pick another.');
  const { rows: added } = await client.query(q.insertBookingStudents, [row.booking_id, state.event.event_id, teacherId, studentIds]);
  if (added.length !== studentIds.length) throw new MeetingError(409, 'ALREADY_BOOKED', 'Already booked with this teacher');
  return {
    booking_id: row.booking_id, event_id: state.event.event_id, day_id: day.day_id, teacher_id: teacherId,
    start_min: slot.start, end_min: slot.end, student_ids: studentIds, sequence: 0, mode: how.mode, phone: how.phone,
    booked_by: actor.userId, updated_at: new Date(),
  };
}

const actorFor = (people, user, kind) => ({
  kind, userId: user.userId, childIds: kind === 'parent' ? childrenOf(people, user.userId) : new Set(),
});

/**
 * Book one or more meetings at once (Plan my visit books several): all or
 * nothing. items: [{ teacherId, dayId, startMin, studentIds, mode?, phone? }].
 * @returns {Promise<string[]>} the new booking ids
 */
async function book({ school, eventId, user, kind, items, now = new Date() }) {
  if (!Array.isArray(items) || !items.length || items.length > 30) {
    throw new MeetingError(400, 'NO_MEETINGS', 'Choose at least one meeting');
  }
  return withEvent(school, eventId, async ({ client, state, people }) => {
    const actor = actorFor(people, user, kind);
    const made = [];
    for (const item of items) {
      const how = howOf(item, state.event, actor);
      const { day, slot, studentIds } = checkTime({ state, people, actor, item, now, extra: made });
      made.push(await insertBooking(client, state, { teacherId: item.teacherId, day, slot, studentIds, actor, how }));
    }
    const update = {
      state, people, changes: made.map((b) => changeOf(state, people, 'booked', b)), byOffice: kind === 'office', actorId: user.userId,
    };
    await queueFamilyUpdate(client, { ...update, studentIds: made.flatMap((b) => b.student_ids) });
    await queueTeacherUpdate(client, update);
    return made.map((b) => b.booking_id);
  });
}

function bookingFor(state, actor, bookingId) {
  const booking = state.bookings.find((b) => b.booking_id === bookingId);
  if (!booking) throw new MeetingError(404, 'BOOKING_NOT_FOUND', 'That meeting was not found');
  if (actor.kind === 'parent' && !booking.student_ids.some((id) => actor.childIds.has(id))) {
    throw new MeetingError(404, 'BOOKING_NOT_FOUND', 'That meeting was not found');
  }
  return booking;
}

function checkParentCanChange(state, actor, booking, now) {
  if (actor.kind !== 'parent') return;
  const day = state.days.find((d) => d.day_id === booking.day_id);
  if (now >= cutoffAt(state.event, day)) {
    throw new MeetingError(409, 'PAST_CUTOFF', `Changes for ${weekday(day.day_date)} closed ${instantLabel(cutoffAt(state.event, day))}. Please contact the school.`);
  }
}

/**
 * Change a meeting: another of the same teacher's times, and/or in person ↔
 * a phone call (or a new number). Anything left out stays as it is.
 */
async function move({ school, eventId, user, kind, bookingId, dayId, startMin, mode, phone, now = new Date() }) {
  return withEvent(school, eventId, async ({ client, state, people }) => {
    const actor = actorFor(people, user, kind);
    const booking = bookingFor(state, actor, bookingId);
    checkParentCanChange(state, actor, booking, now);
    const how = howOf({ mode, phone }, state.event, actor, booking);
    const toDay = dayId ?? booking.day_id;
    const toStart = startMin ?? booking.start_min;
    const sameTime = booking.day_id === toDay && booking.start_min === toStart;
    const sameHow = how.mode === (booking.mode || 'in_person') && how.phone === (booking.phone || null);
    if (sameTime && sameHow) return bookingId;
    const { day, slot } = sameTime
      ? { day: state.days.find((d) => d.day_id === booking.day_id), slot: { start: booking.start_min, end: booking.end_min } }
      : checkTime({
        state, people, actor, now, exceptBookingId: bookingId,
        item: { teacherId: booking.teacher_id, dayId: toDay, startMin: toStart, studentIds: booking.student_ids },
      });
    await client.query(q.moveBooking, [bookingId, day.day_id, slot.start, slot.end, how.mode, how.phone]);
    const moved = {
      ...booking, day_id: day.day_id, start_min: slot.start, end_min: slot.end, mode: how.mode, phone: how.phone, sequence: booking.sequence + 1,
    };
    const update = {
      state, people, changes: [changeOf(state, people, 'moved', moved, { from: booking })], byOffice: kind === 'office', actorId: user.userId,
    };
    await queueFamilyUpdate(client, { ...update, studentIds: booking.student_ids });
    await queueTeacherUpdate(client, update);
    return bookingId;
  });
}

/** Cancel a meeting; the family is emailed. */
async function cancel({ school, eventId, user, kind, bookingId, now = new Date() }) {
  return withEvent(school, eventId, async ({ client, state, people }) => {
    const actor = actorFor(people, user, kind);
    const booking = bookingFor(state, actor, bookingId);
    checkParentCanChange(state, actor, booking, now);
    await client.query(q.deleteBooking, [bookingId]);
    state.bookings = state.bookings.filter((b) => b.booking_id !== bookingId);
    const update = {
      state, people, changes: [changeOf(state, people, 'cancelled', booking)], byOffice: kind === 'office', actorId: user.userId,
    };
    await queueFamilyUpdate(client, { ...update, studentIds: booking.student_ids });
    await queueTeacherUpdate(client, update);
    return bookingId;
  });
}

module.exports = {
  MeetingError, FAMILY_UPDATE, TEACHER_UPDATE, withEvent, checkTime, changeOf, queueFamilyUpdate, queueTeacherUpdate, childrenOf,
  book, move, cancel, joinNames, cleanPhone, howOf,
};
