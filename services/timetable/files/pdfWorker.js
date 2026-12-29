// Worker thread: read the text of one PDF with unpdf (PDF.js). Runs off the
// main thread so a heavy or hostile PDF can't hold up the server; the caller
// times it out and caps its memory (extractPdfText.js).
//
// workerData: { data: Uint8Array, maxPages }
// posts:      { ok: true, pages, pageTexts } | { ok: false, message }
// A PDF over maxPages is counted, not read: pageTexts is [].

const { parentPort, workerData } = require('worker_threads');

async function run() {
  // unpdf is an ES module; a worker loads it with Node's own loader.
  const { getDocumentProxy, extractText } = await import('unpdf');
  const pdf = await getDocumentProxy(workerData.data, {
    // PDF.js must never compile code from a document (fonts included).
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    // Errors only: font-data warnings don't matter for reading text.
    verbosity: 0,
  });
  try {
    const pages = pdf.numPages;
    if (pages > workerData.maxPages) return { ok: true, pages, pageTexts: [] };
    const { text } = await extractText(pdf, { mergePages: false });
    return { ok: true, pages, pageTexts: text.map((t) => String(t || '')) };
  } finally {
    if (typeof pdf.destroy === 'function') await Promise.resolve(pdf.destroy()).catch(() => {});
  }
}

run().then(
  (result) => parentPort.postMessage(result),
  (err) => parentPort.postMessage({ ok: false, message: String((err && err.message) || err) }),
);
