// services/assistant/tools/staff/schedule.js
//
// The school's published timetable, as My Schedule and School Schedule show
// it: the person's own day or week (/my-schedule), or another teacher's or a
// grade's (/school-schedule, which every staff member may read). A day the
// school calendar marks closed is said instead of the timetable. Names and
// times only: never an id. A lesson for several classes at once is one row
// naming them all ("Grade 1 and Grade 2"), except in a grade's own timetable,
// where it is that grade's.

const { defineTool } = require('../registry');
const { ToolError } = require('../../errors');
const { gradeKey } = require('./classes');
const { dayLabel, rangeLabel } = require('../shape/format');
const { listText } = require('../../../timetable/templates');

const STAFF = ['ADMIN', 'TEACHER'];
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
// Words people put before a teacher's name; the timetable may or may not carry them.
const SALUTATIONS = new Set(['ms', 'mr', 'mrs', 'miss', 'mx', 'dr', 'sister', 'sr', 'brother', 'br', 'teacher', 'ustadh', 'ustadha', 'ustaz', 'ustaza', 'sheikh', 'shaykh']);
const MAX_ROWS_SHOWN = 40;

/** 510 -> "8:30 AM". */
function clock(minutes) {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
const span = (start, end) => `${clock(start)} – ${clock(end)}`;

const at = (iso) => new Date(`${iso}T12:00:00Z`);
const isoOf = (d) => d.toISOString().slice(0, 10);
/** Monday = 1 … Sunday = 7. */
const isoDow = (iso) => (at(iso).getUTCDay() === 0 ? 7 : at(iso).getUTCDay());
const plusDays = (iso, n) => {
  const d = at(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return isoOf(d);
};

/** The date a weekday falls on next, counting today. */
const nextDateOf = (weekday, today) => plusDays(today, ((WEEKDAYS.indexOf(weekday) + 1) - isoDow(today) + 7) % 7);

/** Monday to Friday of this school week; from Saturday on, next week's. */
function schoolWeek(today) {
  const dow = isoDow(today);
  const monday = dow >= 6 ? plusDays(today, 8 - dow) : plusDays(today, 1 - dow);
  return [0, 1, 2, 3, 4].map((n) => plusDays(monday, n));
}

/** The closed days (and what closes them) among the given dates; nothing when the calendar can't be read. */
async function closuresOn(ctx, dates) {
  try {
    const { data } = await ctx.read('schoolCalendar', { query: { from: dates[0], to: dates[dates.length - 1] } });
    const closed = new Map();
    for (const e of data || []) {
      if (!e.isSchoolClosed) continue;
      const from = String(e.startDate).slice(0, 10);
      const to = String(e.endDate || e.startDate).slice(0, 10);
      for (const date of dates) if (date >= from && date <= to && !closed.has(date)) closed.set(date, e.title);
    }
    return closed;
  } catch {
    return new Map();
  }
}

// The school's timetable lists a combined lesson under each of its classes:
// one row per lesson instead, named for all of them.
function oneRowPerLesson(sessions) {
  const seen = new Set();
  const out = [];
  for (const s of sessions) {
    const key = s.lessonId || s.sessionId;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    const names = Array.isArray(s.classGroupNames) && s.classGroupNames.length ? s.classGroupNames : [s.classGroupName];
    out.push({ ...s, classGroupName: listText(names.filter(Boolean)) || s.classGroupName });
  }
  return out;
}

const nameWords = (value) => String(value || '').toLowerCase().replace(/[.,]/g, ' ').split(/\s+/).filter((w) => w && !SALUTATIONS.has(w));

defineTool({
  name: 'get_schedule',
  doing: 'Reading the timetable',
  description:
    'The school\'s published timetable for one day or the coming school week: each class with its time, subject, grade or group and room. With no teacher and no group it is the person\'s own schedule ("my Monday", "what do I have tomorrow"). teacher reads another staff member\'s; group reads a grade\'s or class group\'s ("Grade 3", "JK"), with its breaks. Work the weekday out from today\'s date. A day the school is closed says so.',
  parameters: {
    type: 'object',
    properties: {
      day: { type: 'string', enum: [...WEEKDAYS, 'week'], description: 'The weekday asked about (its next date, counting today), or "week" for the school week.' },
      teacher: { type: ['string', 'null'], description: 'Another staff member\'s name as the person wrote it, or null.' },
      group: { type: ['string', 'null'], description: 'A grade or class group ("Grade 3", "JK"), or null.' },
    },
    required: ['day', 'teacher', 'group'],
    additionalProperties: false,
  },
  views: STAFF,
  handler: async (args, ctx) => {
    const own = !args.teacher && !args.group;
    const { data } = await ctx.read(own ? 'mySchedule' : 'schoolSchedule');
    if (!data || !data.schedule) {
      return { summary: 'No published timetable', forModel: { classes: [], note: 'The school has not published a timetable in the Schedule Planner yet, so there is no schedule to read. Say so.' } };
    }
    let sessions = data.sessions || [];
    let whose = 'Your schedule';
    let groupIds = null;

    if (args.teacher) {
      const words = nameWords(args.teacher);
      if (words.length === 0) throw new ToolError('INVALID_ARGUMENTS', 'Give the teacher\'s name.');
      const teachers = [...new Set(sessions.map((s) => s.teacherName))].sort((a, b) => a.localeCompare(b));
      const matched = teachers.filter((t) => words.every((w) => nameWords(t).some((n) => n.startsWith(w))));
      if (matched.length !== 1) {
        return {
          summary: matched.length === 0 ? 'No teacher by that name' : `${matched.length} teachers match`,
          forModel: matched.length === 0
            ? { classes: [], teachers, note: `No teacher by that name in the timetable. These are the teachers in it: if one is clearly who they meant, use that name; otherwise ask.` }
            : { classes: [], teachers: matched, note: 'More than one teacher matches. Ask which one they mean, by name.' },
        };
      }
      sessions = sessions.filter((s) => s.teacherName === matched[0]);
      whose = matched[0];
    }
    if (args.group) {
      const want = String(args.group).trim();
      const groups = [...new Set((data.sessions || []).map((s) => s.classGroupName))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      let named = groups.filter((g) => gradeKey(g) === gradeKey(want));
      if (named.length === 0) named = groups.filter((g) => g.toLowerCase().includes(want.toLowerCase()));
      if (named.length === 0) {
        return { summary: 'No group by that name', forModel: { classes: [], groups, note: 'No grade or group by that name in the timetable. These are the ones in it: use the one they meant, or ask.' } };
      }
      sessions = sessions.filter((s) => named.includes(s.classGroupName));
      groupIds = new Set(sessions.map((s) => s.classGroupId).filter(Boolean));
      whose = args.teacher ? `${whose} · ${named.join(', ')}` : named.join(', ');
    }

    // After the group filter: a grade's timetable keeps the grade's own row.
    if (!args.group) sessions = oneRowPerLesson(sessions);

    const showTeacher = !own && !args.teacher;
    const classesOn = (dow) => sessions
      .filter((s) => s.dayOfWeek === dow)
      .sort((a, b) => a.startMin - b.startMin || a.classGroupName.localeCompare(b.classGroupName))
      .map((s) => ({
        time: span(s.startMin, s.endMin),
        subject: s.courseName,
        group: s.classGroupName,
        ...(showTeacher && { teacher: s.teacherName }),
        ...(s.roomName && { room: s.roomName }),
      }));
    // A group's breaks: those for every group, or for one of its groups.
    const breaksOn = (dow) => (groupIds === null ? [] : (data.fixedBlocks || [])
      .filter((b) => b.dayOfWeek === dow && ((b.classGroupIds || []).length === 0 || b.classGroupIds.some((id) => groupIds.has(id))))
      .sort((a, b) => a.startMin - b.startMin)
      .map((b) => ({ time: span(b.startMin, b.endMin), label: b.label })));

    const dates = args.day === 'week' ? schoolWeek(ctx.today) : [nextDateOf(args.day, ctx.today)];
    const closed = await closuresOn(ctx, dates);
    const days = dates.map((date) => {
      const dow = isoDow(date);
      const shut = closed.get(date) || null;
      return {
        day: `${DAY_NAMES[dow - 1]}, ${dayLabel(date, ctx.today).replace(/^\w+, /, '')}`,
        date,
        ...(shut && { closed: shut }),
        classes: shut ? [] : classesOn(dow),
        ...(groupIds !== null && !shut && { breaks: breaksOn(dow) }),
      };
    });

    const columns = [
      ...(args.day === 'week' ? [{ key: 'day', label: 'Day' }] : []),
      { key: 'time', label: 'Time' },
      { key: 'class', label: 'Class' },
      ...(showTeacher ? [{ key: 'teacher', label: 'Teacher' }] : []),
      { key: 'room', label: 'Room' },
    ];
    const rows = days.flatMap((d) => d.classes.map((c) => ({
      ...(args.day === 'week' && { day: d.day.split(',')[0] }),
      time: c.time,
      class: `${c.subject} · ${c.group}`,
      ...(showTeacher && { teacher: c.teacher }),
      room: c.room || '—',
    })));
    const anyRoom = rows.some((r) => r.room !== '—');
    const shownColumns = anyRoom ? columns : columns.filter((c) => c.key !== 'room');
    const shownRows = anyRoom ? rows : rows.map(({ room, ...rest }) => rest);
    const nobody = own && sessions.length === 0
      ? 'This person has no classes in the published timetable. If they should, an administrator links their name to their account in the Schedule Planner (Teachers). Say so.'
      : null;
    const when = args.day === 'week' ? rangeLabel(dates[0], dates[dates.length - 1], ctx.today) : dayLabel(dates[0], ctx.today);
    const count = rows.length;

    return {
      summary: days.length === 1 && days[0].closed ? `${days[0].closed}: no school` : `${count} ${count === 1 ? 'class' : 'classes'} · ${when}`,
      forModel: {
        whose,
        timetable: data.schedule.name,
        ...(days.length === 1 ? days[0] : { days }),
        ...(nobody && { note: nobody }),
        howToSay: 'Give the times and classes plainly, in order. Mention a closed day, and gaps or breaks only when they help.',
      },
      card: count > 0
        ? { type: 'table', title: `${whose} · ${when}`, subtitle: data.schedule.name, tier: 'read', columns: shownColumns, rows: shownRows.slice(0, MAX_ROWS_SHOWN) }
        : null,
    };
  },
});
