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
  normalizeDesign,
  designFor,
};
