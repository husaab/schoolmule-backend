const puppeteer = require('puppeteer');
const { PDFDocument } = require('pdf-lib');
const logger = require('../logger');

// What gets printed holds text people typed, and some templates print it as it
// is. This browser runs on the API server, without Chrome's sandbox, so a page
// here is held to what the templates themselves need: it runs no scripts, and
// loads only inlined data and the images a school keeps in our storage
// (Supabase's signed addresses: logo, signatures, stamp). Every other address is
// refused twice: by the page (openPage), and by the browser, which can't find
// any other host (a <link rel="prefetch"> goes out behind the page's back).

const parse = (address, base) => {
  try {
    return new URL(address, base);
  } catch {
    return null;
  }
};

/** Where our storage is, or null when it isn't set. */
const storageUrl = () => parse('/storage/v1/', process.env.SUPABASE_URL);

const INLINE = /^(data|about):/i;

// strict: a page built from names someone outside the school typed (a
// timetable's classes, teachers and rooms) needs no image from our storage
// either, so it loads inlined data alone.
const mayLoad = (url, { strict = false } = {}) => {
  if (INLINE.test(url)) return true;
  if (strict) return false;
  const storage = storageUrl();
  return storage !== null && url.startsWith(storage.href);
};

// Shared launch config — helps when deploying to Vercel or Docker.
function launch() {
  const storage = storageUrl();
  const hosts = ['MAP * ~NOTFOUND', ...(storage ? [`EXCLUDE ${storage.hostname}`] : [])].join(' , ');
  return puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', `--host-resolver-rules=${hosts}`],
  });
}

/**
 * A page of `browser` that runs no scripts and loads only what mayLoad allows
 * (with `strict`, inlined data alone). Nothing opens a page to print any other way.
 */
async function openPage(browser, { strict = false } = {}) {
  const page = await browser.newPage();
  await page.setJavaScriptEnabled(false);
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const allowed = mayLoad(req.url(), { strict });
    // The host only: the rest of an address can hold a token.
    if (!allowed) logger.warn({ host: parse(req.url())?.host }, 'A page being printed asked for something outside our storage; refused');
    (allowed ? req.continue() : req.abort()).catch(() => {}); // the page may be gone by now
  });
  return page;
}

/** Fill the page and wait until its images and fonts are in. */
async function fill(page, html) {
  await page.setContent(html, { waitUntil: 'networkidle0' });
  // A document with its own fonts: wait for them to be decoded too, so the
  // first print never lays out with a fallback font. (Puppeteer's own evaluate
  // works in a page that runs no scripts.)
  if (html.includes('@font-face')) await page.evaluate(() => document.fonts.ready);
}

// Launch a browser for callers that render many PDFs in one flow
// (e.g. bulk report cards). Pass it to createPDFBuffer via
// options.browser and close it yourself when done.
const launchPDFBrowser = launch;

// Chrome needs some element in a header/footer template, even an empty one.
const EMPTY_TEMPLATE = '<span></span>';

// Page furniture (repeating headers/footers). Chrome prints `headerTemplate`
// and `footerTemplate` inside the top/bottom margins of every page; inside
// them `<span class="pageNumber">` and `<span class="totalPages">` are filled
// in. The templates can't load anything over the network, so images and fonts
// in them must be data URIs.
//
// `firstPage: { headerTemplate?, footerTemplate? }` gives page 1 its own
// furniture (a cover page without the running header, say; '' for none).
// Chrome has no per-page templates, so the document is printed twice, once
// with each set, and page 1 of the first-page print is joined to pages 2+ of
// the regular one. Both prints lay out the same HTML at the same size, so
// their pages line up, and page numbers stay those of the whole document.
function chromeFor(headerTemplate, footerTemplate) {
  if (!headerTemplate && !footerTemplate) return {};
  return {
    displayHeaderFooter: true,
    headerTemplate: headerTemplate || EMPTY_TEMPLATE,
    footerTemplate: footerTemplate || EMPTY_TEMPLATE,
  };
}

async function printWithDistinctFirstPage(page, base, options) {
  const { headerTemplate, footerTemplate, firstPage } = options;
  const rest = await page.pdf({ ...base, ...chromeFor(headerTemplate, footerTemplate) });
  const restDoc = await PDFDocument.load(rest);
  const count = restDoc.getPageCount();

  const first = await page.pdf({
    ...base,
    ...chromeFor(
      firstPage.headerTemplate ?? headerTemplate,
      firstPage.footerTemplate ?? footerTemplate,
    ),
    pageRanges: '1',
  });
  const firstDoc = await PDFDocument.load(first);

  const merged = await PDFDocument.create();
  const [cover] = await merged.copyPages(firstDoc, [0]);
  merged.addPage(cover);
  if (count > 1) {
    const indices = Array.from({ length: count - 1 }, (_, i) => i + 1);
    const pages = await merged.copyPages(restDoc, indices);
    pages.forEach((p) => merged.addPage(p));
  }
  return Buffer.from(await merged.save());
}

async function createPDFBuffer(html, options = {}) {
  const {
    format = 'A4',
    landscape = false,
    margin = { top: '40px', bottom: '40px', left: '40px', right: '40px' },
    preferCSSPageSize = false,
    browser: sharedBrowser = null,
    headerTemplate = null,
    footerTemplate = null,
    firstPage = null,
    // true: no requests but data: and about:, not even our storage (openPage's strict).
    lockDown: strict = false,
  } = options;

  // Without a shared browser this launches (and closes) its own —
  // the original per-call behavior. With one, only a page is created,
  // so bulk flows pay a single Chromium launch.
  const ownBrowser = !sharedBrowser;
  const browser = sharedBrowser || await launch();

  let page;
  try {
    page = await openPage(browser, { strict });
    await fill(page, html);

    const base = { format, landscape, printBackground: true, margin, preferCSSPageSize };
    if (firstPage) {
      return await printWithDistinctFirstPage(page, base, { headerTemplate, footerTemplate, firstPage });
    }
    return await page.pdf({ ...base, ...chromeFor(headerTemplate, footerTemplate) });
  } finally {
    // Whatever failed above, a browser started here never stays behind.
    try {
      await page?.close();
    } finally {
      if (ownBrowser) await browser.close();
    }
  }
}

// Render many HTML documents to PDF buffers in a SINGLE browser launch.
// Used by batch flows (e.g. certificate emails) where calling
// createPDFBuffer per item would launch one Chromium per document —
// the dominant cost. Returns buffers in the same order as `htmls`.
async function createPDFBuffers(htmls, options = {}) {
  const {
    landscape = false,
    margin = { top: '40px', bottom: '40px', left: '40px', right: '40px' },
    preferCSSPageSize = false,
  } = options;

  if (!Array.isArray(htmls) || htmls.length === 0) return [];

  const browser = await launch();

  try {
    const buffers = [];
    for (const html of htmls) {
      const page = await openPage(browser);
      try {
        await fill(page, html);
        buffers.push(
          await page.pdf({
            format: 'A4',
            landscape,
            printBackground: true,
            margin,
            preferCSSPageSize,
          }),
        );
      } finally {
        await page.close();
      }
    }
    return buffers;
  } finally {
    await browser.close();
  }
}

// A picture of the page's first screen (a certificate preview for the app,
// which can't show the HTML). `width` and `height` are CSS pixels.
// `fullPage` takes the whole document instead, however tall (a statement
// that runs past one page).
async function createPNGBuffer(html, { width, height, scale = 1, fullPage = false } = {}) {
  const browser = await launch();
  try {
    const page = await openPage(browser);
    await page.setViewport({ width, height, deviceScaleFactor: scale });
    await fill(page, html);
    const shot = fullPage ? { type: 'png', fullPage: true } : { type: 'png', clip: { x: 0, y: 0, width, height } };
    return Buffer.from(await page.screenshot(shot));
  } finally {
    await browser.close();
  }
}

module.exports = { createPDFBuffer, createPDFBuffers, createPNGBuffer, launchPDFBrowser, openPage };
