// Child process: read one PDF's text with unpdf (PDF.js). It runs apart from
// the API (extractPdfText.js forks it) so a heavy or hostile PDF can only take
// down this process. A watchdog thread kills the process once it uses more
// memory than its cap; it has to be a thread, since PDF.js can hold the main
// thread for as long as it likes, and PDF.js keeps its buffers outside the
// heap that --max-old-space-size caps.
//
// argv[2]: the memory cap in MB.
// receives: { data: Uint8Array, maxPages }
// sends:    { ok: true, pages, pageTexts } | { ok: false, message }
// A PDF over maxPages is counted, not read: pageTexts is [].

const { Worker } = require('worker_threads');

const capBytes = Number(process.argv[2]) * 1024 * 1024;

const WATCHDOG = `
const { parentPort, workerData } = require('worker_threads');
const check = () => {
  if (process.memoryUsage.rss() > workerData) process.kill(process.pid, 'SIGKILL');
};
check();
parentPort.postMessage('ready');
setInterval(check, 20);
`;

async function read({ data, maxPages }) {
  // unpdf is an ES module; this process loads it with Node's own loader.
  const { getDocumentProxy, extractText } = await import('unpdf');
  const pdf = await getDocumentProxy(data, {
    // PDF.js must never compile code from a document (fonts included).
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    // Errors only: font-data warnings don't matter for reading text.
    verbosity: 0,
  });
  try {
    const pages = pdf.numPages;
    if (pages > maxPages) return { ok: true, pages, pageTexts: [] };
    const { text } = await extractText(pdf, { mergePages: false });
    return { ok: true, pages, pageTexts: text.map((t) => String(t || '')) };
  } finally {
    if (typeof pdf.destroy === 'function') await Promise.resolve(pdf.destroy()).catch(() => {});
  }
}

const watchdog = new Worker(WATCHDOG, { eval: true, workerData: capBytes });
watchdog.unref();
watchdog.once('message', () => {
  process.once('message', (job) => {
    read(job).then(
      (result) => process.send(result, () => process.exit(0)),
      (err) => process.send({ ok: false, message: String((err && err.message) || err) }, () => process.exit(0)),
    );
  });
  process.send({ ready: true });
});
