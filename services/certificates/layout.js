// services/certificates/layout.js
//
// A simple design turned into a free layout: the same certificate as loose
// pieces a person can then move, resize, restyle, add to and delete. It is a
// starting point, laid out by eye to match what the simple design prints on a
// landscape page; nothing reads it back into the simple choices.
//
// Positions and sizes are percent of the page (x and w of its width, y and h
// of its height). Text sizes and line thicknesses are hundredths of the
// page's width, like every length on a certificate.

const { normalizeDesign } = require('./design');

const NAME_SCALE = { small: 0.85, medium: 1, large: 1.17 };
// A landscape page is this many hundredths of its width tall (Letter).
const PAGE_HEIGHT = 77.27;
/** A length in hundredths of the width, as percent of the height. */
const tall = (u) => Math.round((u / PAGE_HEIGHT) * 10000) / 100;

/**
 * @param {object} rawDesign a simple design
 * @param {{ hasLogo?: boolean, hasSignature?: boolean, hasStamp?: boolean }} [has] what the school has on file
 * @returns {object} the design with `layout` set
 */
function toFreeLayout(rawDesign, has = {}) {
  const d = normalizeDesign({ ...rawDesign, layout: null });
  const elements = [];
  let n = 0;
  const add = (type, x, y, w, h, props = {}) => {
    n += 1;
    elements.push({ id: `e${n}`, type, x, y, w, h, ...props });
  };
  const text = (x, y, w, h, value, props = {}) => add('text', x, y, w, h, { text: value, font: bodyFont, size: 1.6, ...props });
  const box = (x, y, w, h, color, thick, fill = 'none') => add('box', x, y, w, h, { color, thick, fill });

  const script = d.lettering === 'script';
  const modern = d.lettering === 'modern';
  const bodyFont = script ? 'elegant' : modern ? 'modern' : 'classic';

  // ── frame ──
  if (d.frame === 'double') {
    box(2.4, 3.1, 95.2, 93.8, 'text', 0.5);
    box(3.6, 4.65, 92.8, 90.7, 'accent', 0.14);
  } else if (d.frame === 'corners') {
    box(2.4, 3.1, 95.2, 93.8, 'text', 0.14);
    const arm = 6.5;
    const armTall = tall(arm);
    const thick = 0.5;
    const thickTall = tall(thick);
    const [left, right, top, bottom] = [3.4, 96.6, 4.4, 95.6];
    for (const [cx, cy] of [[left, top], [right, top], [left, bottom], [right, bottom]]) {
      const atRight = cx === right;
      const atBottom = cy === bottom;
      box(atRight ? cx - arm : cx, atBottom ? cy - thickTall : cy, arm, thickTall, 'accent', 0, 'accent');
      box(atRight ? cx - thick : cx, atBottom ? cy - armTall : cy, thick, armTall, 'accent', 0, 'accent');
    }
  } else if (d.frame === 'band') {
    const band = tall(2.6);
    const strip = tall(0.4);
    box(0, 0, 100, band, 'text', 0, 'text');
    box(0, band, 100, strip, 'accent', 0, 'accent');
    box(0, 100 - band - strip, 100, strip, 'accent', 0, 'accent');
    box(0, 100 - band, 100, band, 'text', 0, 'text');
  }

  // ── top ──
  const showLogo = has.hasLogo && d.header !== 'name';
  if (showLogo) add('image', 36, 8.5, 28, 14.5, { source: 'logo', fit: 'contain' });
  if (!showLogo) text(8, 10.5, 84, 5, '{school}', { size: 2.2, bold: true, caps: true });
  else if (d.header === 'both') text(20, 23.6, 60, 2.8, '{school}', { size: 1.3, bold: true, caps: true });

  // ── middle ──
  text(8, 33.5, 84, 8.5, d.title || '{award}', { size: script ? 5.2 : modern ? 3.6 : 4.1, bold: true, caps: modern, fit: true });
  text(20, 42.5, 60, 3.8, d.presented, { size: script ? 1.9 : 1.6, italic: true });
  const scale = NAME_SCALE[d.nameSize] || 1;
  text(12, 45.6, 76, 8.8, '{student}', {
    font: script ? 'script' : bodyFont,
    size: Math.round((script ? 5.6 : 4.1) * scale * 100) / 100,
    bold: modern,
    fit: true,
  });
  add('line', 27, 53.1, 46, 1.6, { color: 'accent', thick: 0.18 });
  if (d.showGrade) text(30, 54.8, 40, 3.4, '{gradeline}', { size: script ? 1.85 : 1.55 });
  text(14, 58.8, 72, 5.6, d.body || '{message}', { size: script ? 1.85 : 1.6 });
  if (d.showMetric) text(20, 64.3, 60, 4, `${d.metricLabel ? `${d.metricLabel}: ` : ''}{average}%`, { size: script ? 2 : 1.7 });

  // ── bottom: the date, the stamp, the signers ──
  const signers = d.signers.slice(0, 2);
  const three = signers.length === 2;
  const cellW = three ? 21 : 27;
  const dateX = three ? 8.5 : 9;
  const withStamp = d.stamp && has.hasStamp;
  const signerX = three ? [withStamp ? 46.3 : 39.5, 70.5] : [64];
  const lineY = 89;
  const aboveY = 85.6;
  const labelY = 90.3;
  // A date written under its line needs room there: that line sits higher.
  const dateUp = d.datePosition === 'below' ? 2.8 : 0;
  const small = { size: 1.1, caps: true };
  const above = { size: script ? 2 : 1.65 };

  if (d.datePosition === 'above') text(dateX, aboveY, cellW, 3.8, '{date}', above);
  add('line', dateX, lineY - dateUp, cellW, 1.6, { color: 'text', thick: 0.13 });
  if (d.dateLabel) text(dateX, labelY - dateUp, cellW, 2.8, d.dateLabel, small);
  if (d.datePosition === 'below') text(dateX, (d.dateLabel ? labelY + 2.6 : labelY) - dateUp, cellW, 3, '{date}', { size: 1.35 });

  if (withStamp) add('image', three ? 33.2 : 44.75, 79.4, 10.5, 13.6, { source: 'stamp', fit: 'contain' });

  signers.forEach((s, i) => {
    const x = signerX[i];
    const signature = s.principal && s.signature && has.hasSignature;
    const name = s.name || (s.principal ? '{principal}' : '');
    if (signature) add('image', x + cellW / 2 - 9.5, 79, 19, 10.4, { source: 'signature', fit: 'contain' });
    else if (name) text(x, aboveY, cellW, 3.8, name, above);
    add('line', x, lineY, cellW, 1.6, { color: 'text', thick: 0.13 });
    if (s.title) text(x, labelY, cellW, 2.8, s.title, small);
  });

  return normalizeDesign({ ...d, layout: { orientation: 'landscape', elements } });
}

module.exports = { toFreeLayout };
