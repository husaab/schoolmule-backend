// services/certificates/fonts.js
//
// The certificate's fonts as @font-face rules. A print inlines them as data
// URIs (the print page has no network); the on-screen preview points at the
// web app's own copies instead, so a preview answer stays small.
//
// Classic and Modern are the report designer's files (vendor/reportkit/fonts,
// served by the web app from /report-fonts). The script lettering has its own
// (vendor/certificate-fonts, served from /certificate-fonts): keep the two
// folders' certificate files the same in both repos.

const fs = require('fs');
const path = require('path');
const logger = require('../../logger');

const VENDOR = path.join(__dirname, '..', '..', 'vendor');
const SOURCES = {
  report: { dir: path.join(VENDOR, 'reportkit', 'fonts'), web: 'report-fonts' },
  certificate: { dir: path.join(VENDOR, 'certificate-fonts'), web: 'certificate-fonts' },
};

// The subsets the files are cut into (schoolmule/src/reportkit/fonts.ts).
const RANGES = {
  latin:
    'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD',
  'latin-ext':
    'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF',
  arabic:
    'U+0600-06FF, U+0750-077F, U+0870-088E, U+0890-0891, U+0897-08E1, U+08E3-08FF, U+200C-200E, U+2010-2011, U+204F, U+2E41, U+FB50-FDFF, U+FE70-FE74, U+FE76-FEFC',
};

const LATIN = ['latin', 'latin-ext'];
const FAMILIES = {
  baskerville: { family: 'Libre Baskerville', slug: 'libre-baskerville', source: 'report', subsets: LATIN, faces: [[400, 'normal'], [400, 'italic'], [700, 'normal']] },
  mulish: { family: 'Mulish', slug: 'mulish', source: 'report', subsets: LATIN, faces: [[400, 'normal'], [400, 'italic'], [600, 'normal'], [800, 'normal']] },
  cormorant: { family: 'Cormorant Garamond', slug: 'cormorant-garamond', source: 'certificate', subsets: LATIN, faces: [[500, 'normal'], [500, 'italic'], [700, 'normal']] },
  pinyon: { family: 'Pinyon Script', slug: 'pinyon-script', source: 'certificate', subsets: LATIN, faces: [[400, 'normal']] },
  arabic: { family: 'Noto Naskh Arabic', slug: 'noto-naskh-arabic', source: 'report', subsets: ['arabic'], faces: [[400, 'normal'], [700, 'normal']] },
};

const SERIF = "Georgia, 'Times New Roman', serif";
const SANS = 'system-ui, -apple-system, Arial, sans-serif';

/** lettering → the family its text is set in, and (script) the one the student's name is written in. */
const LETTERING_FONTS = {
  classic: { text: 'baskerville', fallback: SERIF },
  modern: { text: 'mulish', fallback: SANS },
  script: { text: 'cormorant', name: 'pinyon', fallback: SERIF },
};

function faces(font, urlBase) {
  const source = SOURCES[font.source];
  const rules = [];
  for (const subset of font.subsets) {
    for (const [weight, style] of font.faces) {
      const file = `${font.slug}-${subset}-${weight}-${style}.woff2`;
      let url;
      if (urlBase !== null) {
        url = `${urlBase}/${source.web}/${file}`;
      } else {
        try {
          url = `data:font/woff2;base64,${fs.readFileSync(path.join(source.dir, file)).toString('base64')}`;
        } catch (err) {
          // A missing file prints in the fallback font rather than failing the PDF.
          logger.warn({ file }, 'certificates: font file missing');
          continue;
        }
      }
      rules.push(
        `@font-face{font-family:'${font.family}';font-style:${style};font-weight:${weight};` +
          `src:url(${url}) format('woff2');unicode-range:${RANGES[subset]};}`,
      );
    }
  }
  return rules.join('\n');
}

const cache = new Map();

// A preview's fonts come from the web app's own origin (or one given here);
// anything else is not a place to load fonts from.
const safeBase = (v) => (typeof v === 'string' && /^(https:\/\/[a-z0-9.-]+(:\d+)?|http:\/\/localhost(:\d+)?)?$/i.test(v) ? v : null);

/**
 * { css, stack, nameStack } for a lettering: the @font-face rules, the
 * font-family value of the text and of the student's name.
 * @param {string} lettering
 * @param {{ urlBase?: string|null }} [options] '' or an origin: load the fonts from
 *   there (the on-screen preview); omitted or null: inline them (a print)
 */
function fontsFor(lettering, { urlBase = null } = {}) {
  const key = LETTERING_FONTS[lettering] ? lettering : 'classic';
  const base = urlBase === null || urlBase === undefined ? null : safeBase(urlBase);
  const cacheKey = `${key}|${base === null ? 'inline' : base}`;
  if (!cache.has(cacheKey)) {
    const spec = LETTERING_FONTS[key];
    const text = FAMILIES[spec.text];
    const name = spec.name ? FAMILIES[spec.name] : null;
    const stack = `'${text.family}', '${FAMILIES.arabic.family}', ${spec.fallback}`;
    cache.set(cacheKey, {
      css: [faces(text, base), name ? faces(name, base) : '', faces(FAMILIES.arabic, base)].filter(Boolean).join('\n'),
      stack,
      nameStack: name ? `'${name.family}', ${stack}` : stack,
    });
  }
  return cache.get(cacheKey);
}

/** A free layout's text fonts → the family each is set in. */
const TEXT_FONT_FAMILIES = { classic: 'baskerville', modern: 'mulish', elegant: 'cormorant', script: 'pinyon' };
const TEXT_FONT_FALLBACK = { classic: SERIF, modern: SANS, elegant: SERIF, script: `'Cormorant Garamond', ${SERIF}` };

/**
 * { css, stacks } for the text fonts a free layout uses: the @font-face rules
 * of just those families, and the font-family value of each.
 */
function fontsForText(fonts, { urlBase = null } = {}) {
  const keys = [...new Set(fonts)].filter((f) => TEXT_FONT_FAMILIES[f]).sort();
  const base = urlBase === null || urlBase === undefined ? null : safeBase(urlBase);
  const cacheKey = `text:${keys.join(',')}|${base === null ? 'inline' : base}`;
  if (!cache.has(cacheKey)) {
    const css = [...keys.map((k) => faces(FAMILIES[TEXT_FONT_FAMILIES[k]], base)), faces(FAMILIES.arabic, base)].filter(Boolean).join('\n');
    cache.set(cacheKey, { css });
  }
  const stacks = Object.fromEntries(
    Object.keys(TEXT_FONT_FAMILIES).map((k) => [k, `'${FAMILIES[TEXT_FONT_FAMILIES[k]].family}', '${FAMILIES.arabic.family}', ${TEXT_FONT_FALLBACK[k]}`]),
  );
  return { css: cache.get(cacheKey).css, stacks };
}

module.exports = { fontsFor, fontsForText, LETTERING_FONTS };
