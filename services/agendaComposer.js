// services/agendaComposer.js
//
// The agenda's shared brain: computes the deterministic page sequence
// (the "manifest") and renders any generated page's HTML. Both the live
// preview endpoints and the PDF assembler consume this, so what the
// editor shows is exactly what prints.
//
// Every generated page is one fixed-size 8.5x11in block (= one PDF page),
// and every uploaded custom page's page_count is stored at upload time,
// so global page numbers are computable before any rendering happens.

const db = require('../config/database');
const agendaQueries = require('../queries/agenda.queries');
const schoolCalendarQueries = require('../queries/schoolCalendar.queries');
const {
  academicMonthSequence,
  academicYearToRange,
  schoolWeeksForMonth,
} = require('../utils/agendaCalendar');
const { wrapAgendaDocument } = require('./../templates/agendaBaseTemplate');
const { getMonthOverviewPageHTML, MONTH_OVERVIEW_CSS } = require('../templates/agendaMonthOverviewTemplate');
const { getWeeklyPageHTML, WEEKLY_CSS } = require('../templates/agendaWeeklyTemplate');
const { getNotesPageHTML, NOTES_CSS } = require('../templates/agendaNotesTemplate');
const { getEvaluationPageHTML, EVALUATION_CSS } = require('../templates/agendaEvaluationTemplate');

const ALL_AGENDA_CSS = [MONTH_OVERVIEW_CSS, WEEKLY_CSS, NOTES_CSS, EVALUATION_CSS].join('\n');

/**
 * Load everything needed to compose an agenda:
 * agenda row + months config + custom pages + calendar events for the year.
 * Returns null if the agenda doesn't exist.
 */
async function loadAgendaBundle(agendaId) {
  const { rows: agendaRows } = await db.query(agendaQueries.selectAgendaById, [agendaId]);
  if (agendaRows.length === 0) return null;
  const agenda = agendaRows[0];

  const [{ rows: months }, { rows: customPages }] = await Promise.all([
    db.query(agendaQueries.selectAgendaMonths, [agendaId]),
    db.query(agendaQueries.selectCustomPages, [agendaId]),
  ]);

  const range = academicYearToRange(agenda.academic_year);
  // Agendas are keyed by their own academic_year label, independent of
  // whatever school year the requesting session currently has selected, so
  // this intentionally passes no school_year_id (null is year-agnostic —
  // matched purely by date range, same as before school-year scoping).
  const { rows: events } = await db.query(
    schoolCalendarQueries.selectEventsBySchoolAndRange,
    [agenda.school, range.from, range.to, null]
  );

  return { agenda, months, customPages, events };
}

/** Calendar events overlapping a given month, mapped to template shape. */
function eventsForMonth(events, year, month) {
  const pad = (n) => String(n).padStart(2, '0');
  const monthStart = `${year}-${pad(month)}-01`;
  const monthEnd = `${year}-${pad(month)}-31`;
  return events
    .filter((e) => {
      const start = toIso(e.start_date);
      const end = toIso(e.end_date) || start;
      return start <= monthEnd && end >= monthStart;
    })
    .map((e) => ({
      title: e.title,
      startDate: toIso(e.start_date),
      endDate: toIso(e.end_date),
      isSchoolClosed: e.is_school_closed,
    }));
}

const DEFAULT_STAMP_STYLE = { background: '#ffffff', opacity: 0.82 };

/** Dark text on light chips, white text on dark chips. */
function stampTextColor(backgroundHex) {
  let value = backgroundHex.slice(1);
  if (value.length === 3) value = value.split('').map((c) => c + c).join('');
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 140 ? '#262626' : '#ffffff';
}

/**
 * Resolve numbering for one source page of an uploaded document:
 * per-page override (stamp_config.pages[index]) beats the document
 * default (show_page_number + stamp_config.style) beats built-ins.
 */
function resolveStamp(page, sourcePageIndex) {
  const config = page.stamp_config || {};
  const docStyle = config.style || {};
  const override = (config.pages && config.pages[String(sourcePageIndex)]) || {};

  const enabled = override.enabled !== undefined
    ? override.enabled !== false
    : page.show_page_number !== false;
  const background = override.background || docStyle.background || DEFAULT_STAMP_STYLE.background;
  const opacity = override.opacity !== undefined
    ? Number(override.opacity)
    : (docStyle.opacity !== undefined ? Number(docStyle.opacity) : DEFAULT_STAMP_STYLE.opacity);

  return {
    stampNumber: enabled,
    stampStyle: { background, opacity, textColor: stampTextColor(background) },
  };
}

/** pg returns DATE columns as JS Dates; normalize to YYYY-MM-DD strings. */
function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/**
 * Compute the full page sequence with global page numbers.
 *
 * Returns { totalPages, items } where each item is exactly ONE output page:
 *  - custom pages expand to one item per source page (sourcePageIndex)
 *  - generated kinds: 'monthOverview' | 'weekly' | 'notes' | 'evaluation'
 * Every item has: seq (1-based), kind, pageNumber (= seq), numbered
 * (false for custom pages — externally designed pages carry no number).
 */
function computeSequence({ agenda, months, customPages }) {
  const monthSeq = academicMonthSequence(
    agenda.academic_year,
    agenda.start_month,
    agenda.end_month
  );
  const monthNumbersInRange = new Set(monthSeq.map((m) => m.month));

  const slots = { intro: [], month: new Map(), closing: [] };
  for (const page of customPages) {
    if (page.anchor === 'month') {
      // Pages anchored to a month outside the agenda's range are held out
      // of the book (kept in DB so shrinking/expanding the range is lossless).
      if (!monthNumbersInRange.has(page.anchor_month)) continue;
      if (!slots.month.has(page.anchor_month)) slots.month.set(page.anchor_month, []);
      slots.month.get(page.anchor_month).push(page);
    } else {
      slots[page.anchor].push(page);
    }
  }

  const quotesByMonth = new Map(months.map((m) => [m.month, Array.isArray(m.quotes) ? m.quotes : []]));

  const items = [];
  const pushCustom = (pages) => {
    for (const page of pages) {
      const pageFrom = page.page_from || 0;
      const excludedSet = new Set(
        Array.isArray(page.excluded_pages) ? page.excluded_pages.map(Number) : []
      );
      for (let i = 0; i < page.page_count; i++) {
        items.push({
          kind: 'custom',
          // Hidden-but-restorable: stays in the manifest as a placeholder
          // (no page number, skipped by the assembler)
          excluded: excludedSet.has(pageFrom + i),
          pageId: page.page_id,
          title: page.title,
          fileType: page.file_type,
          filePath: page.file_path,
          mimeType: page.mime_type,
          fitMode: page.fit_mode || 'contain',
          zoom: page.zoom !== undefined ? Number(page.zoom) : 1,
          zoomY: page.zoom_y !== undefined && page.zoom_y !== null ? Number(page.zoom_y) : null,
          offsetX: page.offset_x !== undefined ? Number(page.offset_x) : 0,
          offsetY: page.offset_y !== undefined ? Number(page.offset_y) : 0,
          // Absolute page index within the source FILE (rows produced by
          // splitting share a file and cover different ranges of it)
          sourcePageIndex: pageFrom + i,
          // Slice-relative position for display ("page 2 of this item")
          sliceIndex: i,
          sourcePageCount: page.page_count,
          anchor: page.anchor,
          anchorMonth: page.anchor_month,
          numbered: false,
          // Print the global page number as a chip on this uploaded page
          // (per-page toggle + style; generated pages use their footer).
          // stamp_config.pages is keyed by ABSOLUTE source index so split
          // halves keep their per-page settings.
          ...resolveStamp(page, pageFrom + i),
        });
      }
    }
  };

  pushCustom(slots.intro);

  for (const { year, month } of monthSeq) {
    pushCustom(slots.month.get(month) || []);
    items.push({ kind: 'monthOverview', year, month, numbered: true });

    const weeks = schoolWeeksForMonth(year, month);
    const quotes = quotesByMonth.get(month) || [];
    weeks.forEach((week, weekIndex) => {
      items.push({
        kind: 'weekly',
        year,
        month,
        week,
        weekIndex,
        quote: quotes.length > 0 ? quotes[weekIndex % quotes.length] : '',
        numbered: true,
      });
      if (agenda.include_notes_page) {
        items.push({ kind: 'notes', year, month, weekIndex, numbered: true });
      }
    });

    items.push({ kind: 'evaluation', year, month, numbered: true });
  }

  pushCustom(slots.closing);

  // seq is positional over ALL items (stable keys/anchors, including
  // hidden placeholders); pageNumber counts only pages that print.
  let printedCount = 0;
  items.forEach((item, index) => {
    item.seq = index + 1;
    if (item.excluded) {
      item.pageNumber = null;
      item.stampNumber = false;
    } else {
      printedCount += 1;
      item.pageNumber = printedCount;
    }
  });

  return { totalPages: printedCount, items };
}

/**
 * Render one generated (non-custom) manifest item to its inner .page HTML.
 */
function renderGeneratedPage(bundle, item) {
  const { agenda, events } = bundle;
  const footerText = agenda.footer_text || '';

  switch (item.kind) {
    case 'monthOverview':
      return getMonthOverviewPageHTML({
        year: item.year,
        month: item.month,
        events: eventsForMonth(events, item.year, item.month),
        footerText,
        pageNumber: item.pageNumber,
      });
    case 'weekly':
      return getWeeklyPageHTML({
        year: item.year,
        month: item.month,
        week: item.week,
        quote: item.quote,
        closedDays: eventsForMonth(events, item.year, item.month).filter((e) => e.isSchoolClosed),
        footerText,
        pageNumber: item.pageNumber,
      });
    case 'notes':
      return getNotesPageHTML({ footerText, pageNumber: item.pageNumber });
    case 'evaluation':
      return getEvaluationPageHTML({
        subjects: Array.isArray(agenda.evaluation_subjects) ? agenda.evaluation_subjects : [],
        wording: agenda.report_wording,
        footerText,
        pageNumber: item.pageNumber,
      });
    default:
      throw new Error(`Unknown generated page kind: ${item.kind}`);
  }
}

/**
 * Render a complete standalone HTML document for a single generated page
 * (used by the live preview's iframe srcdoc).
 */
function renderGeneratedPageDocument(bundle, item) {
  return wrapAgendaDocument(renderGeneratedPage(bundle, item), ALL_AGENDA_CSS, bundle.agenda.theme);
}

/**
 * Render one month's generated pages as a single printable HTML document
 * (used by the assembler: one Puppeteer render per month).
 * Returns { html, expectedPageCount }.
 */
function renderMonthDocument(bundle, manifest, month) {
  const monthItems = manifest.items.filter(
    (item) => item.kind !== 'custom' && item.month === month
  );
  const pages = monthItems.map((item) => renderGeneratedPage(bundle, item));
  return {
    html: wrapAgendaDocument(pages, ALL_AGENDA_CSS, bundle.agenda.theme),
    expectedPageCount: monthItems.length,
    items: monthItems,
  };
}

module.exports = {
  loadAgendaBundle,
  computeSequence,
  renderGeneratedPage,
  renderGeneratedPageDocument,
  renderMonthDocument,
  eventsForMonth,
  ALL_AGENDA_CSS,
};
