// services/assistant/tools/staff/insights.js
//
// Read tools for "how is my class doing?", "how is Yusuf doing?" and "who
// needs attention this term?". They read the same analytics the Analytics
// page shows (services/analyticsEngine.js, through /api/analytics with the
// person's own token, so the analytics permission applies), and find a
// student by name among those the person can open. Names and refs only:
// never an id, an education number or a contact detail.

const { defineTool } = require('../registry');
const { ToolError } = require('../../errors');
const { teaches, gradeKey } = require('./classes');
const { atRisk } = require('../shape/atRisk');
const { currentTerm, currentTermOrNull, termsNow, termForGrade, termNames } = require('./term');

/** The analytics snapshot's students for this term: one grade's, or everyone's, each in the term that is on for them. */
async function studentsNow(ctx, term, grade) {
  const terms = grade ? [termForGrade(term, gradeKey(grade))] : termsNow(term);
  const answers = await Promise.all(terms.map((t) => ctx.read('analyticsSnapshot', { query: { termId: t.id } })));
  return { termName: termNames(terms), students: answers.flatMap(({ data }) => (data && data.students) || []) };
}

const STAFF = ['ADMIN', 'TEACHER'];
const REF = { type: 'string', description: 'A ref from an earlier tool result, such as "c1".' };
const MAX_ROWS_SHOWN = 40;
const MAX_CLASSES_READ = 24;

const pct = (value) => (value === null || value === undefined ? null : Math.round(Number(value) * 10) / 10);
const shown = (value) => (value === null || value === undefined ? '—' : `${pct(value)}%`);
const classLabel = (c) => `${c.subject} · Grade ${c.grade}`;
/** The school's subjects as the classes name them, for a model that guessed a name wrong. */
const subjectsLine = (classes) => {
  const names = [...new Set((classes || []).filter((c) => !c.archivedAt && c.subject).map((c) => String(c.subject).trim()))].sort();
  return names.length ? `This school's subjects are: ${names.join(', ')}. Use one of those names (several calls for several subjects).` : '';
};

/** The students in the classes this person teaches (owns or co-teaches), from the class lists, read with their access. */
async function studentsTaughtBy(ctx) {
  const { data } = await ctx.read('classes');
  const taught = (data || []).filter((c) => !c.archivedAt && teaches(c, ctx.user.userId));
  const classes = taught.slice(0, MAX_CLASSES_READ);
  const rosters = await Promise.all(classes.map((c) => ctx.read('classStudents', { params: { classId: c.classId } })));
  return { classes: classes.length, of: taught.length, students: new Set(rosters.flatMap(({ data: roster }) => (roster || []).map((s) => s.studentId))) };
}

defineTool({
  name: 'get_class_insights',
  doing: 'Reading how the class is doing',
  description:
    'How one class is doing this term, as the Analytics page counts it: the class average and median, each student\'s grade so far with missing and not-yet-graded work, and each assessment\'s class average. Use it for "how is my class doing", "who is struggling in Math" or "which test went badly". Needs a class ref.',
  parameters: { type: 'object', properties: { class: REF }, required: ['class'], additionalProperties: false },
  views: STAFF,
  handler: async (args, ctx) => {
    const cls = ctx.refs.resolve(args.class, 'class');
    const { data } = await ctx.read('analyticsClass', { params: { classId: cls.id } });
    const summary = (data && data.summary) || {};
    const stats = summary.stats || {};
    const students = (data.students || []).map((s) => ({
      ref: ctx.refs.mint('student', s.studentId, s.studentName),
      name: s.studentName,
      grade: pct(s.finalPct),
      missing: s.missingCount || 0,
      notYetGraded: s.notYetGradedCount || 0,
      leftOutOfClassAverage: Boolean(s.leftOut),
    }));
    const assessments = (data.assessments || [])
      .filter((a) => !a.isParent)
      .map((a) => ({
        ref: ctx.refs.mint('assessment', a.assessmentId, a.name),
        name: a.name,
        date: a.date || null,
        classAverage: a.stats ? pct(a.stats.avg) : null,
        graded: a.stats ? a.stats.count ?? null : null,
      }));
    const average = pct(stats.avg ?? summary.avgAll);
    return {
      summary: average === null ? `No grades yet in ${cls.label}` : `Class average ${average}% in ${cls.label}`,
      forModel: {
        class: cls.label,
        classAverage: average,
        median: pct(stats.median ?? summary.medianAll),
        leftOutOfClassAverage: summary.leftOutCount || 0,
        students,
        assessments,
        note: 'A grade is the term grade so far: blank cells carry no weight, missing counts as zero. Say which students need attention and why, briefly.',
      },
      card: students.length
        ? {
            type: 'table',
            title: `${cls.label} · this term`,
            subtitle: average === null ? 'No grades yet' : `Class average ${average}%`,
            tier: 'read',
            columns: [
              { key: 'name', label: 'Student' },
              { key: 'grade', label: 'Grade', align: 'right', format: 'percent' },
              { key: 'missing', label: 'Missing', align: 'right' },
            ],
            rows: students.slice(0, MAX_ROWS_SHOWN).map((s) => ({ name: s.name, grade: shown(s.grade), missing: s.missing })),
          }
        : null,
    };
  },
});

defineTool({
  name: 'find_student',
  doing: 'Looking for the student',
  description:
    'Find students by name among those this person can open, each with a ref. Use it when the person names a student and you have no ref yet, and no class to read a roster from. When several match, yours is true for those in a class this person teaches: if exactly one is theirs, that is the one they mean. Otherwise ask the person to choose.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string', description: 'The name, or part of it, as the person wrote it.' } },
    required: ['name'],
    additionalProperties: false,
  },
  views: STAFF,
  handler: async (args, ctx) => {
    const words = String(args.name || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) throw new ToolError('INVALID_ARGUMENTS', 'Give a name to look for.');
    const matches = (people) => people.filter((p) => words.every((w) => p.name.toLowerCase().includes(w)));

    let found = [];
    try {
      // Staff who can see the whole school's student list.
      const { data } = await ctx.read('students');
      found = matches((data || []).map((s) => ({ id: s.studentId || s.student_id, name: s.name, grade: s.grade ?? null, where: null })).filter((s) => s.id && s.name));
    } catch (err) {
      if (!(err instanceof ToolError) || err.code !== 'FORBIDDEN') throw err;
      // A teacher who can't: the students of the classes they can open.
      const { data: classes } = await ctx.read('classes');
      const open = (classes || []).filter((c) => !c.archivedAt).slice(0, 40);
      const seen = new Map();
      for (const c of open) {
        const { data: roster } = await ctx.read('classStudents', { params: { classId: c.classId } });
        for (const s of roster || []) {
          if (!seen.has(s.studentId)) seen.set(s.studentId, { id: s.studentId, name: s.name, grade: s.grade ?? null, where: classLabel(c) });
        }
      }
      found = matches([...seen.values()]);
    }
    found.sort((a, b) => a.name.localeCompare(b.name));
    // Two Celines: the one in a class this person teaches is almost always the one they mean.
    const taught = found.length > 1 ? (await studentsTaughtBy(ctx).catch(() => null)) : null;
    const yours = taught && taught.classes > 0 ? taught.students : null;
    const students = found.slice(0, 20).map((s) => ({ ref: ctx.refs.mint('student', s.id, s.name), name: s.name, grade: s.grade, ...(s.where && { inClass: s.where }), ...(yours && { yours: yours.has(s.id) }) }));
    const theirs = students.filter((s) => s.yours);
    return {
      summary: students.length === 0 ? 'No student by that name' : `${found.length} ${found.length === 1 ? 'student' : 'students'} found`,
      forModel: {
        students,
        more: Math.max(0, found.length - students.length),
        ...(theirs.length === 1 && { note: `${theirs[0].name} is the only match in a class this person teaches: use them without asking.` }),
      },
    };
  },
});

defineTool({
  name: 'get_student_insights',
  doing: 'Reading how the student is doing',
  description:
    'How one student is doing this term across their classes, as the Analytics page counts it: their grade in each class beside the class average, missing and not-yet-graded work, their attendance and their overall average. Use it for "how is Yusuf doing" or "is Sara behind anywhere". Needs a student ref (find_student or a roster).',
  parameters: { type: 'object', properties: { student: REF }, required: ['student'], additionalProperties: false },
  views: STAFF,
  handler: async (args, ctx) => {
    const student = ctx.refs.resolve(args.student, 'student');
    const now = await currentTerm(ctx);
    let term = now;
    let data = null;
    // The term they have classes in, where the high school has its own.
    for (const t of termsNow(now)) {
      const answer = await ctx.read('analyticsStudent', { params: { studentId: student.id }, query: { termId: t.id } }).catch((err) => {
        if (now.highSchool && err instanceof ToolError && err.code === 'NOT_FOUND') return {};
        throw err;
      });
      if (!answer.data) continue;
      ({ data } = answer);
      term = t;
      if ((data.classes || []).length) break;
    }
    if (!data) throw new ToolError('NOT_FOUND', `${student.label} has no grades in ${term.name}.`);
    const classes = (data.classes || []).map((c) => ({
      class: `${c.subject}`,
      teacher: c.teacherName || null,
      grade: pct(c.finalPct),
      classAverage: pct(c.classAvg),
      missing: c.missingCount || 0,
      notYetGraded: c.notYetGradedCount || 0,
    }));
    const overall = data.overall ? pct(data.overall.avg) : null;
    const attendance = data.attendance ? pct(data.attendance.pct) : null;
    return {
      summary: overall === null ? `No grades yet for ${student.label}` : `${student.label}: ${overall}% overall`,
      forModel: { student: student.label, term: term.name, overallAverage: overall, attendancePercent: attendance, classes, note: 'Say plainly where they are doing well and where they are behind, with the class average for context.' },
      card: classes.length
        ? {
            type: 'table',
            title: `${student.label} · ${term.name}`,
            subtitle: [overall === null ? null : `Overall ${overall}%`, attendance === null ? null : `Attendance ${attendance}%`].filter(Boolean).join(' · ') || undefined,
            tier: 'read',
            columns: [
              { key: 'class', label: 'Class' },
              { key: 'grade', label: 'Grade', align: 'right', format: 'percent' },
              { key: 'average', label: 'Class avg', align: 'right', format: 'percent' },
              { key: 'missing', label: 'Missing', align: 'right' },
            ],
            rows: classes.map((c) => ({ class: c.class, grade: shown(c.grade), average: shown(c.classAverage), missing: c.missing })),
          }
        : null,
    };
  },
});

defineTool({
  name: 'get_students_needing_attention',
  doing: 'Looking for students who need attention',
  description:
    'Students who may need attention this term, as the dashboard\'s "Students to check in on" and Analytics\' at-risk watchlist count it (a score from the overall grade, missing work and attendance; high or moderate), most in need first, with their weakest subject. Use it for "who is struggling", "who is at risk" or "who has the most missing work". scope "mine" is the students in the classes this person teaches (what "my students" means); "school" is every student they can see. Optional grade filter.',
  parameters: {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['mine', 'school'], description: '"mine": students in the classes they teach. "school": every student they can see.' },
      grade: { type: ['string', 'null'], description: 'Only this grade level (such as "6"), or null for every grade.' },
    },
    required: ['scope', 'grade'],
    additionalProperties: false,
  },
  views: STAFF,
  handler: async (args, ctx) => {
    const term = await currentTerm(ctx);
    const [{ students, termName }, taught] = await Promise.all([
      studentsNow(ctx, term, args.grade),
      args.scope === 'mine' ? studentsTaughtBy(ctx) : null,
    ]);
    // Someone who teaches no classes has no "my students": they get the school, and are told so.
    const mine = taught && taught.classes > 0 ? taught.students : null;
    const flagged = [];
    for (const s of students) {
      if (mine && !mine.has(s.studentId)) continue;
      if (args.grade && gradeKey(s.gradeLevel) !== gradeKey(args.grade)) continue;
      const risk = atRisk({ gradePercent: s.overallAvg, attendancePercent: s.attendancePct, missingWorkCount: s.missingCount });
      if (risk.tier === 'low') continue;
      const reasons = [];
      if (risk.flags.includes('grade')) reasons.push(`overall ${pct(s.overallAvg)}%`);
      if (risk.flags.includes('missing')) reasons.push(`${s.missingCount} missing`);
      if (risk.flags.includes('attendance')) reasons.push(`attendance ${pct(s.attendancePct)}%`);
      flagged.push({ id: s.studentId, name: s.studentName, grade: s.gradeLevel, level: risk.tier, score: risk.score, overall: pct(s.overallAvg), missing: s.missingCount, attendance: pct(s.attendancePct), weakest: s.lowestSubject ? `${s.lowestSubject} (${pct(s.lowestPct)}%)` : null, reasons });
    }
    // Most in need first, as the dashboard orders them; then the lower grade.
    flagged.sort((a, b) => b.score - a.score || (a.overall ?? 101) - (b.overall ?? 101) || a.name.localeCompare(b.name));
    const list = flagged.slice(0, 30).map((s) => ({ ref: ctx.refs.mint('student', s.id, s.name), name: s.name, grade: s.grade, level: s.level, overall: s.overall, missing: s.missing, attendance: s.attendance, weakestSubject: s.weakest, why: s.reasons }));
    return {
      summary: list.length === 0 ? `Nobody flagged in ${termName}` : `${flagged.length} ${mine ? 'of your ' : ''}${flagged.length === 1 ? 'student' : 'students'} to look at`,
      forModel: {
        term: termName,
        scope: mine ? `the ${mine.size} students in the ${taught.classes} ${taught.classes === 1 ? 'class' : 'classes'} this person teaches${taught.of > taught.classes ? ` (the first ${taught.classes} of their ${taught.of} classes were read)` : ''}` : 'every student this person can see',
        ...(taught && !mine && { note: 'This person teaches no classes, so this is the whole school. Say so.' }),
        rule: 'Scored as the dashboard and Analytics do: a low overall grade (under 75%), missing work (1 or more) and low attendance (under 85%) add up; high or moderate is shown, most in need first. overall and missing count every class the student takes, not only this person\'s: say "across all their classes". These are prompts to look, not judgements: give the reasons, do not label anyone.',
        students: list,
        more: Math.max(0, flagged.length - list.length),
      },
      card: list.length
        ? {
            type: 'table',
            title: `${mine ? 'Your students' : 'Students'} to look at · ${termName}`,
            subtitle: 'From grades, attendance and missing work, as the dashboard counts them',
            tier: 'read',
            columns: [
              { key: 'name', label: 'Student' },
              { key: 'level', label: 'Level' },
              { key: 'overall', label: 'Overall', align: 'right', format: 'percent' },
              { key: 'missing', label: 'Missing', align: 'right' },
              { key: 'attendance', label: 'Attend.', align: 'right', format: 'percent' },
            ],
            rows: list.slice(0, MAX_ROWS_SHOWN).map((s) => ({ name: s.name, level: s.level === 'high' ? 'High' : 'Moderate', overall: shown(s.overall), missing: s.missing, attendance: shown(s.attendance) })),
          }
        : null,
    };
  },
});

defineTool({
  name: 'get_top_students',
  doing: 'Ranking students',
  description:
    'Rank students by their term grade so far: the highest (or lowest) overall average in a grade or the whole school, or the highest (or lowest) grade in one subject across all its classes (such as every Math class), optionally in one grade. Use it for "who is the top student in Grade 6", "best in Math", "lowest marks in Science". Students left out of a class average are not ranked in that subject.',
  parameters: {
    type: 'object',
    properties: {
      grade: { type: ['string', 'null'], description: 'One grade (such as "6"), or null for every grade.' },
      subject: { type: ['string', 'null'], description: 'A subject (such as "Math"), or null to rank by the overall average across all subjects.' },
      order: { type: 'string', enum: ['highest', 'lowest'] },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many to list (10 unless they asked for a number).' },
    },
    required: ['grade', 'subject', 'order', 'limit'],
    additionalProperties: false,
  },
  views: STAFF,
  handler: async (args, ctx) => {
    const limit = Math.min(50, Math.max(1, args.limit || 10));
    const grade = args.grade ? gradeKey(args.grade) : null;
    const byScore = (a, b) => (args.order === 'lowest' ? a.score - b.score : b.score - a.score) || a.name.localeCompare(b.name);
    let ranked = [];
    let basis;
    let scope;
    let leftOut = 0;
    let partial = false;

    if (args.subject) {
      const wanted = String(args.subject).trim().toLowerCase();
      const { data: classes } = await ctx.read('classes');
      let matching = (classes || []).filter((c) => !c.archivedAt && String(c.subject || '').toLowerCase().includes(wanted) && (!grade || gradeKey(c.grade) === grade));
      if (matching.length === 0) {
        throw new ToolError('NO_CLASSES', `No ${args.subject} classes${grade ? ` in Grade ${grade}` : ''} were found. ${subjectsLine(classes)}`);
      }
      // A class belongs to one term: rank this term's classes when there are any.
      const term = await currentTermOrNull(ctx);
      const now = termsNow(term);
      const on = (c) => now.some((t) => t.id === c.termId);
      if (matching.some(on)) matching = matching.filter(on);
      partial = matching.length > MAX_CLASSES_READ;
      const rows = [];
      for (const c of matching.slice(0, MAX_CLASSES_READ)) {
        try {
          const { data } = await ctx.read('analyticsClass', { params: { classId: c.classId } });
          for (const s of (data && data.students) || []) {
            if (s.leftOut) { leftOut += 1; continue; }
            if (s.finalPct === null || s.finalPct === undefined) continue;
            rows.push({ id: s.studentId, name: s.studentName, score: Number(s.finalPct), where: classLabel(c), coverage: s.coverage || null });
          }
        } catch (err) {
          if (!(err instanceof ToolError) || err.code === 'FORBIDDEN') throw err;
          // A class with no term or no grades yet has nothing to rank.
        }
      }
      // Someone in two matching classes is ranked once, by their better (or worse) grade.
      const best = new Map();
      for (const r of rows) {
        const had = best.get(r.id);
        if (!had || (args.order === 'lowest' ? r.score < had.score : r.score > had.score)) best.set(r.id, r);
      }
      ranked = [...best.values()];
      basis = `term grade so far in ${args.subject}${term ? `, ${termNames(now.length > 1 && grade ? [termForGrade(term, grade)] : now)}` : ''}`;
      scope = `${args.subject}${grade ? ` · Grade ${grade}` : ' · every grade'}`;
    } else {
      const term = await currentTerm(ctx);
      const { students, termName } = await studentsNow(ctx, term, grade);
      ranked = students
        .filter((s) => s.overallAvg !== null && s.overallAvg !== undefined && (!grade || gradeKey(s.gradeLevel) === grade))
        .map((s) => ({ id: s.studentId, name: s.studentName, score: Number(s.overallAvg), where: s.gradeLevel ? `Grade ${s.gradeLevel}` : null, classes: s.classCount }));
      basis = `overall average across their classes, ${termName}`;
      scope = grade ? `Grade ${grade}` : 'Whole school';
    }
    if (ranked.length === 0) {
      return { summary: 'No grades to rank yet', forModel: { scope, ranked: [], note: 'Nobody in that group has graded work yet, so there is no ranking. Say so.' } };
    }
    ranked.sort(byScore);
    // Equal grades share a place (1, 2, 2, 4).
    let place = 0;
    const list = ranked.slice(0, limit).map((r, i, all) => {
      if (i === 0 || r.score !== all[i - 1].score) place = i + 1;
      return {
        place,
        ref: ctx.refs.mint('student', r.id, r.name),
        name: r.name,
        grade: pct(r.score),
        ...(r.where && { [args.subject ? 'class' : 'gradeLevel']: r.where }),
        ...(r.coverage && { gradedWork: `${r.coverage.assessed ?? '?'} of ${r.coverage.total ?? '?'}` }),
      };
    });
    return {
      summary: `${args.order === 'lowest' ? 'Lowest' : 'Top'} ${list.length} · ${scope}`,
      forModel: {
        scope,
        order: args.order,
        basis,
        ranked: list,
        outOf: ranked.length,
        ...(leftOut > 0 && { leftOutOfClassAverages: leftOut }),
        ...(partial && { note: `Only the first ${MAX_CLASSES_READ} classes were read.` }),
        howToSay: 'Give the ranking with each grade and what it is based on. A grade on little graded work can move a lot; mention it when gradedWork is low.',
      },
      card: {
        type: 'table',
        title: `${args.order === 'lowest' ? 'Lowest' : 'Top'} students · ${scope}`,
        subtitle: `By ${basis} · ${ranked.length} ranked`,
        tier: 'read',
        columns: [
          { key: 'place', label: '#', align: 'right' },
          { key: 'name', label: 'Student' },
          { key: 'where', label: args.subject ? 'Class' : 'Grade' },
          { key: 'grade', label: args.subject ? 'Grade' : 'Overall', align: 'right', format: 'percent' },
        ],
        rows: list.map((r) => ({ place: r.place, name: r.name, where: r.class || r.gradeLevel || '—', grade: shown(r.grade) })),
      },
    };
  },
});


/** The school's subject names that the person's words name: an exact name first, else a name containing the word. */
function subjectsNamed(words, subjects) {
  const leftOut = new Set();
  const notFound = [];
  for (const word of words) {
    const w = String(word || '').trim().toLowerCase();
    if (!w) continue;
    const exact = subjects.filter((s) => s.toLowerCase() === w);
    const partial = exact.length > 0 || w.length < 3 ? exact : subjects.filter((s) => s.toLowerCase().includes(w));
    if (partial.length === 0) notFound.push(String(word).trim());
    for (const s of partial) leftOut.add(s);
  }
  return { leftOut: subjects.filter((s) => leftOut.has(s)), notFound };
}

defineTool({
  name: 'get_subject_averages',
  doing: 'Comparing subjects',
  description:
    'Rank subjects by their average this term, as the Analytics page\'s subject figures count them: every student with a grade in that subject\'s classes, across the school or in one grade. Use it for "what are our top performing subjects", "which subject is weakest in Grade 6" or "how does Math compare with Science". only and exclude take the school\'s own subject names (gym or PE is "Physical Education"; include every subject their word fits): only to compare just the subjects they named, exclude to leave some out.',
  parameters: {
    type: 'object',
    properties: {
      grade: { type: ['string', 'null'], description: 'One grade (such as "6"), or null for the whole school.' },
      order: { type: 'string', enum: ['highest', 'lowest'] },
      only: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Compare just these subjects, by the school\'s own names. Empty for every subject.' },
      exclude: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Subjects to leave out, by the school\'s own names. Empty to keep every subject.' },
    },
    required: ['grade', 'order', 'only', 'exclude'],
    additionalProperties: false,
  },
  views: STAFF,
  handler: async (args, ctx) => {
    const grade = args.grade ? gradeKey(args.grade) : null;
    const now = await currentTerm(ctx);
    const term = termForGrade(now, grade);
    const { data } = await ctx.read('analyticsOverview', { query: { termId: term.id } });
    const bySubject = (data && data.bySubject) || [];
    const names = bySubject.map((s) => s.subject);
    const { leftOut, notFound: notFoundOut } = subjectsNamed(args.exclude || [], names);
    const wanted = (args.only || []).length > 0 ? subjectsNamed(args.only, names) : null;
    const notFound = [...(wanted ? wanted.notFound : []), ...notFoundOut];

    const rows = [];
    for (const s of bySubject) {
      if (leftOut.includes(s.subject) || (wanted && !wanted.leftOut.includes(s.subject))) continue;
      if (!grade) {
        if (s.stats && s.stats.avg !== null && s.stats.avg !== undefined) rows.push({ subject: s.subject, average: pct(s.stats.avg), students: s.stats.count, classes: s.classCount });
        continue;
      }
      // One grade: its classes' averages, each weighted by how many students have a grade in it.
      const classes = (s.classes || []).filter((c) => gradeKey(c.grade) === grade && c.gradedCount > 0 && c.classAvgAll !== null && c.classAvgAll !== undefined);
      const students = classes.reduce((n, c) => n + c.gradedCount, 0);
      if (students === 0) continue;
      rows.push({ subject: s.subject, average: pct(classes.reduce((sum, c) => sum + c.classAvgAll * c.gradedCount, 0) / students), students, classes: classes.length });
    }
    const scope = grade ? `Grade ${grade}` : 'Whole school';
    if (rows.length === 0) {
      // Nothing graded, or nothing left once the subjects named were kept or left out.
      const filtered = bySubject.some((s) => s.stats && s.stats.count > 0) && (leftOut.length > 0 || wanted);
      return filtered
        ? { summary: 'No subjects left to compare', forModel: { scope, term: term.name, subjects: [], leftOut, notFound, note: 'No subject is left once those are kept or left out: check the names against the school\'s subjects and call again.' } }
        : { summary: 'No subject grades yet', forModel: { scope, term: term.name, subjects: [], leftOut, notFound, note: `No subject has graded work in ${scope === 'Whole school' ? 'the school' : scope} this term yet. Say so.` } };
    }
    rows.sort((a, b) => (args.order === 'lowest' ? a.average - b.average : b.average - a.average) || a.subject.localeCompare(b.subject));
    let place = 0;
    const subjects = rows.map((r, i) => {
      if (i === 0 || r.average !== rows[i - 1].average) place = i + 1;
      return { place, ...r };
    });
    const without = leftOut.length ? `Leaving out ${leftOut.join(', ')}` : null;
    return {
      summary: `${subjects.length} ${subjects.length === 1 ? 'subject' : 'subjects'} compared · ${scope}`,
      forModel: {
        scope,
        term: term.name,
        order: args.order,
        basis: 'Each subject\'s average this term over every student with a grade in its classes, as the Analytics page counts subject figures.',
        subjects,
        leftOut,
        ...(notFound.length > 0 && { notFound, notFoundNote: 'No subject has these names, so nothing was left out for them. Say so if it matters.' }),
        ...(!grade && now.highSchool && { note: `This leaves out Grades 9 to 12: their term is ${now.highSchool.name}. Say so, and ask again with one of those grades for theirs.` }),
        howToSay: 'Say which subjects lead and trail, with their averages and that it is this term so far. A subject with few students graded can move a lot.',
      },
      card: {
        type: 'table',
        title: `Subjects by average · ${scope}`,
        subtitle: [term.name, without].filter(Boolean).join(' · '),
        tier: 'read',
        columns: [
          { key: 'place', label: '#', align: 'right' },
          { key: 'subject', label: 'Subject' },
          { key: 'average', label: 'Average', align: 'right', format: 'percent' },
          { key: 'classes', label: 'Classes', align: 'right' },
        ],
        rows: subjects.map((s) => ({ place: s.place, subject: s.subject, average: shown(s.average), classes: s.classes })),
      },
    };
  },
});
