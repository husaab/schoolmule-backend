// Renders a built schedule document (the same `pages` the PDF template takes)
// as PDF, PNG or Word. PDF and PNG share the HTML template so an image looks
// exactly like the printed page; Word is an editable table per page instead,
// since a minute-proportional layout can't survive being edited in Word.
//
//   scheduleDoc({ sessions, names, view, filter, title, ... }) -> doc
//       the pages, from lessons and names alone (no schedule id, no query):
//       the in-app planner's export and the free timetable generator's.
//   renderSchedulePdf(same args) -> Buffer
//
// Every page Chromium prints runs with JavaScript off and no requests but
// data: and about: (utils/pdfGenerator lockDown), and every name in it is
// HTML-escaped (templates/scheduleTemplate), since the names are typed by
// people outside the school's staff, too.

const {
  AlignmentType,
  Document,
  HeadingLevel,
  Packer,
  PageOrientation,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
} = require('docx');
const JSZip = require('jszip');
const { buildScheduleHtml, DAY_LABELS, SESSION_COLORS, colorFor, toHHMM } = require('../templates/scheduleTemplate');
const { createPDFBuffer, launchPDFBrowser, lockDown } = require('../utils/pdfGenerator');

const EXPORT_FORMATS = ['pdf', 'png', 'docx'];

/** Safe for a filename or zip entry. */
const slug = (value) => String(value || 'schedule').replace(/[^\w.-]+/g, '_');

// ─── Pages from lessons ──────────────────────────────────────────────────

class ScheduleExportError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ScheduleExportError';
    this.status = status;
  }
}

// What the in-app export has always printed for an id it can't name.
const IN_APP_UNKNOWN = { person: 'Unknown teacher', group: 'Unknown class' };

/** [{ id, name }] (in order), a Map or { id: name }, as { byId, order }. */
function nameList(raw) {
  if (raw instanceof Map) return { byId: new Map(raw), order: [...raw.keys()] };
  if (Array.isArray(raw)) {
    const items = raw.filter((x) => x && typeof x.id === 'string');
    return { byId: new Map(items.map((x) => [x.id, x.name])), order: items.map((x) => x.id) };
  }
  if (raw && typeof raw === 'object') return { byId: new Map(Object.entries(raw)), order: Object.keys(raw) };
  return { byId: new Map(), order: [] };
}

const listText = (items) => (items.length <= 1 ? items[0] || '' : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/**
 * The pages of a schedule export, from its lessons and names.
 *
 * sessions: [{ courseId, courseName, classGroupId, classGroupIds?, teacherId, roomId, day, startMin, endMin }]
 * names: {
 *   groups, people, places: [{ id, name }] in the order to list them (or a Map / { id: name }),
 *   activities?: [{ id, name, groupIds }]: lesson names, and the classes of a combined lesson,
 *   days?: [{ iso, label }]: the columns, in order (else the days that have lessons, by weekday name),
 *   unknown?: { person, group }: the name for an id the lists don't have (null: leave it out;
 *     a teacher page is never made for it). Defaults to the in-app "Unknown teacher" / "Unknown class".
 * }
 * view: 'class' (default) | 'teacher' | 'room' | 'day'
 * filter: { classGroupId?, teacherId?, roomId? }: one page only; none found is a 404
 * order: 'name' (default, pages by title) | 'list' (pages in the lists' order)
 * range: { startMin, endMin } of the grid (default: the lessons')
 * emptyTitle: the one page's title when there is nothing to show (default: no pages)
 * footer: words at the foot of every page
 */
function scheduleDoc({
  sessions = [], names = {}, view = 'class', filter = {}, title = '', schoolName = '',
  range = null, order = 'name', emptyTitle = null, footer,
} = {}) {
  const groups = nameList(names.groups);
  const people = nameList(names.people);
  const places = nameList(names.places);
  const activities = new Map((Array.isArray(names.activities) ? names.activities : [])
    .filter((a) => a && typeof a.id === 'string')
    .map((a) => [a.id, a]));
  const unknown = { ...IN_APP_UNKNOWN, ...(names.unknown || {}) };
  const want = filter || {};

  const groupName = (id) => groups.byId.get(id) || unknown.group;
  const personName = (id) => people.byId.get(id) || unknown.person;
  const placeName = (id) => (id ? places.byId.get(id) || null : null);
  const lessonName = (s) => (activities.get(s.courseId) && activities.get(s.courseId).name) || s.courseName;
  /** A combined lesson's classes, else its one class. */
  const groupsOf = (s) => {
    if (Array.isArray(s.classGroupIds) && s.classGroupIds.length) return s.classGroupIds;
    const a = activities.get(s.courseId);
    if (a && Array.isArray(a.groupIds) && a.groupIds.includes(s.classGroupId)) return a.groupIds;
    return [s.classGroupId];
  };
  const groupsText = (ids) => listText(ids.map(groupName).filter(Boolean));

  // The columns: the days given (and any other day a lesson is on), else the days with lessons.
  const lessonDays = [...new Set(sessions.map((s) => s.day))].sort((a, b) => a - b);
  const given = Array.isArray(names.days) ? names.days.filter((d) => d && Number.isInteger(d.iso)) : [];
  const weekday = (iso) => DAY_LABELS[iso - 1] || `Day ${iso}`;
  const days = given.length
    ? [
        ...given.map((d) => ({ iso: d.iso, label: d.label })),
        ...lessonDays.filter((iso) => !given.some((d) => d.iso === iso)).map((iso) => ({ iso, label: weekday(iso) })),
      ].sort((a, b) => a.iso - b.iso)
    : lessonDays.map((iso) => ({ iso, label: weekday(iso) }));

  const cell = (s, secondary, room) => ({
    startMin: s.startMin,
    endMin: s.endMin,
    primaryLabel: lessonName(s),
    secondaryLabel: secondary,
    roomName: room === undefined ? placeName(s.roomId) : room,
  });
  const dayColumns = (subset, secondaryOf, roomOf) =>
    days.map((d) => ({
      label: d.label,
      sessions: subset.filter((s) => s.day === d.iso).map((s) => cell(s, secondaryOf(s), roomOf ? roomOf(s) : undefined)),
    }));
  /** The ids in use, in list order (unlisted ones after) or as first met. */
  const inOrder = (present, list) =>
    order === 'list' ? [...list.order.filter((id) => present.includes(id)), ...present.filter((id) => !list.byId.has(id))] : present;
  const byTitle = (pages) => (order === 'list' ? pages : pages.sort((a, b) => a.title.localeCompare(b.title)));

  let pages;
  if (view === 'teacher') {
    let ids = inOrder([...new Set(sessions.map((s) => s.teacherId))], people);
    if (want.teacherId) ids = ids.filter((id) => id === want.teacherId);
    pages = byTitle(ids
      .filter((id) => personName(id))
      .map((id) => ({
        title: personName(id),
        columns: dayColumns(sessions.filter((s) => s.teacherId === id), (s) => groupsText(groupsOf(s))),
      })));
    if (want.teacherId && pages.length === 0) throw new ScheduleExportError(404, 'Teacher not in this schedule');
  } else if (view === 'room') {
    let ids = inOrder([...new Set(sessions.map((s) => s.roomId).filter(Boolean))], places);
    if (want.roomId) ids = ids.filter((id) => id === want.roomId);
    pages = byTitle(ids
      .filter((id) => placeName(id))
      .map((id) => ({
        title: placeName(id),
        columns: dayColumns(
          sessions.filter((s) => s.roomId === id),
          (s) => [groupsText(groupsOf(s)), personName(s.teacherId)].filter(Boolean).join(' · '),
          () => null,
        ),
      })));
    if (want.roomId && pages.length === 0) throw new ScheduleExportError(404, 'Room not in this schedule');
  } else if (view === 'day') {
    // One page per day; columns are the class groups in list order — the
    // printable master grid.
    const present = new Set(sessions.flatMap(groupsOf));
    const orderedGroups = groups.order.filter((id) => present.has(id));
    pages = days.map((d) => ({
      title: d.label,
      columns: orderedGroups.map((gid) => ({
        label: groupName(gid),
        sessions: sessions
          .filter((s) => s.day === d.iso && groupsOf(s).includes(gid))
          .map((s) => cell(s, personName(s.teacherId))),
      })),
    }));
  } else {
    let ids = inOrder([...new Set(sessions.flatMap(groupsOf))], groups);
    if (want.classGroupId) ids = ids.filter((id) => id === want.classGroupId);
    if (want.classGroupId && ids.length === 0) throw new ScheduleExportError(404, 'Class group not in this schedule');
    pages = byTitle(ids
      .filter((id) => groupName(id))
      .map((id) => ({
        title: groupName(id),
        columns: dayColumns(
          sessions.filter((s) => groupsOf(s).includes(id)),
          (s) => {
            const others = groupsOf(s).filter((g) => g !== id).map(groupName).filter(Boolean);
            return [personName(s.teacherId), others.length ? `with ${listText(others)}` : ''].filter(Boolean).join(' · ');
          },
        ),
      })));
  }
  if (pages.length === 0 && emptyTitle) pages = [{ title: emptyTitle, columns: dayColumns([], () => '') }];

  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  const lessonStart = sessions.length ? Math.min(...sessions.map((s) => s.startMin)) : 8 * 60;
  const lessonEnd = sessions.length ? Math.max(...sessions.map((s) => s.endMin)) : 16 * 60;
  const doc = {
    schoolName: schoolName || '',
    scheduleName: title || '',
    pages,
    rangeStartMin: range && finite(range.startMin) ? range.startMin : lessonStart,
    rangeEndMin: range && finite(range.endMin) ? range.endMin : lessonEnd,
  };
  if (footer) doc.footer = footer;
  return doc;
}

// ─── PDF ─────────────────────────────────────────────────────────────────

const renderPdf = (doc) =>
  createPDFBuffer(buildScheduleHtml(doc), {
    format: 'Letter',
    landscape: true,
    preferCSSPageSize: true,
    margin: { top: 0, bottom: 0, left: 0, right: 0 },
    lockDown: true,
  });

/** A schedule's PDF from its lessons and names alone (scheduleDoc's arguments). */
const renderSchedulePdf = (args) => renderPdf(scheduleDoc(args));

const pdfFile = (buffer, baseName) => ({ buffer, contentType: 'application/pdf', filename: `${slug(baseName)}.pdf`, inline: true });

// ─── PNG ─────────────────────────────────────────────────────────────────

// Letter landscape at CSS 96dpi; rendered at 2x so text stays crisp when zoomed.
const PAGE_VIEWPORT = { width: 1056, height: 816, deviceScaleFactor: 2 };

/**
 * One PNG per page. The template's page margin lives in `@page`, which only
 * applies when printing, so the screen render gets the same margin as padding.
 */
const renderPngs = async (doc) => {
  const browser = await launchPDFBrowser();
  try {
    const images = [];
    for (const page of doc.pages) {
      const html = buildScheduleHtml({ ...doc, pages: [page] }).replace(
        '</style>',
        'body { padding: 0.35in; background: #fff; }\n</style>'
      );
      const tab = await browser.newPage();
      try {
        await lockDown(tab);
        await tab.setViewport(PAGE_VIEWPORT);
        await tab.setContent(html, { waitUntil: 'networkidle0' });
        images.push({ title: page.title, buffer: await tab.screenshot({ type: 'png' }) });
      } finally {
        await tab.close();
      }
    }
    return images;
  } finally {
    await browser.close();
  }
};

// ─── Word ────────────────────────────────────────────────────────────────

const HEADER_FILL = 'F0FDFA';
const TEAL = '0F766E';

// Letter landscape in twips (1/1440 in) with half-inch-ish margins. Widths are
// absolute: percentage-only tables collapse to slivers in some Word viewers.
const PAGE_MARGIN = 504;
const CONTENT_WIDTH = 15840 - 2 * PAGE_MARGIN;
const TIME_COLUMN_WIDTH = 1700;

/**
 * Rows of the table: every distinct start–end pair on the page, in time order.
 * Staggered bells (Grade 1 at 9:00, Grade 5 at 9:05) get rows of their own
 * rather than being merged into a slot that misstates someone's times.
 */
const timeSlots = (columns) => {
  const seen = new Map();
  for (const col of columns) {
    for (const s of col.sessions) seen.set(`${s.startMin}-${s.endMin}`, { startMin: s.startMin, endMin: s.endMin });
  }
  return [...seen.values()].sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
};

const headerCell = (text, width) =>
  new TableCell({
    width: { size: width, type: WidthType.DXA },
    shading: { type: ShadingType.CLEAR, color: 'auto', fill: HEADER_FILL },
    verticalAlign: VerticalAlign.CENTER,
    children: [
      new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text, bold: true })] }),
    ],
  });

const sessionParagraphs = (s) => [
  new Paragraph({ children: [new TextRun({ text: s.primaryLabel, bold: true })] }),
  ...(s.secondaryLabel ? [new Paragraph({ children: [new TextRun({ text: s.secondaryLabel, size: 18 })] })] : []),
  ...(s.roomName
    ? [new Paragraph({ children: [new TextRun({ text: s.roomName, size: 16, italics: true, color: '4B5563' })] })]
    : []),
];

const pageTable = (page) => {
  const timeWidth = TIME_COLUMN_WIDTH;
  const colWidth = Math.floor((CONTENT_WIDTH - timeWidth) / Math.max(page.columns.length, 1));

  const header = new TableRow({
    tableHeader: true,
    children: [headerCell('Time', timeWidth), ...page.columns.map((c) => headerCell(c.label, colWidth))],
  });

  const rows = timeSlots(page.columns).map(
    (slot) =>
      new TableRow({
        cantSplit: true,
        children: [
          new TableCell({
            width: { size: timeWidth, type: WidthType.DXA },
            verticalAlign: VerticalAlign.CENTER,
            children: [
              new Paragraph({
                children: [
                  new TextRun({ text: `${toHHMM(slot.startMin)}–${toHHMM(slot.endMin)}`, size: 18, color: '4B5563' }),
                ],
              }),
            ],
          }),
          ...page.columns.map((col) => {
            const here = col.sessions.filter((s) => s.startMin === slot.startMin && s.endMin === slot.endMin);
            return new TableCell({
              width: { size: colWidth, type: WidthType.DXA },
              // A single class keeps its PDF colour; an empty or shared slot stays white.
              shading:
                here.length === 1
                  ? { type: ShadingType.CLEAR, color: 'auto', fill: colorFor(here[0].primaryLabel, SESSION_COLORS).slice(1) }
                  : undefined,
              children: here.length ? here.flatMap(sessionParagraphs) : [new Paragraph('')],
            });
          }),
        ],
      })
  );

  return new Table({
    width: { size: timeWidth + colWidth * page.columns.length, type: WidthType.DXA },
    columnWidths: [timeWidth, ...page.columns.map(() => colWidth)],
    layout: TableLayoutType.FIXED,
    rows: [header, ...rows],
  });
};

const renderDocx = (doc) =>
  Packer.toBuffer(
    new Document({
      creator: 'SchoolMule',
      title: doc.scheduleName,
      styles: { default: { document: { run: { font: 'Arial', size: 20 } } } },
      sections: doc.pages.map((page) => ({
        properties: {
          page: {
            size: { orientation: PageOrientation.LANDSCAPE, width: 12240, height: 15840 },
            margin: { top: PAGE_MARGIN, bottom: PAGE_MARGIN, left: PAGE_MARGIN, right: PAGE_MARGIN },
          },
        },
        children: [
          new Paragraph({ children: [new TextRun({ text: doc.schoolName, bold: true, size: 28, color: TEAL })] }),
          new Paragraph({ children: [new TextRun({ text: doc.scheduleName, size: 20, color: '6B7280' })] }),
          new Paragraph({
            heading: HeadingLevel.HEADING_1,
            spacing: { after: 160 },
            children: [new TextRun({ text: page.title, bold: true, size: 36, color: '1F2937' })],
          }),
          pageTable(page),
        ],
      })),
    })
  );

// ─── Entry point ─────────────────────────────────────────────────────────

/**
 * doc: { schoolName, scheduleName, pages, rangeStartMin, rangeEndMin }
 * Returns { buffer, contentType, filename, inline }. A multi-page PNG export
 * becomes a zip of one image per page; a single page is a plain .png.
 */
const renderScheduleExport = async (doc, format, baseName) => {
  const base = slug(baseName);
  if (format === 'png') {
    const images = await renderPngs(doc);
    if (images.length === 1) {
      return { buffer: images[0].buffer, contentType: 'image/png', filename: `${base}.png`, inline: false };
    }
    const zip = new JSZip();
    images.forEach((img, i) => zip.file(`${String(i + 1).padStart(2, '0')}_${slug(img.title)}.png`, img.buffer));
    return {
      buffer: await zip.generateAsync({ type: 'nodebuffer' }),
      contentType: 'application/zip',
      filename: `${base}.zip`,
      inline: false,
    };
  }
  if (format === 'docx') {
    return {
      buffer: await renderDocx(doc),
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filename: `${base}.docx`,
      inline: false,
    };
  }
  return pdfFile(await renderPdf(doc), baseName);
};

/** Writes a rendered file to the response. */
const sendFile = (res, file) => {
  res.set('Content-Type', file.contentType);
  res.set('Content-Disposition', `${file.inline ? 'inline' : 'attachment'}; filename="${file.filename}"`);
  return res.send(file.buffer);
};

/** Writes an export to the response; 400s on an unknown format. */
const sendScheduleExport = async (res, doc, format = 'pdf', baseName) => {
  if (!EXPORT_FORMATS.includes(format)) {
    return res.status(400).json({ status: 'failed', message: `format must be one of ${EXPORT_FORMATS.join(', ')}` });
  }
  return sendFile(res, await renderScheduleExport(doc, format, baseName));
};

module.exports = {
  EXPORT_FORMATS,
  ScheduleExportError,
  scheduleDoc,
  renderSchedulePdf,
  renderScheduleExport,
  sendScheduleExport,
  sendFile,
  pdfFile,
};
