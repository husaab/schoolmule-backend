// The text of an uploaded PDF, read on the server (it costs nothing, where
// sending the PDF to the model costs tokens). Two guards against a hostile
// PDF, since a 1 MB file can open up to gigabytes:
//   1. Before anything parses it, every compressed stream is opened and
//      counted (pdfBudget.js), keeping nothing: past PDF_MAX_DECODED_BYTES in
//      all, the PDF is refused.
//   2. PDF.js runs in a child process (pdfChild.js) with a memory cap and a
//      time limit, at most two at a time, and is killed outright past either.
//      Running out of memory takes down that child, never the API.
// Nothing is written to disk.
//
//   extractPdfText(buffer, { maxPages, timeoutMs, memoryMb }) -> { text, pages, pageTexts }
//
// A PDF with more than maxPages pages is counted, not read: pageTexts is []
// and text is ''. Throws PdfTooBigError when the PDF opens up past a cap, and
// PdfReadError for anything else that isn't a readable PDF.

const path = require('path');
const { fork } = require('child_process');
const LIMITS = require('../../../config/timetableLimits');
const { decodedSize } = require('./pdfBudget');

const CHILD = path.join(__dirname, 'pdfChild.js');
const MAX_AT_ONCE = 2;
// The child's own JS heap; PDF.js's buffers sit outside it, under the watchdog's cap.
const HEAP_MB = 256;

class PdfReadError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PdfReadError';
  }
}

/** The PDF opens up to more than the server will hold. */
class PdfTooBigError extends PdfReadError {
  constructor(message) {
    super(message);
    this.name = 'PdfTooBigError';
  }
}

// A small queue: at most MAX_AT_ONCE readers at a time.
let running = 0;
const waiting = [];
function slot() {
  if (running < MAX_AT_ONCE) {
    running += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}
function release() {
  const next = waiting.shift();
  if (next) next();
  else running -= 1;
}

function readInChild(buffer, maxPages, timeoutMs, memoryMb) {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD, [String(memoryMb)], {
      execArgv: [`--max-old-space-size=${HEAP_MB}`],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      // None of the server's settings or keys.
      env: { PATH: process.env.PATH || '' },
    });
    let settled = false;
    let timedOut = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fn(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      finish(reject, new PdfReadError('Reading the PDF took too long'));
    }, timeoutMs);
    child.on('message', (msg) => {
      if (msg && msg.ready) {
        child.send({ data: new Uint8Array(buffer), maxPages });
        return;
      }
      if (msg && msg.ok) finish(resolve, msg);
      else finish(reject, new PdfReadError((msg && msg.message) || 'The PDF could not be read'));
    });
    child.once('error', (err) => finish(reject, new PdfReadError(err.message)));
    child.once('exit', (code, signal) => {
      if (timedOut) return;
      // Killed by its watchdog (or the system) for memory, or out of heap.
      if (signal === 'SIGKILL' || signal === 'SIGABRT' || code === 134) {
        finish(reject, new PdfTooBigError('The PDF needed more memory than its reader may use'));
      } else {
        finish(reject, new PdfReadError(`The PDF reader stopped (${signal || code})`));
      }
    });
  });
}

async function extractPdfText(buffer, {
  maxPages = Infinity,
  timeoutMs = LIMITS.PDF_TIMEOUT_MS,
  memoryMb = LIMITS.PDF_READER_MEMORY_MB,
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new PdfReadError('The PDF is empty');
  if ((await decodedSize(buffer, LIMITS.PDF_MAX_DECODED_BYTES)) === Infinity) {
    throw new PdfTooBigError('The PDF opens up to more than the server will read');
  }
  await slot();
  try {
    const pages = Number.isFinite(maxPages) ? maxPages : Number.MAX_SAFE_INTEGER;
    const out = await readInChild(buffer, pages, timeoutMs, memoryMb);
    if (!Number.isInteger(out.pages) || out.pages < 1) throw new PdfReadError('The PDF has no pages');
    return { pages: out.pages, pageTexts: out.pageTexts, text: out.pageTexts.join('\n\n') };
  } finally {
    release();
  }
}

module.exports = { extractPdfText, PdfReadError, PdfTooBigError };
