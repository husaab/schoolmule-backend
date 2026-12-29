// Child process: everything heavy about one uploaded PDF. extractPdfText.js
// forks it, so a heavy or hostile PDF can only take down this process; the
// API itself never parses or inflates a PDF.
//   1. pdfBudget.js counts what the zlib streams open up to; past the limit
//      the PDF is refused before PDF.js sees it. This is only a fast path for
//      ordinary bombs: PDF.js reads some streams zlib refuses.
//   2. unpdf (PDF.js) reads the text of each page.
//   3. The text is cut to maxChars before it is sent back.
// The guarantee is the caps: the heap cap the parent sets, and a watchdog
// thread that kills the process once its RSS passes the cap (checked every
// WATCHDOG_POLL_MS) and ends it once it has run past its deadline. It has to be a thread: PDF.js
// can hold the main thread for as long as it likes, and keeps its buffers
// outside the heap that --max-old-space-size caps. The process also ends when
// the API goes away (IPC disconnect).
//
// argv[2]: the memory cap in MB.  argv[3]: the deadline in ms.
// receives: { data: Uint8Array, maxPages, maxDecodedBytes, maxChars }
// sends:    { ready: true }, then one of
//           { ok: true, pages, pageTexts, truncated }   (over maxPages: counted, pageTexts [])
//           { ok: false, tooBig: true }                 (opens up past maxDecodedBytes)
//           { ok: false, message }

const { Worker } = require('worker_threads');
const { decodedSize } = require('./pdfBudget');

// The RSS cap (LIMITS.PDF_READER_MEMORY_MB, from the parent) and how often the watchdog checks it.
const RSS_CAP_BYTES = Number(process.argv[2]) * 1024 * 1024;
const WATCHDOG_POLL_MS = 10;
const deadlineMs = Number(process.argv[3]);

// SIGKILL for memory (the parent reads it as "too big"); SIGTERM for time.
const WATCHDOG = `
const { parentPort, workerData } = require('worker_threads');
const started = Date.now();
const check = () => {
  if (process.memoryUsage.rss() > workerData.capBytes) process.kill(process.pid, 'SIGKILL');
  if (Date.now() - started > workerData.deadlineMs) process.kill(process.pid, 'SIGTERM');
};
check();
parentPort.postMessage('ready');
setInterval(check, workerData.pollMs);
`;

/** The page texts with at most `maxChars` characters in all. */
function cut(pageTexts, maxChars) {
  let room = maxChars;
  let truncated = false;
  const out = pageTexts.map((t) => {
    if (t.length <= room) {
      room -= t.length;
      return t;
    }
    truncated = true;
    const kept = t.slice(0, room);
    room = 0;
    return kept;
  });
  return { pageTexts: out, truncated };
}

async function read({ data, maxPages, maxDecodedBytes, maxChars }) {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if ((await decodedSize(buffer, maxDecodedBytes)) === Infinity) return { ok: false, tooBig: true };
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
    if (pages > maxPages) return { ok: true, pages, pageTexts: [], truncated: false };
    const { text } = await extractText(pdf, { mergePages: false });
    return { ok: true, pages, ...cut(text.map((t) => String(t || '')), maxChars) };
  } finally {
    if (typeof pdf.destroy === 'function') await Promise.resolve(pdf.destroy()).catch(() => {});
  }
}

process.on('disconnect', () => process.exit(1));

const watchdog = new Worker(WATCHDOG, { eval: true, workerData: { capBytes: RSS_CAP_BYTES, deadlineMs, pollMs: WATCHDOG_POLL_MS } });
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
