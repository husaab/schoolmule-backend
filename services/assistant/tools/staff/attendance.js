// services/assistant/tools/staff/attendance.js
//
// "Who was absent this week?": a class's marks, or the school's daily
// attendance, over a period, read through the attendance range routes with
// the person's own token (class attendance for the classes they may open,
// daily attendance with attendance.daily). Names and refs only.

const { defineTool } = require('../registry');
const { ToolError } = require('../../errors');
const { dailyRoster, WHO } = require('./dailyRoster');
const { dayLabel, rangeLabel } = require('../shape/format');

const STAFF = ['ADMIN', 'TEACHER'];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const PERIODS = ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'custom'];
const MAX_ROWS_SHOWN = 40;
// Up to about a few grades, every student is listed with their mark; past it
// (a whole school), only those not marked Present, so the answer stays well
// under the size cap and the model still sees everyone who needs a mention.
const LIST_EVERYONE_UP_TO = 120;

const at = (day) => new Date(`${day}T12:00:00Z`);
const iso = (date) => date.toISOString().slice(0, 10);
const shift = (day, n) => { const d = at(day); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

/** The first and last day of a period, from today (the school's own date). A week starts on Monday. */
function periodOf(period, today, from, to) {
  const weekday = (at(today).getUTCDay() + 6) % 7; // Monday 0
  if (period === 'today') return { from: today, to: today, label: 'today' };
  if (period === 'yesterday') { const y = shift(today, -1); return { from: y, to: y, label: 'yesterday' }; }
  if (period === 'this_week') return { from: shift(today, -weekday), to: today, label: 'this week' };
  if (period === 'last_week') { const monday = shift(today, -weekday - 7); return { from: monday, to: shift(monday, 6), label: 'last week' }; }
  if (period === 'this_month') return { from: `${today.slice(0, 7)}-01`, to: today, label: 'this month' };
  if (period === 'last_month') {
    const first = at(`${today.slice(0, 7)}-01`);
    first.setUTCMonth(first.getUTCMonth() - 1);
    const start = iso(first);
    return { from: start, to: shift(`${today.slice(0, 7)}-01`, -1), label: 'last month' };
  }
  const real = (d) => typeof d === 'string' && ISO_DAY.test(d) && !Number.isNaN(at(d).getTime());
  if (!real(from) || !real(to)) throw new ToolError('INVALID_ARGUMENTS', 'For a custom period give from and to as days written YYYY-MM-DD.');
  if (from > to) throw new ToolError('INVALID_ARGUMENTS', 'from must not be after to.');
  if (to > today) return periodOf('custom', today, from, today);
  return { from, to, label: from === to ? `on ${dayLabel(from, today)}` : rangeLabel(from, to, today) };
}

defineTool({
  name: 'get_attendance_summary',
  doing: 'Reading attendance',
  description:
    'Who was absent or late over a period: one class\'s attendance, or (class null) the school\'s daily attendance. Use it for "who was absent this week", "how many times was Yusuf late this month" or "absences last week in Math". Periods: today, yesterday, this_week (Monday to today), last_week, this_month, last_month, or custom with from and to (YYYY-MM-DD, up to 92 days).',
  parameters: {
    type: 'object',
    properties: {
      class: { type: ['string', 'null'], description: 'A class ref, or null for the school\'s daily attendance.' },
      period: { type: 'string', enum: PERIODS },
      from: { type: ['string', 'null'], description: 'First day for a custom period (YYYY-MM-DD), else null.' },
      to: { type: ['string', 'null'], description: 'Last day for a custom period (YYYY-MM-DD), else null.' },
    },
    required: ['class', 'period', 'from', 'to'],
    additionalProperties: false,
  },
  views: STAFF,
  handler: async (args, ctx) => {
    const range = periodOf(args.period, ctx.today, args.from, args.to);
    const cls = args.class ? ctx.refs.resolve(args.class, 'class') : null;
    const query = { from: range.from, to: range.to };

    // Every mark, and who each student is.
    let marks;
    const people = new Map();
    let rollKnown = true; // whether `people` is everyone who should have a mark, not only those who have one
    if (cls) {
      const [{ data: roster }, { data }] = await Promise.all([
        ctx.read('classStudents', { params: { classId: cls.id } }),
        ctx.read('classAttendanceRange', { params: { classId: cls.id }, query }),
      ]);
      for (const s of roster || []) people.set(s.studentId, { name: s.name, grade: s.grade ?? null });
      marks = data || [];
    } else {
      // The school's students too, so "nobody was absent" can be told apart from "hardly anyone was marked".
      const [{ data }, roll] = await Promise.all([
        ctx.read('generalAttendanceRange', { query }),
        dailyRoster(ctx, { scope: 'school', grade: null }).catch(() => null),
      ]);
      marks = data || [];
      rollKnown = Boolean(roll);
      for (const s of (roll && roll.students) || []) people.set(s.id, { name: s.name, grade: s.grade ?? null });
      for (const m of marks) if (!people.has(m.studentId)) people.set(m.studentId, { name: m.name, grade: m.grade ?? null });
    }

    const tally = new Map();
    const days = new Set();
    const markedOn = new Map(); // day -> how many students have a mark that day
    for (const m of marks) {
      if (!people.has(m.studentId)) continue; // no longer on the roster
      days.add(m.date);
      markedOn.set(m.date, (markedOn.get(m.date) || 0) + 1);
      const t = tally.get(m.studentId) || { absent: 0, late: 0, excused: 0, present: 0, absentOn: [], lateOn: [] };
      if (m.status === 'ABSENT') { t.absent += 1; t.absentOn.push(m.date); }
      else if (m.status === 'LATE') { t.late += 1; t.lateOn.push(m.date); }
      else if (m.status === 'EXCUSED') t.excused += 1;
      else if (m.status === 'PRESENT') t.present += 1;
      tally.set(m.studentId, t);
    }
    const flagged = [...tally.entries()]
      .filter(([, t]) => t.absent > 0 || t.late > 0)
      .map(([id, t]) => ({ id, ...people.get(id), ...t }))
      .sort((a, b) => b.absent - a.absent || b.late - a.late || a.name.localeCompare(b.name));
    const students = flagged.map((s) => ({
      ref: ctx.refs.mint('student', s.id, s.name),
      name: s.name,
      ...(cls ? {} : { grade: s.grade }),
      absent: s.absent,
      late: s.late,
      excused: s.excused,
      absentOn: s.absentOn,
      lateOn: s.lateOn,
    }));
    const scope = cls ? cls.label : 'Daily attendance';
    const span = rangeLabel(range.from, range.to, ctx.today);
    const onRoll = people.size;
    const perDay = [...days].sort().map((date) => ({ date, marked: markedOn.get(date) || 0 }));
    const partDays = rollKnown ? perDay.filter((d) => d.marked < onRoll) : [];
    const coverage = !rollKnown
      ? 'The school\'s student list could not be read, so how many students were not marked is unknown: do not say everyone was marked or present.'
      : partDays.length === 0
      ? `Every one of the ${onRoll} students was marked on each day taken.`
      : `Not everyone was marked: ${partDays.map((d) => `${d.date}: ${d.marked} of ${onRoll} marked`).join('; ')}. Say how many were marked. Do not say everyone was present or that attendance is done; students not marked are unknown, not present.`;
    return {
      summary: days.size === 0
        ? `No attendance taken ${range.label}`
        : `${students.filter((s) => s.absent > 0).length} absent, ${students.filter((s) => s.late > 0).length} late ${range.label}${partDays.length ? ` (not everyone marked)` : ''}`,
      forModel: {
        scope,
        from: range.from,
        to: range.to,
        studentsOnRoll: rollKnown ? onRoll : null,
        daysTaken: perDay,
        students,
        note: days.size === 0
          ? 'No attendance was taken on those days: say so, do not say everyone was present.'
          : `Students not listed had no absence or lateness on the days taken. ${coverage}`,
      },
      card: students.length
        ? {
            type: 'table',
            title: `${scope} · ${range.label}`,
            subtitle: `${span} · ${days.size} ${days.size === 1 ? 'day' : 'days'} taken`,
            tier: 'read',
            columns: [
              { key: 'name', label: 'Student' },
              { key: 'absent', label: 'Absent', align: 'right' },
              { key: 'late', label: 'Late', align: 'right' },
            ],
            rows: students.slice(0, MAX_ROWS_SHOWN).map((s) => ({ name: s.name, absent: s.absent, late: s.late })),
          }
        : null,
    };
  },
});

const STATUS_LABEL = { PRESENT: 'Present', LATE: 'Late', ABSENT: 'Absent', EXCUSED: 'Excused' };

defineTool({
  name: 'get_daily_attendance',
  doing: 'Reading daily attendance',
  description:
    'The school\'s daily (general) attendance for one day, the attendance taken once a day by grade on the General Attendance page: each student\'s mark, and who is not marked yet. For this person\'s homeroom, one grade or the whole school. Use it for "who is unmarked today" or before preparing daily attendance.',
  parameters: {
    type: 'object',
    properties: {
      date: { type: 'string', description: '"today" or a day written YYYY-MM-DD.' },
      who: WHO,
      grade: { type: ['string', 'null'], description: 'The grade when who is "grade", else null.' },
    },
    required: ['date', 'who', 'grade'],
    additionalProperties: false,
  },
  views: STAFF,
  handler: async (args, ctx) => {
    const date = args.date === 'today' ? ctx.today : args.date;
    if (!ISO_DAY.test(date)) throw new ToolError('INVALID_ARGUMENTS', 'date must be "today" or a day written YYYY-MM-DD.');
    const [{ students, label }, { data }] = await Promise.all([
      dailyRoster(ctx, { scope: args.who, grade: args.grade }),
      ctx.read('generalAttendance', { query: { date } }),
    ]);
    const marks = new Map((data || []).map((m) => [m.studentId, m.status]));
    const oneGrade = args.who !== 'school';
    const rows = students.map((s) => ({ ref: ctx.refs.mint('student', s.id, s.name), name: s.name, ...(oneGrade ? {} : { grade: s.grade }), mark: STATUS_LABEL[marks.get(s.id)] || 'unmarked' }));
    const counts = {};
    for (const r of rows) counts[r.mark] = (counts[r.mark] || 0) + 1;
    // A whole school is too many to list: everyone who isn't Present, and the count of those who are.
    const listed = rows.length > LIST_EVERYONE_UP_TO ? rows.filter((r) => r.mark !== 'Present') : rows;
    return {
      summary: `${label}: ${counts.unmarked || 0} unmarked of ${rows.length}`,
      forModel: {
        attendance: 'daily',
        scope: label,
        date,
        counts,
        students: listed,
        ...(listed.length < rows.length && { note: `The ${rows.length - listed.length} students marked Present are not listed. Use find_student for one of them.` }),
      },
    };
  },
});

module.exports = { periodOf };
