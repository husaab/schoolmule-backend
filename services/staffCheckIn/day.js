// services/staffCheckIn/day.js
//
// One person's day from its check-in events: where they are now, when they
// came in and left, how long they were at school, how late, and every tap
// with what became of it. The person's own card, the office's board and the
// export all read a day through summarizeDay, so they can never disagree.
//
// Office fixes never change a row. A fix is a new row that either adds a
// missed tap, replaces one (corrects_event_id: its own time and action
// count instead), or removes one (voids). Refused taps never count. Pure.

const { minuteOf } = require('./clock');

/**
 * @param events  the day's rows, any order: { id, action, outcome, network,
 *                occurredAt, source, correctsEventId, voids, recordedByName, note }
 * @param opts    { expectedMinute (or null), now (Date), isToday }
 */
function summarizeDay(events, { expectedMinute = null, now = new Date(), isToday = false } = {}) {
  const sorted = [...events].sort((a, b) => new Date(a.occurredAt) - new Date(b.occurredAt));
  const replacedBy = new Map();
  for (const e of sorted) if (e.correctsEventId) replacedBy.set(e.correctsEventId, e);

  const counted = sorted.filter((e) => e.outcome === 'accepted' && !e.voids && !replacedBy.has(e.id));

  // Walk the counted taps: time at school is every in → out stretch.
  let since = null;
  let minutes = 0;
  for (const e of counted) {
    const at = new Date(e.occurredAt);
    if (e.action === 'in' && since === null) since = at;
    else if (e.action === 'out' && since !== null) {
      minutes += (at - since) / 60000;
      since = null;
    }
  }
  const last = counted.at(-1) ?? null;
  const status = last ? last.action : 'none';
  const openIn = status === 'in';
  if (openIn && isToday && since) minutes += Math.max(0, (now - since) / 60000);

  const firstIn = counted.find((e) => e.action === 'in') ?? null;
  const lastOut = status === 'out' ? last : null;
  const lateBy = firstIn && expectedMinute !== null ? minuteOf(firstIn.occurredAt) - expectedMinute : null;

  const taps = sorted
    .filter((e) => !e.voids)
    .map((e) => {
      const fix = replacedBy.get(e.id);
      let state = 'counted';
      if (e.outcome === 'refused') state = 'refused';
      else if (fix?.voids) state = 'removed';
      else if (fix) state = 'replaced';
      return {
        id: e.id,
        action: e.action,
        at: new Date(e.occurredAt).toISOString(),
        state,
        network: e.network,
        source: e.source,
        note: e.note ?? null,
        // An office row: who made it and why.
        office: e.source === 'office' ? { by: e.recordedByName ?? null, reason: e.note, replaces: e.correctsEventId ?? null } : null,
        // What happened to it, when the office changed or removed it.
        fixedBy: fix ? { by: fix.recordedByName ?? null, reason: fix.note, removed: !!fix.voids } : null,
      };
    });

  return {
    status,
    openIn,
    checkedInAt: firstIn ? new Date(firstIn.occurredAt).toISOString() : null,
    checkedOutAt: lastOut ? new Date(lastOut.occurredAt).toISOString() : null,
    // Whole minutes; none until they've checked in. An open day in the past
    // (no check-out) counts only its closed stretches.
    minutesAtSchool: firstIn ? Math.round(minutes) : null,
    missingCheckOut: openIn && !isToday,
    minutesLate: lateBy === null ? null : Math.max(0, lateBy),
    refusedCount: sorted.filter((e) => e.outcome === 'refused').length,
    corrected: sorted.some((e) => e.source === 'office'),
    absentNote: status === 'absent' ? last.note ?? null : null,
    taps,
  };
}

/** What the day means for pay (teacher_attendance): PRESENT once they came in, ABSENT, or null (leave it). */
function payStatusFor(summary) {
  if (summary.checkedInAt) return 'PRESENT';
  if (summary.status === 'absent') return 'ABSENT';
  return null;
}

/** The button a person sees: check out while in, otherwise check in. */
const nextAction = (summary) => (summary.status === 'in' ? 'out' : 'in');

/** Absent is only for a day they haven't come in. */
const canMarkAbsent = (summary) => !summary.checkedInAt;

/** Why a tap can't be taken in this state ({ code, message }), or null. */
function tapConflict(summary, action) {
  if (action === 'in' && summary.status === 'in') {
    return { code: 'ALREADY_IN', message: "You're already checked in." };
  }
  if (action === 'out' && summary.status !== 'in') {
    return { code: 'NOT_IN', message: "You're not checked in." };
  }
  if (action === 'absent' && !canMarkAbsent(summary)) {
    return { code: 'ALREADY_IN', message: "You've checked in today. Check out when you leave instead." };
  }
  return null;
}

module.exports = { summarizeDay, payStatusFor, nextAction, canMarkAbsent, tapConflict };
