// The text of an uploaded PDF, read on the server (it costs nothing, where
// sending the PDF to the model costs tokens). The PDF is read in a worker
// thread (pdfWorker.js) with a time limit and a memory cap, at most two at a
// time in this process, so one heavy or hostile file can't stall the server.
// Nothing is written to disk.
//
//   extractPdfText(buffer, { maxPages, timeoutMs }) -> { text, pages, pageTexts }
//
// A PDF with more than maxPages pages is counted, not read: pageTexts is []
// and text is ''. Throws PdfReadError for anything that isn't a readable PDF.

const path = require('path');
const { Worker } = require('worker_threads');
const { PDF_TIMEOUT_MS } = require('../../../config/timetableLimits');

const WORKER = path.join(__dirname, 'pdfWorker.js');
const MAX_AT_ONCE = 2;
const WORKER_MEMORY_MB = 256;

class PdfReadError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PdfReadError';
  }
}

// A small queue: at most MAX_AT_ONCE workers at a time.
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

function readInWorker(buffer, maxPages, timeoutMs) {
  return new Promise((resolve, reject) => {
    // A copy the worker owns; the caller's buffer is left alone.
    const data = new Uint8Array(buffer);
    const worker = new Worker(WORKER, {
      workerData: { data, maxPages },
      transferList: [data.buffer],
      resourceLimits: { maxOldGenerationSizeMb: WORKER_MEMORY_MB },
    });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new PdfReadError('Reading the PDF took too long')), timeoutMs);
    worker.once('message', (msg) => {
      if (msg && msg.ok) finish(resolve, msg);
      else finish(reject, new PdfReadError((msg && msg.message) || 'The PDF could not be read'));
    });
    worker.once('error', (err) => finish(reject, new PdfReadError(err.message)));
    worker.once('exit', (code) => finish(reject, new PdfReadError(`The PDF reader stopped (${code})`)));
  });
}

async function extractPdfText(buffer, { maxPages = Infinity, timeoutMs = PDF_TIMEOUT_MS } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new PdfReadError('The PDF is empty');
  await slot();
  try {
    const { pages, pageTexts } = await readInWorker(buffer, Number.isFinite(maxPages) ? maxPages : Number.MAX_SAFE_INTEGER, timeoutMs);
    if (!Number.isInteger(pages) || pages < 1) throw new PdfReadError('The PDF has no pages');
    return { pages, pageTexts, text: pageTexts.join('\n\n') };
  } finally {
    release();
  }
}

module.exports = { extractPdfText, PdfReadError };
