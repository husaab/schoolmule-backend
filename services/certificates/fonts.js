// services/certificates/fonts.js
//
// The certificate's fonts as @font-face rules with data URIs (the print page
// has no network). They are the report designer's own files
// (vendor/reportkit/fonts), so a certificate and a report card share type.

const fs = require('fs');
const path = require('path');
const logger = require('../../logger');

const FONT_DIR = path.join(__dirname, '..', '..', 'vendor', 'reportkit', 'fonts');

// The subsets the report fonts are cut into (schoolmule/src/reportkit/fonts.ts).
const RANGES = {
  latin:
    'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD',
  'latin-ext':
    'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF',
  arabic:
    'U+0600-06FF, U+0750-077F, U+0870-088E, U+0890-0891, U+0897-08E1, U+08E3-08FF, U+200C-200E, U+2010-2011, U+204F, U+2E41, U+FB50-FDFF, U+FE70-FE74, U+FE76-FEFC',
};

const ARABIC = { family: 'Noto Naskh Arabic', slug: 'noto-naskh-arabic', subsets: ['arabic'], faces: [[400, 'normal'], [700, 'normal']] };

/** lettering → the family its text is set in, and the faces the template uses. */
const LETTERING_FONTS = {
  classic: {
    family: 'Libre Baskerville',
    slug: 'libre-baskerville',
    subsets: ['latin', 'latin-ext'],
    faces: [[400, 'normal'], [400, 'italic'], [700, 'normal']],
    fallback: "Georgia, 'Times New Roman', serif",
  },
  modern: {
    family: 'Mulish',
    slug: 'mulish',
    subsets: ['latin', 'latin-ext'],
    faces: [[400, 'normal'], [400, 'italic'], [600, 'normal'], [800, 'normal']],
    fallback: 'system-ui, -apple-system, Arial, sans-serif',
  },
};

const cache = new Map();

function faces(font) {
  const rules = [];
  for (const subset of font.subsets) {
    for (const [weight, style] of font.faces) {
      const file = `${font.slug}-${subset}-${weight}-${style}.woff2`;
      try {
        const data = fs.readFileSync(path.join(FONT_DIR, file)).toString('base64');
        rules.push(
          `@font-face{font-family:'${font.family}';font-style:${style};font-weight:${weight};` +
            `src:url(data:font/woff2;base64,${data}) format('woff2');unicode-range:${RANGES[subset]};}`,
        );
      } catch (err) {
        // A missing file prints in the fallback font rather than failing the PDF.
        logger.warn({ file }, 'certificates: font file missing');
      }
    }
  }
  return rules.join('\n');
}

/** { css, stack } for a lettering: the @font-face rules and the font-family value. */
function fontsFor(lettering) {
  const key = LETTERING_FONTS[lettering] ? lettering : 'classic';
  if (!cache.has(key)) {
    const font = LETTERING_FONTS[key];
    cache.set(key, {
      css: `${faces(font)}\n${faces(ARABIC)}`,
      stack: `'${font.family}', '${ARABIC.family}', ${font.fallback}`,
    });
  }
  return cache.get(key);
}

module.exports = { fontsFor, LETTERING_FONTS };
