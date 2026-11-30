// services/meetings/printDay.js
//
// "Print my day": one PDF for a teacher's meetings on one day. First the
// schedule, then each family's Student summary in meeting order, the same
// pages the Student summary report prints (reports.controller):
// - the classes the teacher teaches the child;
// - for the child's homeroom teacher, every class of the term, behind the
//   term grades page (what homeroom teachers usually bring).
// The schedule gives each family's phone number: the one for a phone call,
// else the family's on file (S.phoneFor).
//
// "Download a day" (the office): one PDF for every meeting on a day. First
// every family A to Z with its meetings (the front desk's list), then each
// teacher's schedule on its own page, the same table "Print my day" starts
// with. No Student summaries. Phone numbers only when the office asks.
// "All days" is each day's sheet in turn, every day on a new page.

const db = require('../../config/database');
const { PDFDocument } = require('pdf-lib');
const reportsQueries = require('../../queries/reports.queries');
const { createPDFBuffer, launchPDFBrowser } = require('../../utils/pdfGenerator');
const { getStudentSummaryHTMLHorizontal } = require('../../templates/studentSummaryTemplateHorizontal');
const { getStudentTermSummaryHTML } = require('../../templates/studentTermSummaryTemplate');
const { escapeHtml: esc } = require('../../templates/emailLayout');
const { computeClassGrade } = require('../gradeEngine');
const S = require('./state');
const { timeLabel } = require('./slots');
const T = require('./time');
const { MeetingError } = require('./booking');

const DAYS_ABSENT_SQL = "SELECT COUNT(*)::int AS n FROM general_attendance WHERE student_id = $1 AND status = 'ABSENT'";

const STYLE = `
  body{font-family:Helvetica,Arial,sans-serif;color:#0f172a;margin:0}
  h1{font-size:20px;margin:0 0 4px} h2{font-size:16px;margin:0 0 2px}
  .sub{color:#64748b;font-size:13px;margin:0 0 16px}
  table{width:100%;border-collapse:collapse} tr{page-break-inside:avoid}
  th{text-align:left;font-size:11px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:.04em;padding:0 10px 6px 0}
  td{padding:8px 10px 8px 0;border-top:1px solid #e2e8f0;vertical-align:top;font-size:13px}
  .t{width:72px;font-weight:700;white-space:nowrap} .w{font-weight:600} .s{color:#64748b;font-size:12px;margin-top:2px}
  .ph{white-space:nowrap} tr.muted td{color:#64748b}
  .page{page-break-before:always}
  .m{display:flex;gap:10px;padding:1px 0} .m b{width:72px;flex:none}
`;
const doc = (body) => `<!doctype html><html><head><meta charset="utf-8"><style>${STYLE}</style></head><body>${body}</body></html>`;

const unique = (xs) => [...new Set(xs)];
const kidsOf = (people, ids) => ids.map((id) => people.students.get(id)).filter(Boolean);
const parentsOf = (people, ids) => unique(kidsOf(people, ids).flatMap((k) => k.guardians.map((g) => g.name).filter(Boolean)));

/** A booking's number: the one a phone call goes to, else the family's on file. */
const phoneOf = (state, people, b) => (b.mode === 'phone' ? b.phone : S.phoneFor(state, people, b.student_ids)) || '';
/** Where it happens; a phone call's number goes in its own column. */
const whereOf = (state, people, b) => (b.mode === 'phone' ? 'Phone call' : S.roomFor(state, people, b.teacher_id, b.student_ids) || 'In person');

/** One teacher's day: the meetings and their breaks, in time order. */
function teacherRows(state, people, teacherId, day, { phones }) {
  const bookings = state.bookings.filter((b) => b.teacher_id === teacherId && b.day_id === day.day_id);
  return [
    ...bookings.map((b) => ({
      at: b.start_min,
      time: timeLabel(b.start_min),
      title: kidsOf(people, b.student_ids).map((k) => k.name).join(' & '),
      sub: parentsOf(people, b.student_ids).slice(0, 2).join(' & '),
      where: whereOf(state, people, b),
      phone: phones ? phoneOf(state, people, b) : null,
    })),
    ...S.planFor(state, teacherId, day).breaks
      .map((br) => ({ at: br.start, time: timeLabel(br.start), title: `Break until ${timeLabel(br.end)}`, muted: true })),
  ].sort((a, b) => a.at - b.at);
}

function scheduleTable(rows, { phones }) {
  const body = rows.map((r) => `
    <tr class="${r.muted ? 'muted' : ''}">
      <td class="t">${esc(r.time)}</td>
      <td><div class="w">${esc(r.title)}</div>${r.sub ? `<div class="s">${esc(r.sub)}</div>` : ''}</td>
      <td>${esc(r.where || '')}</td>
      ${phones ? `<td class="ph">${esc(r.phone || '')}</td>` : ''}
    </tr>`).join('');
  return `<table><thead><tr><th>Time</th><th>Family</th><th>Where</th>${phones ? '<th>Phone</th>' : ''}</tr></thead><tbody>${body}</tbody></table>`;
}

/** Print my day's first page: the teacher's schedule, with every family's number. */
function scheduleHtml({ schoolName, teacherName, dayLabel, rows }) {
  return doc(`
    <h1>${esc(teacherName)} · Parent–teacher meetings</h1>
    <p class="sub">${esc(dayLabel)} · ${esc(schoolName)}</p>
    ${scheduleTable(rows, { phones: true })}`);
}

/** Download a day: every family A to Z, then a page per teacher. */
function daySheetHtml(state, people, day, opts) {
  return doc(daySheetBody(state, people, day, opts));
}

/** Download all days: each day with a meeting, in date order, every day on a new page. */
function allDaysSheetHtml(state, people, opts) {
  const days = [...state.days].sort((a, b) => String(a.day_date).localeCompare(String(b.day_date)))
    .filter((d) => state.bookings.some((b) => b.day_id === d.day_id));
  if (!days.length) return doc(`<h1>Parent–teacher meetings</h1><p class="sub">${esc(opts.schoolName)}</p><p>No meetings yet.</p>`);
  return doc(days.map((d, i) => `<section${i ? ' class="page"' : ''}>${daySheetBody(state, people, d, opts)}</section>`).join(''));
}

function daySheetBody(state, people, day, { schoolName, phones }) {
  const dayBookings = state.bookings.filter((b) => b.day_id === day.day_id).sort((a, b) => a.start_min - b.start_min);
  const teacherIds = unique(dayBookings.map((b) => b.teacher_id)).filter((id) => people.teachers.has(id))
    .sort((a, b) => people.teachers.get(a).name.localeCompare(people.teachers.get(b).name));

  const families = new Map();
  for (const b of dayBookings) {
    const key = people.familyOf.get(b.student_ids[0]) || b.student_ids[0];
    if (!families.has(key)) families.set(key, []);
    families.get(key).push(b);
  }
  const familyRows = [...families.values()].map((bookings) => {
    const kids = kidsOf(people, unique(bookings.flatMap((b) => b.student_ids)))
      .sort((a, b) => S.gradeRank(b.grade) - S.gradeRank(a.grade));
    const ids = kids.map((k) => k.id);
    return {
      label: `${kids[0]?.lastName || 'Unnamed'} family`,
      kids: kids.map((k) => `${k.firstName} (${S.gradeLabel(k.grade)})`).join(' & '),
      parents: parentsOf(people, ids),
      phone: phones ? S.phoneFor(state, people, ids) : null,
      meetings: bookings.map((b) => ({
        time: timeLabel(b.start_min),
        line: [people.teachers.get(b.teacher_id)?.name || 'Teacher', kids.length > 1 ? kidsOf(people, b.student_ids).map((k) => k.firstName).join(' & ') : null,
          b.mode === 'phone' ? `Phone call${phones && b.phone ? ` · ${b.phone}` : ''}` : S.roomFor(state, people, b.teacher_id, b.student_ids)].filter(Boolean).join(' · '),
      })),
    };
  }).sort((a, b) => a.label.localeCompare(b.label));

  const n = dayBookings.length;
  const familyTable = `<table><thead><tr><th>Family</th><th>Meetings</th></tr></thead><tbody>${familyRows.map((f) => `
    <tr>
      <td style="width:42%"><div class="w">${esc(f.label)}</div><div class="s">${esc(f.kids)}</div>
        ${f.parents.length ? `<div class="s">${f.parents.length === 1 ? 'Parent' : 'Parents'}: ${esc(f.parents.join(', '))}</div>` : ''}
        ${f.phone ? `<div class="s">${esc(f.phone)}</div>` : ''}</td>
      <td>${f.meetings.map((m) => `<div class="m"><b>${esc(m.time)}</b><span>${esc(m.line)}</span></div>`).join('')}</td>
    </tr>`).join('')}</tbody></table>`;

  const teacherPages = teacherIds.map((id) => {
    const t = people.teachers.get(id);
    const count = dayBookings.filter((b) => b.teacher_id === id).length;
    return `<section class="page">
      <h2>${esc(t.name)}</h2>
      <p class="sub">${esc(T.longDay(day.day_date))} · ${esc([S.teachesLabel(people, t), `${count} ${count === 1 ? 'meeting' : 'meetings'}`].filter(Boolean).join(' · '))}</p>
      ${scheduleTable(teacherRows(state, people, id, day, { phones }), { phones })}
    </section>`;
  }).join('');

  return (`
    <h1>Parent–teacher meetings · ${esc(T.longDay(day.day_date))}</h1>
    <p class="sub">${esc(schoolName)} · ${n} ${n === 1 ? 'meeting' : 'meetings'} · ${families.size} ${families.size === 1 ? 'family' : 'families'} · ${teacherIds.length} ${teacherIds.length === 1 ? 'teacher' : 'teachers'}</p>
    ${n ? `<h2 style="margin-bottom:10px">Families, A to Z</h2>${familyTable}` : '<p>No meetings this day.</p>'}
    ${teacherPages}`);
}

const safe = (text) => String(text).replace(/[^A-Za-z0-9.-]+/g, '_');

/** The summary pages (HTML) for one child, from this teacher's point of view. */
async function summaryPages({ teacher, studentId, term, schoolInfo, homeroom }) {
  const { rows: [student] } = await db.query(reportsQueries.getStudentById, [studentId]);
  if (!student) return [];
  const enrolled = (await db.query(reportsQueries.getStudentClassesForTerm, [studentId, term.term_id, teacher.id])).rows;
  const mine = new Set((teacher.classesByStudent.get(studentId) || []).map((c) => c.classId));
  const classes = homeroom ? enrolled : enrolled.filter((c) => mine.has(c.class_id));
  if (!classes.length) return [];
  const ids = classes.map((c) => c.class_id);
  const [assessments, scores, absent] = await Promise.all([
    db.query(reportsQueries.getAssessmentsByClasses, [ids]),
    db.query(reportsQueries.getStudentAssessmentScoresByClasses, [studentId, ids]),
    db.query(DAYS_ABSENT_SQL, [studentId]).catch(() => ({ rows: [{ n: 0 }] })),
  ]);
  const daysOfAbsence = absent.rows[0]?.n || 0;
  const pages = classes.map((classInfo) => {
    const a = assessments.rows.filter((r) => r.class_id === classInfo.class_id);
    const sc = scores.rows.filter((r) => r.class_id === classInfo.class_id);
    const { pct, coverage } = computeClassGrade(a, sc);
    return { classInfo, a, sc, pct, coverage };
  });
  const htmls = [];
  if (homeroom && pages.length > 1) {
    htmls.push(getStudentTermSummaryHTML({
      schoolInfo, student, term, daysOfAbsence, orientation: 'horizontal',
      classes: pages.map((p) => ({ subject: p.classInfo.subject, teacherName: p.classInfo.teacher_name, pct: p.pct, coverage: p.a.length ? p.coverage : null })),
    }));
  }
  for (const p of pages) {
    htmls.push(getStudentSummaryHTMLHorizontal({
      schoolInfo, student, classInfo: p.classInfo, term, assessments: p.a, studentAssessments: p.sc,
      calculatedGrade: p.pct, coverage: p.coverage, daysOfAbsence,
    }));
  }
  return htmls;
}

/** Print my day. @returns {Promise<{ pdf: Buffer, filename: string }>} */
async function printDay({ school, eventId, teacherId, dayId }) {
  const state = await S.loadEvent(db, eventId, school);
  if (!state) throw new MeetingError(404, 'NOT_FOUND', 'These meetings were not found');
  const people = await S.loadPeople(db, state.event);
  S.orderBookings(state, people);
  const teacher = people.teachers.get(teacherId);
  const day = state.days.find((d) => d.day_id === dayId);
  if (!teacher || !day) throw new MeetingError(404, 'NOT_FOUND', 'No meetings that day');
  const bookings = state.bookings.filter((b) => b.teacher_id === teacherId && b.day_id === dayId).sort((a, b) => a.start_min - b.start_min);
  const { rows: [schoolInfo] } = await db.query(reportsQueries.getSchoolInfoByCode, [school]);

  const rows = teacherRows(state, people, teacherId, day, { phones: true });
  const htmls = [scheduleHtml({ schoolName: schoolInfo?.name || school, teacherName: teacher.name, dayLabel: T.longDay(day.day_date), rows })];
  if (people.term) {
    const { rows: [term] } = await db.query(reportsQueries.getTermInSchool, [people.term.term_id, school]);
    for (const b of bookings) {
      for (const id of b.student_ids) {
        htmls.push(...await summaryPages({ teacher, studentId: id, term, schoolInfo, homeroom: teacher.homeroomIds.has(id) }));
      }
    }
  }

  const browser = await launchPDFBrowser();
  try {
    const merged = await PDFDocument.create();
    for (const html of htmls) {
      const part = await PDFDocument.load(await createPDFBuffer(html, { browser }));
      const copied = await merged.copyPages(part, part.getPageIndices());
      copied.forEach((page) => merged.addPage(page));
    }
    return { pdf: Buffer.from(await merged.save()), filename: `Meetings_${safe(day.day_date)}_${safe(teacher.name)}.pdf` };
  } finally {
    await browser.close().catch(() => {});
  }
}

/** Download a day (the office); dayId 'all' is every day. @returns {Promise<{ pdf: Buffer, filename: string }>} */
async function printOfficeDay({ school, eventId, dayId, phones = false }) {
  const state = await S.loadEvent(db, eventId, school);
  if (!state) throw new MeetingError(404, 'NOT_FOUND', 'These meetings were not found');
  const day = dayId === 'all' ? null : state.days.find((d) => d.day_id === dayId);
  if (dayId !== 'all' && !day) throw new MeetingError(404, 'NOT_FOUND', 'No meetings that day');
  const people = await S.loadPeople(db, state.event);
  S.orderBookings(state, people);
  const { rows: [schoolInfo] } = await db.query(reportsQueries.getSchoolInfoByCode, [school]);
  const opts = { schoolName: schoolInfo?.name || school, phones };
  const pdf = await createPDFBuffer(day ? daySheetHtml(state, people, day, opts) : allDaysSheetHtml(state, people, opts));
  return { pdf: Buffer.from(pdf), filename: `Meetings_${day ? safe(day.day_date) : 'All_days'}_All_teachers.pdf` };
}

module.exports = { printDay, printOfficeDay, scheduleHtml, daySheetHtml, allDaysSheetHtml, teacherRows };
