// services/assistant/tools/staff/classes.js
//
// Read tools about classes: the list, a roster, a day's attendance and the
// gradebook. Each builds its answer from an allowlist of fields: a name and
// a ref, never an id, an education number or a contact detail (the roster
// route returns all of those; none of them is copied out here).

const { defineTool } = require('../registry');
const { ToolError } = require('../../errors');
const { dayLabel } = require('../shape/format');
const { currentTermOrNull, termsNow } = require('./term');

const STAFF = ['ADMIN', 'TEACHER'];
const REF = { type: 'string', description: 'A ref from an earlier tool result, such as "c1".' };

const classLabel = (c) => `${c.subject} · Grade ${c.grade}`;
const STATUS_LABEL = { PRESENT: 'Present', ABSENT: 'Absent', LATE: 'Late', EXCUSED: 'Excused' };
// Where a student's Classwork submission stands, as the gradebook shows it (the grid overlay).
const WORK_LABEL = { turned_in: 'turned in, not graded yet', draft: 'graded, not published yet', missing_derived: 'past due, not turned in' };
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A calendar day from what the model sent: 'today', or YYYY-MM-DD that is a real date. */
function dayFrom(value, today) {
  if (value === 'today') return today;
  if (!ISO_DAY.test(value) || Number.isNaN(Date.parse(`${value}T12:00:00Z`))) {
    throw new ToolError('INVALID_ARGUMENTS', 'date must be "today" or a day written YYYY-MM-DD.');
  }
  return value;
}

/** The class's students as { ref, name } in name order, minting a ref for each. */
async function rosterOf(ctx, classId) {
  const { data } = await ctx.read('classStudents', { params: { classId } });
  return (data || [])
    .map((s) => ({ id: s.studentId, name: s.name }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => ({ id: s.id, ref: ctx.refs.mint('student', s.id, s.name), name: s.name }));
}

/** Whether this person teaches the class (its teacher, or a co-teacher). */
const teaches = (c, userId) => c.teacherId === userId || (c.additionalTeachers || []).some((t) => t.teacherId === userId);
/** "Grade 6", "grade 6", "6" and "SK" all name the same grade. */
const gradeKey = (value) => String(value ?? '').trim().replace(/^grade\s+/i, '').toUpperCase();

defineTool({
  name: 'list_classes',
  doing: 'Looking up classes',
  description:
    'Find classes and get a ref for each to use in other tools. scope "mine" lists the classes this person teaches (what "my classes" or "the classes I teach" means); "all" searches every class they can open. Narrow with grade and subject when the person names a class ("Grade 6 Math": grade "6", subject "Math"). Each class says its teacher, and whether it is theirs; when classes from several terms are listed, each says its term and whether it is this term\'s. You do not need it for the class the person is looking at (that one\'s ref is given to you), nor to rank students or subjects (get_top_students and get_subject_averages read every class themselves).',
  parameters: {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['mine', 'all'], description: '"mine": only the classes they teach. "all": every class they can open.' },
      grade: { type: ['string', 'null'], description: 'Only this grade ("6", "JK", "SK"), or null.' },
      subject: { type: ['string', 'null'], description: 'Only classes whose subject contains this ("Math"), or null.' },
    },
    required: ['scope', 'grade', 'subject'],
    additionalProperties: false,
  },
  views: STAFF,
  handler: async (args, ctx) => {
    const { data } = await ctx.read('classes');
    const grade = args.grade ? gradeKey(args.grade) : null;
    const subject = args.subject ? String(args.subject).trim().toLowerCase() : null;
    const found = (data || [])
      .filter((c) => !c.archivedAt)
      .map((c) => ({ c, mine: teaches(c, ctx.user.userId) }))
      .filter(({ c, mine }) => (args.scope === 'all' || mine)
        && (!grade || gradeKey(c.grade) === grade)
        && (!subject || String(c.subject || '').toLowerCase().includes(subject)));
    // The term is said only when two terms' classes would read the same; then
    // the one in this term is marked, since that is the one people mean.
    const terms = new Set(found.map(({ c }) => c.termName || null));
    const term = terms.size > 1 ? await currentTermOrNull(ctx) : null;
    const isThisTerm = (c) => termsNow(term).some((t) => t.id === c.termId);
    // The person's own classes first, so a long list still leads with them; this term's before another's.
    found.sort((a, b) => Number(b.mine) - Number(a.mine) || classLabel(a.c).localeCompare(classLabel(b.c)) || Number(isThisTerm(b.c)) - Number(isThisTerm(a.c)));
    const classes = found.map(({ c, mine }) => ({
      ref: ctx.refs.mint('class', c.classId, classLabel(c)),
      name: classLabel(c),
      teacher: c.teacherName || null,
      mine,
      ...(terms.size > 1 ? { term: c.termName || null, ...(term && { thisTerm: isThisTerm(c) }) } : {}),
    }));
    const n = classes.length;
    let note = null;
    if (term && n > 1) {
      note = `These are from more than one term. ${termsNow(term).length > 1 ? `${term.name} is this term, and ${term.highSchool.name} for Grades 9 to 12` : `${term.name} is this term`}: when two classes have the same name, the one with thisTerm true is the one they mean, unless they named a term. Don't ask which term.`;
    }
    if (n === 0) {
      note = args.scope === 'mine' && !grade && !subject
        ? 'This person teaches no classes. Say so, and offer to look across the school (scope "all") if they meant that.'
        : 'No class matches. Say so; try scope "all" or a looser filter before asking the person.';
    }
    return {
      summary: n === 0 ? 'No classes found' : args.scope === 'mine' ? (n === 1 ? 'Your class' : `Your ${n} classes`) : `${n} ${n === 1 ? 'class' : 'classes'}`,
      forModel: { scope: args.scope, classes, ...(note ? { note } : {}) },
    };
  },
});

defineTool({
  name: 'get_class_roster',
  doing: 'Reading the class list',
  description: 'List the students in one class, each with a ref. Use it before anything that names a student.',
  parameters: { type: 'object', properties: { class: REF }, required: ['class'], additionalProperties: false },
  views: STAFF,
  handler: async (args, ctx) => {
    const cls = ctx.refs.resolve(args.class, 'class');
    const students = await rosterOf(ctx, cls.id);
    return {
      summary: `${students.length} ${students.length === 1 ? 'student' : 'students'} in ${cls.label}`,
      forModel: { class: cls.label, students: students.map(({ ref, name }) => ({ ref, name })) },
    };
  },
});

defineTool({
  name: 'get_class_attendance',
  doing: 'Reading attendance',
  description:
    'The attendance marks of one class on one day: each student and Present, Late, Absent, Excused or unmarked. A student with fromGeneralAttendance has the mark General Attendance (the daily attendance) copied into the class; the teacher has not changed it. date is "today" or YYYY-MM-DD.',
  parameters: {
    type: 'object',
    properties: { class: REF, date: { type: 'string', description: '"today" or a day written YYYY-MM-DD.' } },
    required: ['class', 'date'],
    additionalProperties: false,
  },
  views: STAFF,
  handler: async (args, ctx) => {
    const cls = ctx.refs.resolve(args.class, 'class');
    const date = dayFrom(args.date, ctx.today);
    const [students, marks] = await Promise.all([
      rosterOf(ctx, cls.id),
      ctx.read('classAttendance', { params: { classId: cls.id }, query: { date } }),
    ]);
    const markOf = new Map((marks.data || []).map((m) => [m.studentId, m]));
    const rows = students.map((s) => {
      const mark = markOf.get(s.id);
      const row = { ref: s.ref, name: s.name, status: STATUS_LABEL[mark?.status] || 'unmarked' };
      return mark?.source === 'general' ? { ...row, fromGeneralAttendance: true } : row;
    });
    const counts = rows.reduce((all, r) => ({ ...all, [r.status]: (all[r.status] || 0) + 1 }), {});
    const marked = rows.length - (counts.unmarked || 0);
    return {
      summary: marked === 0 ? `${cls.label} has no attendance for ${dayLabel(date, ctx.today)}` : `${marked} of ${rows.length} marked for ${dayLabel(date, ctx.today)}`,
      forModel: { class: cls.label, date, counts, students: rows },
      card: {
        type: 'table',
        title: `Attendance · ${cls.label}`,
        subtitle: dayLabel(date, ctx.today),
        tier: 'read',
        columns: [{ key: 'name', label: 'Student' }, { key: 'status', label: 'Status', align: 'right' }],
        rows: rows.map(({ name, status }) => ({ name, status })),
      },
    };
  },
});

defineTool({
  name: 'get_gradebook',
  doing: 'Reading the gradebook',
  description:
    'The marks of one class: its assessments (each with a ref and what it is out of) and each student\'s mark in each. A mark is a number, "missing" (counts as zero), "excused" (never counts) or null (not graded yet, carries no weight). An assessment with category true is a category that groups others and holds no marks: never offer one for entering marks. An assessment with classwork true is handed in through Classwork: each student\'s work says where their submission stands (not turned in, turned in but not graded, past due). Use it for "who hasn\'t handed in Homework 7". Pass assessment to get one column only, which is right for a large class.',
  parameters: {
    type: 'object',
    properties: { class: REF, assessment: { type: ['string', 'null'], description: 'An assessment ref to return that column only, or null for every column.' } },
    required: ['class', 'assessment'],
    additionalProperties: false,
  },
  views: STAFF,
  handler: async (args, ctx) => {
    const cls = ctx.refs.resolve(args.class, 'class');
    const only = args.assessment ? ctx.refs.resolve(args.assessment, 'assessment').id : null;
    const [{ data }, overlay] = await Promise.all([
      ctx.read('classScores', { params: { classId: cls.id } }),
      // Where Classwork submissions stand (turned in, past due); only a class's own teachers may read it.
      ctx.read('gridOverlay', { params: { classId: cls.id } }).then(({ data: o }) => o).catch(() => null),
    ]);
    const rows = data || [];
    const fromClasswork = new Set(((overlay && overlay.items) || []).map((item) => item.assessmentId));
    const workOf = new Map(((overlay && overlay.cells) || []).filter((c) => WORK_LABEL[c.state]).map((c) => [`${c.studentId}:${c.assessmentId}`, c.isLate && c.state !== 'missing_derived' ? `${WORK_LABEL[c.state]} (late)` : WORK_LABEL[c.state]]));

    const assessments = new Map();
    const students = new Map();
    for (const r of rows) {
      if (!assessments.has(r.assessment_id)) {
        assessments.set(r.assessment_id, {
          id: r.assessment_id,
          ref: ctx.refs.mint('assessment', r.assessment_id, r.assessment_name),
          name: r.assessment_name,
          outOf: r.max_score === null || r.max_score === undefined ? 100 : Number(r.max_score),
          category: Boolean(r.is_parent), // a category groups other assessments and holds no marks of its own
        });
      }
      if (!students.has(r.student_id)) {
        students.set(r.student_id, { ref: ctx.refs.mint('student', r.student_id, r.student_name), name: r.student_name, marks: {} });
      }
      if (r.is_parent || (only && r.assessment_id !== only)) continue;
      const mark = r.status === 'missing' || r.status === 'excused' ? r.status : r.score === null || r.score === undefined ? null : Number(r.score);
      const student = students.get(r.student_id);
      const ref = assessments.get(r.assessment_id).ref;
      student.marks[ref] = mark;
      // Handed in through Classwork: no mark and nothing turned in is said outright, not left to be worked out.
      const work = workOf.get(`${r.student_id}:${r.assessment_id}`) || (fromClasswork.has(r.assessment_id) && mark === null ? 'not turned in' : null);
      if (work) (student.work || (student.work = {}))[ref] = work;
    }

    const columns = [...assessments.values()].filter((a) => !only || a.id === only)
      .map(({ id, ref, name, outOf, category }) => ({ ref, name, outOf, category, ...(fromClasswork.has(id) && { classwork: true }) }));
    const list = [...students.values()].sort((a, b) => a.name.localeCompare(b.name));
    const marked = columns.filter((c) => !c.category).length;
    return {
      summary: `${list.length} ${list.length === 1 ? 'student' : 'students'}, ${marked} ${marked === 1 ? 'assessment' : 'assessments'} in ${cls.label}`,
      forModel: { class: cls.label, assessments: columns, students: list },
    };
  },
});

module.exports = { teaches, gradeKey };
