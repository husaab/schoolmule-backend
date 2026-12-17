// services/certificates/design.js
//
// A certificate's design: the closed set of choices the template can draw.
// Everything a design holds is checked here before it reaches the page, so a
// stored or requested design can never carry markup or free CSS.

const FRAMES = ['double', 'corners', 'band', 'plain'];
const LETTERINGS = ['classic', 'modern', 'script'];
const PAPERS = ['letter', 'a4'];
const HEADERS = ['auto', 'logo', 'name', 'both'];
const DATE_POSITIONS = ['above', 'below'];
const DATE_FORMATS = ['long', 'dmy', 'iso'];
const NAME_SIZES = ['small', 'medium', 'large'];

// A free layout: the certificate as loose pieces, each placed by hand.
const ORIENTATIONS = ['landscape', 'portrait'];
const ELEMENT_TYPES = ['text', 'image', 'line', 'box'];
const TEXT_FONTS = ['classic', 'modern', 'elegant', 'script'];
const TEXT_ALIGNS = ['left', 'center', 'right'];
const IMAGE_SOURCES = ['logo', 'signature', 'stamp', 'upload'];
const IMAGE_FITS = ['contain', 'cover'];
const COLOR_NAMES = ['text', 'accent'];
const MAX_ELEMENTS = 80;
const ELEMENT_ID = /^[a-z0-9_-]{1,24}$/i;
// A picture a school uploaded for its certificates: <SCHOOL>/certificates/<uuid>.webp
const UPLOAD_PATH = /^[A-Z0-9_]{2,60}\/certificates\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;

const HEX = /^#[0-9a-f]{6}$/i;
const MAX_TEXT = { title: 80, presented: 80, body: 400, name: 60, signerTitle: 40, label: 40 };
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** What every school prints until it has a design of its own. */
const DEFAULT_DESIGN = Object.freeze({
  paper: 'letter',
  // 'auto': the logo when the school has one in School Assets, else its name.
  header: 'auto',
  color: '#1f2937',
  accent: '#9aa5b1',
  frame: 'double',
  lettering: 'classic',
  // How large the student's name is set.
  nameSize: 'medium',
  // '' = the Student View's name / description.
  title: '',
  presented: 'is proudly presented to',
  body: '',
  showGrade: true,
  showMetric: true,
  // The words before the student's average ('' prints the number alone).
  metricLabel: 'Achieved Average',
  datePosition: 'above',
  dateFormat: 'long',
  // The word under the date's line ('' prints none).
  dateLabel: 'Date',
  // 'YYYY-MM-DD' prints that day on every certificate; '' prints the day it is made.
  dateFixed: '',
  // null: the certificate is drawn from the choices above. Otherwise the
  // loose pieces it is drawn from instead ({ orientation, elements }); only
  // paper, colours and the date choices above still apply.
  layout: null,
  // A signer with `principal` takes the name from School Settings and the
  // signature image from School Assets; `name` overrides the name. A
  // signature that prints takes the name's place above the line.
  signers: [{ principal: true, name: '', title: 'Principal', signature: true }],
  stamp: false,
});

/**
 * A school's own look, until Certificate Templates stores it per school.
 * Al Haadi Academy: the navy and gold of its logo (requested 2026-12-16).
 */
const SCHOOL_DESIGNS = Object.freeze({
  ALHAADIACADEMY: { color: '#062f6e', accent: '#d6b25b' },
});

const oneOf = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
const hex = (value, fallback) => (typeof value === 'string' && HEX.test(value) ? value.toLowerCase() : fallback);
const flag = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
const line = (value, max, fallback) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : fallback;
/** A real calendar day as 'YYYY-MM-DD', else ''. */
function day(value) {
  if (typeof value !== 'string' || !ISO_DAY.test(value)) return '';
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : '';
}

const number = (value, min, max, fallback) => {
  const n = typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(n) ? Math.round(Math.min(max, Math.max(min, n)) * 100) / 100 : fallback;
};
/** 'text' or 'accent' (the design's two colours), or a colour of its own. */
const colorRef = (value, fallback) => (COLOR_NAMES.includes(value) ? value : hex(value, fallback));
/** Text that may run over several lines. */
const lines = (value, max) =>
  typeof value === 'string'
    ? value.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trimEnd()).join('\n').trim().slice(0, max)
    : '';

/** One piece of a free layout, or null when it is not one. Positions are percent of the page. */
function normalizeElement(e, taken) {
  if (!e || typeof e !== 'object' || !ELEMENT_TYPES.includes(e.type)) return null;
  if (typeof e.id !== 'string' || !ELEMENT_ID.test(e.id) || taken.has(e.id)) return null;
  const w = number(e.w, 0.5, 100, null);
  const h = number(e.h, 0.5, 100, null);
  const x = number(e.x, 0, 100, null);
  const y = number(e.y, 0, 100, null);
  if (w === null || h === null || x === null || y === null) return null;
  const base = { id: e.id, type: e.type, x, y, w, h };
  if (e.type === 'text') {
    return {
      ...base,
      text: lines(e.text, MAX_TEXT.body),
      font: oneOf(e.font, TEXT_FONTS, 'classic'),
      // In hundredths of the page's width, like every length on a certificate.
      size: number(e.size, 0.6, 14, 1.6),
      bold: flag(e.bold, false),
      italic: flag(e.italic, false),
      caps: flag(e.caps, false),
      align: oneOf(e.align, TEXT_ALIGNS, 'center'),
      color: colorRef(e.color, 'text'),
      // Set smaller, when need be, to stay on one line inside its box.
      fit: flag(e.fit, false),
    };
  }
  if (e.type === 'image') {
    const source = oneOf(e.source, IMAGE_SOURCES, 'logo');
    if (source === 'upload' && !(typeof e.path === 'string' && UPLOAD_PATH.test(e.path))) return null;
    return { ...base, source, ...(source === 'upload' ? { path: e.path } : {}), fit: oneOf(e.fit, IMAGE_FITS, 'contain') };
  }
  if (e.type === 'line') return { ...base, color: colorRef(e.color, 'text'), thick: number(e.thick, 0.03, 3, 0.13) };
  return {
    ...base,
    color: colorRef(e.color, 'text'),
    thick: number(e.thick, 0, 3, 0.2),
    fill: e.fill === 'none' || e.fill === undefined ? 'none' : colorRef(e.fill, 'none'),
  };
}

/** A free layout, or null when the certificate has none. */
function normalizeLayout(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.elements)) return null;
  const taken = new Set();
  const elements = [];
  for (const raw of value.elements.slice(0, MAX_ELEMENTS)) {
    const element = normalizeElement(raw, taken);
    if (!element) continue;
    taken.add(element.id);
    elements.push(element);
  }
  return { orientation: oneOf(value.orientation, ORIENTATIONS, 'landscape'), elements };
}

/** The uploaded pictures a design prints (their storage paths). */
function uploadsOf(design) {
  const elements = design?.layout?.elements || [];
  return [...new Set(elements.filter((e) => e.type === 'image' && e.source === 'upload').map((e) => e.path))];
}

// The page a design prints on: CSS lengths, and CSS pixels at 96 per inch.
const PAGES = {
  letter: { long: '11in', short: '8.5in', longPx: 1056, shortPx: 816, unitLong: '0.11in', unitShort: '0.085in' },
  a4: { long: '297mm', short: '210mm', longPx: 1123, shortPx: 794, unitLong: '2.97mm', unitShort: '2.1mm' },
};
/**
 * { width, height, unit, px: { width, height } }. `unit` is a hundredth of
 * the page's width. Only a free layout can be portrait.
 */
function pageOf(design) {
  const p = PAGES[design.paper] || PAGES.letter;
  const portrait = design.layout?.orientation === 'portrait';
  return portrait
    ? { width: p.short, height: p.long, unit: p.unitShort, px: { width: p.shortPx, height: p.longPx } }
    : { width: p.long, height: p.short, unit: p.unitLong, px: { width: p.longPx, height: p.shortPx } };
}

function normalizeSigners(value) {
  if (!Array.isArray(value) || value.length === 0) return DEFAULT_DESIGN.signers.map((s) => ({ ...s }));
  return value.slice(0, 2).map((s) => ({
    principal: flag(s?.principal, false),
    name: line(s?.name, MAX_TEXT.name, ''),
    title: line(s?.title, MAX_TEXT.signerTitle, ''),
    signature: flag(s?.signature, false),
  }));
}

/** A complete, safe design from any input; unknown or bad values fall back to the default. */
function normalizeDesign(input = {}) {
  const d = input && typeof input === 'object' ? input : {};
  const base = DEFAULT_DESIGN;
  return {
    paper: oneOf(d.paper, PAPERS, base.paper),
    header: oneOf(d.header, HEADERS, base.header),
    color: hex(d.color, base.color),
    accent: hex(d.accent, base.accent),
    frame: oneOf(d.frame, FRAMES, base.frame),
    lettering: oneOf(d.lettering, LETTERINGS, base.lettering),
    nameSize: oneOf(d.nameSize, NAME_SIZES, base.nameSize),
    title: line(d.title, MAX_TEXT.title, base.title),
    presented: line(d.presented, MAX_TEXT.presented, base.presented),
    body: line(d.body, MAX_TEXT.body, base.body),
    showGrade: flag(d.showGrade, base.showGrade),
    showMetric: flag(d.showMetric, base.showMetric),
    metricLabel: line(d.metricLabel, MAX_TEXT.label, base.metricLabel),
    datePosition: oneOf(d.datePosition, DATE_POSITIONS, base.datePosition),
    dateFormat: oneOf(d.dateFormat, DATE_FORMATS, base.dateFormat),
    dateLabel: line(d.dateLabel, MAX_TEXT.label, base.dateLabel),
    dateFixed: day(d.dateFixed),
    signers: normalizeSigners(d.signers),
    stamp: flag(d.stamp, base.stamp),
    layout: normalizeLayout(d.layout),
  };
}

/** The design a school's certificates print with; `overrides` are per-request choices (paper). */
function designFor(schoolCode, overrides = {}) {
  const school = SCHOOL_DESIGNS[String(schoolCode || '').toUpperCase()] || {};
  const picked = Object.fromEntries(Object.entries(overrides || {}).filter(([, v]) => v !== undefined && v !== null));
  return normalizeDesign({ ...DEFAULT_DESIGN, ...school, ...picked });
}

module.exports = {
  DEFAULT_DESIGN,
  SCHOOL_DESIGNS,
  FRAMES,
  LETTERINGS,
  PAPERS,
  HEADERS,
  DATE_POSITIONS,
  DATE_FORMATS,
  NAME_SIZES,
  ORIENTATIONS,
  TEXT_FONTS,
  IMAGE_SOURCES,
  UPLOAD_PATH,
  MAX_ELEMENTS,
  normalizeLayout,
  uploadsOf,
  pageOf,
  normalizeDesign,
  designFor,
};
