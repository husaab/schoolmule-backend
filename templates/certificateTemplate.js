// templates/certificateTemplate.js
//
// One page per student, each a certificate for the view's award (e.g.
// "Academic Excellence"). What it looks like is a design
// (services/certificates/design.js): paper, colours, frame, lettering,
// wording, where the date sits and who signs. The school's logo, the
// principal's signature and the stamp arrive as data URIs.
//
// Every length is a multiple of --u, a hundredth of the page's width, so the
// same layout prints on Letter and on A4.

const { normalizeDesign } = require('../services/certificates/design');
const { fontsFor } = require('../services/certificates/fonts');

const PAPER = {
  letter: { width: '11in', height: '8.5in', unit: '0.11in' },
  a4: { width: '297mm', height: '210mm', unit: '2.97mm' },
};

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const DATA_IMAGE = /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i;
const HTTPS_URL = /^https:\/\/[^\s"'<>]+$/i;

/**
 * Only an image data URI may become an <img src> in a print (the page has no
 * network). The on-screen preview may also point at an https URL.
 */
function imageSources(assets, allowUrls) {
  const ok = (v) => typeof v === 'string' && (DATA_IMAGE.test(v) || (allowUrls && HTTPS_URL.test(v)));
  const src = (v) => (ok(v) ? escapeHtml(v) : null);
  return { logo: src(assets.logo), principalSignature: src(assets.principalSignature), stamp: src(assets.stamp) };
}

/** "Grade 5", "Junior Kindergarten", "Senior Kindergarten"; '' when unknown. */
function gradeLine(grade) {
  const g = String(grade ?? '').trim().toUpperCase();
  if (g === 'JK') return 'Junior Kindergarten';
  if (g === 'SK') return 'Senior Kindergarten';
  return g ? `Grade ${g}` : '';
}

/** A long name is set smaller so it stays on one line. */
function nameSize(name) {
  const length = String(name ?? '').trim().length;
  if (length > 34) return ' longer';
  if (length > 24) return ' long';
  return '';
}

/** The issue date as the design writes it, in the school's timezone. */
function formatIssuedDate(date, format, timeZone) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const zone = (locale, options) => {
    try {
      return new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(d);
    } catch (err) {
      return new Intl.DateTimeFormat(locale, options).format(d); // an unknown timezone
    }
  };
  if (format === 'iso') return zone('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
  if (format === 'dmy') return zone('en-GB', { dateStyle: 'long' });
  return zone('en-US', { dateStyle: 'long' });
}

/** Wording with its blanks ({student}, {grade}, {average}, {award}, {school}, {date}) filled, escaped. */
function fillBlanks(text, values) {
  return escapeHtml(text).replace(/\{(student|grade|average|award|school|date)\}/g, (m, key) => escapeHtml(values[key] ?? ''));
}

/**
 * Each signer as { name, title, signature } with the principal's details
 * filled in. A signature that prints stands in for the name: the line carries
 * one or the other, never both.
 */
function resolveSigners(design, school, assets) {
  return design.signers.map((s) => {
    const signature = s.principal && s.signature ? assets.principalSignature : null;
    const name = signature ? '' : s.name || (s.principal ? school.principal || '' : '');
    // Nobody named and nothing to show: a blank line to sign by hand.
    const title = !name && !signature && s.principal ? 'Authorized Signature' : s.title;
    return { name, title, signature };
  });
}

function certificatePage({ design, school, assets, viewName, viewDescription, student, dateText }) {
  const values = {
    student: student.studentName,
    grade: String(student.grade ?? ''),
    average: student.metric,
    award: viewName,
    school: school.name,
    date: dateText,
  };
  const { logo } = assets;
  const showLogo = logo && design.header !== 'name';
  const showName = design.header === 'name' || design.header === 'both' || !showLogo;
  const header =
    (showLogo ? `<img class="logo" src="${logo}" alt="">` : '') +
    (showName ? `<div class="school${showLogo ? ' small' : ''}">${escapeHtml(school.name)}</div>` : '');

  const title = fillBlanks(design.title || viewName, values);
  const body = fillBlanks(design.body || viewDescription || '', values);
  const grade = design.showGrade ? gradeLine(student.grade) : '';
  const showMetric = design.showMetric && student.metric !== undefined && student.metric !== null && student.metric !== '';

  const dateLabel = design.dateLabel ? `<div class="under">${escapeHtml(design.dateLabel)}</div>` : '';
  const dateCell =
    design.datePosition === 'below'
      ? `<div class="cell"><div class="above"></div><div class="rule"></div>${dateLabel}<div class="value">${escapeHtml(dateText)}</div></div>`
      : `<div class="cell"><div class="above"><span>${escapeHtml(dateText)}</span></div><div class="rule"></div>${dateLabel}</div>`;
  const metricLabel = design.metricLabel ? `${escapeHtml(design.metricLabel)}: ` : '';

  const signers = resolveSigners(design, school, assets)
    .map(
      (s) =>
        `<div class="cell"><div class="above">` +
        (s.signature ? `<img class="signature" src="${s.signature}" alt="">` : '') +
        (s.name ? `<span>${escapeHtml(s.name)}</span>` : '') +
        `</div><div class="rule"></div><div class="under">${escapeHtml(s.title)}</div></div>`,
    )
    .join('');
  const stamp = design.stamp && assets.stamp ? `<div class="stamp"><img src="${assets.stamp}" alt=""></div>` : '';
  const cells = 1 + design.signers.length;
  const corners = design.frame === 'corners' ? '<i class="k k1"></i><i class="k k2"></i><i class="k k3"></i><i class="k k4"></i>' : '';

  return `
    <section class="certificate frame-${design.frame} lettering-${design.lettering} name-${design.nameSize}">
      <div class="frame">${corners}
        <div class="top">${header}</div>
        <div class="middle">
          <div class="title">${title}</div>
          <div class="presented">${fillBlanks(design.presented, values)}</div>
          <div class="student${nameSize(student.studentName)}">${escapeHtml(student.studentName)}</div>
          ${grade ? `<div class="grade">${escapeHtml(grade)}</div>` : ''}
          ${body ? `<div class="body">${body}</div>` : ''}
          ${showMetric ? `<div class="metric">${metricLabel}<strong>${escapeHtml(student.metric)}%</strong></div>` : ''}
        </div>
        <div class="footer${cells >= 3 ? ' three' : ''}">${dateCell}${stamp}${signers}</div>
      </div>
    </section>
  `;
}

// Lengths are written as "4.1U" (4.1 hundredths of the page width).
const units = (css) => css.replace(/(-?\d*\.?\d+)U\b/g, 'calc(var(--u) * $1)');

function styles(design, fontBase) {
  const paper = PAPER[design.paper];
  const fonts = fontsFor(design.lettering, { urlBase: fontBase });
  return `${fonts.css}
  @page { size: ${paper.width} ${paper.height}; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body { font-family: ${fonts.stack}; color: ${design.color}; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  ${units(`
  .certificate {
    --u: ${paper.unit}; --c: ${design.color}; --a: ${design.accent};
    width: ${paper.width}; height: ${paper.height};
    padding: 2.4U; background: #fff; overflow: hidden;
    break-after: page; page-break-after: always;
  }
  .certificate:last-child { break-after: auto; page-break-after: auto; }
  .frame {
    position: relative; height: 100%;
    display: flex; flex-direction: column; align-items: center; justify-content: space-between;
    text-align: center; padding: 3.2U 6U 2.8U;
  }
  .frame-double .frame { border: 0.5U solid var(--c); }
  .frame-double .frame::before { content: ""; position: absolute; inset: 0.7U; border: 0.14U solid var(--a); }
  .frame-corners .frame { border: 0.14U solid var(--c); }
  .k { position: absolute; width: 6.5U; height: 6.5U; border: 0 solid var(--a); }
  .k1 { top: 0.9U; left: 0.9U; border-top-width: 0.5U; border-left-width: 0.5U; }
  .k2 { top: 0.9U; right: 0.9U; border-top-width: 0.5U; border-right-width: 0.5U; }
  .k3 { bottom: 0.9U; left: 0.9U; border-bottom-width: 0.5U; border-left-width: 0.5U; }
  .k4 { bottom: 0.9U; right: 0.9U; border-bottom-width: 0.5U; border-right-width: 0.5U; }
  .certificate.frame-band { padding: 0; }
  .frame-band .frame { padding: 6.4U 8U 5.6U; }
  .frame-band .frame::before, .frame-band .frame::after { content: ""; position: absolute; left: 0; right: 0; height: 2.6U; background: var(--c); }
  .frame-band .frame::before { top: 0; box-shadow: 0 0.4U 0 var(--a); }
  .frame-band .frame::after { bottom: 0; box-shadow: 0 -0.4U 0 var(--a); }

  .top { display: flex; flex-direction: column; align-items: center; }
  .logo { display: block; max-height: 11U; max-width: 36U; width: auto; height: auto; object-fit: contain; }
  .school { font-size: 2.2U; letter-spacing: 0.42U; text-transform: uppercase; font-weight: 700; }
  .school.small { font-size: 1.3U; margin-top: 0.6U; }
  .middle { display: flex; flex-direction: column; align-items: center; width: 100%; }
  .title { font-size: 4.1U; font-weight: 700; line-height: 1.1; }
  .lettering-script .title { font-size: 5.2U; }
  .lettering-script .presented { font-size: 1.9U; }
  .lettering-script .student { font-family: ${fonts.nameStack}; font-size: calc(5.6U * var(--name)); padding-bottom: 0.2U; }
  .lettering-script .student.long { font-size: calc(4.8U * var(--name)); }
  .lettering-script .student.longer { font-size: calc(3.9U * var(--name)); }
  .lettering-script .grade, .lettering-script .body { font-size: 1.85U; }
  .lettering-script .metric, .lettering-script .above { font-size: 2U; }
  .lettering-modern .title { font-weight: 800; text-transform: uppercase; letter-spacing: 0.34U; font-size: 3.6U; }
  .presented { font-size: 1.6U; font-style: italic; margin-top: 2.2U; opacity: 0.8; }
  .student { font-size: calc(4.1U * var(--name)); line-height: 1.15; margin-top: 0.9U; padding: 0 4U 0.7U; min-width: 54%; border-bottom: 0.18U solid var(--a); }
  .student.long { font-size: calc(3.5U * var(--name)); }
  .student.longer { font-size: calc(2.9U * var(--name)); }
  .name-small { --name: 0.85; }
  .name-medium { --name: 1; }
  .name-large { --name: 1.17; }
  .lettering-modern .student { font-weight: 800; }
  .grade { font-size: 1.55U; margin-top: 0.9U; opacity: 0.8; }
  .body { font-size: 1.6U; line-height: 1.55; max-width: 60U; margin-top: 1.8U; }
  .metric { font-size: 1.7U; margin-top: 1.3U; }

  .footer { display: flex; justify-content: space-between; align-items: flex-end; width: 100%; gap: 2U; }
  .cell { flex: 0 1 27U; min-width: 0; }
  .footer.three .cell { flex-basis: 21U; }
  .above { min-height: 2.8U; padding-bottom: 0.55U; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; font-size: 1.65U; line-height: 1.2; }
  .signature { display: block; max-height: 7U; max-width: 22U; width: auto; height: auto; object-fit: contain; }
  .rule { border-top: 0.13U solid var(--c); }
  .under { font-size: 1.1U; letter-spacing: 0.2U; text-transform: uppercase; margin-top: 0.65U; opacity: 0.8; }
  .value { font-size: 1.35U; margin-top: 0.35U; }
  .stamp { flex: 0 0 auto; line-height: 0; }
  .stamp img { width: 10.5U; height: 10.5U; object-fit: contain; }
  `)}`;
}

/**
 * @param {object} p
 * @param {object} [p.design]            a certificate design (normalized here)
 * @param {{ name: string, principal?: string, timezone?: string }} p.school
 * @param {{ logo?: string|null, principalSignature?: string|null, stamp?: string|null }} [p.assets] data URIs
 * @param {string} p.viewName
 * @param {string|null} [p.viewDescription]
 * @param {{ studentName: string, grade: string, metric: number|string }[]} p.students
 * @param {Date} [p.issuedAt]            defaults to now
 * @param {{ fontBase: string }} [p.preview] on-screen preview: fonts are loaded from
 *   `fontBase` (the web app's own copies) and images may be https URLs
 */
function certificateTemplate({ design: rawDesign, school = {}, assets: rawAssets = {}, viewName, viewDescription, students = [], issuedAt, preview = null }) {
  const design = normalizeDesign(rawDesign);
  const assets = imageSources(rawAssets || {}, !!preview);
  const theSchool = { name: String(school.name ?? ''), principal: String(school.principal ?? ''), timezone: school.timezone };
  // A day the design fixes prints as that day wherever the school is.
  const dateText = design.dateFixed
    ? formatIssuedDate(new Date(`${design.dateFixed}T12:00:00Z`), design.dateFormat, 'UTC')
    : formatIssuedDate(issuedAt, design.dateFormat, theSchool.timezone);
  const pages = students
    .map((student) => certificatePage({ design, school: theSchool, assets, viewName, viewDescription, student, dateText }))
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<title>${escapeHtml(viewName)} — Certificates</title>
<style>${styles(design, preview ? preview.fontBase : null)}</style>
</head>
<body>
${pages}
</body>
</html>`;
}

module.exports = certificateTemplate;
module.exports.formatIssuedDate = formatIssuedDate;
module.exports.gradeLine = gradeLine;
