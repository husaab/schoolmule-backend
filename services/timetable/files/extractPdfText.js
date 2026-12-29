// The text of an uploaded PDF, read on the server (it costs nothing, where
// sending the PDF to the model costs tokens). A 1 MB file can open up to
// gigabytes, so this process does no PDF work at all: everything happens in a
// child process (pdfChild.js), at most two at a time, each with
//   - a heap cap (READER_HEAP_MB), an RSS watchdog (PDF_READER_MEMORY_MB) and
//     a hard kill at timeoutMs, plus its own deadline 2 s later in case this
//     process can't kill it: these are the guarantee;
//   - first, a quick count of what its zlib streams open up to (pdfBudget.js),
//     which refuses an ordinary Flate bomb before PDF.js reads it;
//   - the text cut to MAX_FILE_TEXT_CHARS before it comes back.
// Running out of memory takes down that child, never the API. Nothing is
// written to disk.
//
//   extractPdfText(buffer, { maxPages, timeoutMs, memoryMb }) -> { text, pages, pageTexts, truncated }
//
// A PDF with more than maxPages pages is counted, not read: pageTexts is []
// and text is ''. Throws PdfTooBigError when the PDF opens up past a cap, and
// PdfReadError for anything else that isn't a readable PDF.

const path = require('path');
const { fork } = require('child_process');
const LIMITS = require('../../../config/timetableLimits');

const CHILD = path.join(__dirname, 'pdfChild.js');
const MAX_AT_ONCE = 2;
// The child ends itself this long after the parent should have killed it.
const CHILD_GRACE_MS = 2000;
// The child's JS heap cap (--max-old-space-size). PDF.js's typed arrays sit
// outside it, under the watchdog's RSS cap (LIMITS.PDF_READER_MEMORY_MB).
const READER_HEAP_MB = 256;

const TOO_BIG = 'The PDF opens up to more than the server will read';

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
    const child = fork(CHILD, [String(memoryMb), String(timeoutMs + CHILD_GRACE_MS)], {
      execArgv: [`--max-old-space-size=${READER_HEAP_MB}`],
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
        child.send({
          data: new Uint8Array(buffer),
          maxPages,
          maxDecodedBytes: LIMITS.PDF_MAX_DECODED_BYTES,
          maxChars: LIMITS.MAX_FILE_TEXT_CHARS,
        });
        return;
      }
      if (msg && msg.ok) finish(resolve, msg);
      else if (msg && msg.tooBig) finish(reject, new PdfTooBigError(TOO_BIG));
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
  await slot();
  try {
    const pages = Number.isFinite(maxPages) ? maxPages : Number.MAX_SAFE_INTEGER;
    const out = await readInChild(buffer, pages, timeoutMs, memoryMb);
    if (!Number.isInteger(out.pages) || out.pages < 1) throw new PdfReadError('The PDF has no pages');
    const pageTexts = Array.isArray(out.pageTexts) ? out.pageTexts.map(String) : [];
    return { pages: out.pages, pageTexts, text: pageTexts.join('\n\n'), truncated: out.truncated === true };
  } finally {
    release();
  }
}

module.exports = { extractPdfText, PdfReadError, PdfTooBigError };
