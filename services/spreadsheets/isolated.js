// services/spreadsheets/isolated.js
//
// Reads an uploaded spreadsheet in a process of its own, with little memory and
// little time. Running out of memory can't be caught in Node: it ends the
// process it happens in, and that must not be the server. So a file that beats
// every check in workbook.js costs this child and nothing else.
//
// Only so many run at once; the rest wait their turn, and past that the person
// is asked to try again.

const path = require('path');
const { fork } = require('child_process');

const CHILD = path.join(__dirname, 'child.js');
const MAX_HEAP_MB = 384;
const TIMEOUT_MS = 20_000;
const AT_ONCE = 2;
const MAX_WAITING = 12;

class IsolatedError extends Error {
  /** @param {'CRASHED'|'TIMEOUT'|'UNREADABLE'|'BUSY'|'REFUSED'} reason  @param {{ status: number, code?: string, message: string }} [refusal] */
  constructor(reason, refusal) {
    super(refusal?.message || reason);
    this.reason = reason;
    this.refusal = refusal;
  }
}

let running = 0;
const waiting = [];
const takeTurn = () => new Promise((resolve, reject) => {
  if (running < AT_ONCE) { running += 1; resolve(); return; }
  if (waiting.length >= MAX_WAITING) { reject(new IsolatedError('BUSY')); return; }
  waiting.push(resolve);
});
const endTurn = () => { const next = waiting.shift(); if (next) next(); else running -= 1; };

function inChild(job, file, { timeoutMs, heapMb }) {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD, [], { env: {}, execArgv: [`--max-old-space-size=${heapMb}`], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    let done = false;
    const settle = (act) => { if (done) return; done = true; clearTimeout(timer); child.kill('SIGKILL'); act(); };
    const timer = setTimeout(() => settle(() => reject(new IsolatedError('TIMEOUT'))), timeoutMs);
    child.once('message', (answer) => settle(() => {
      if (answer.ok) resolve(answer.result);
      else reject(answer.refusal ? new IsolatedError('REFUSED', answer.refusal) : new IsolatedError('UNREADABLE'));
    }));
    child.once('error', () => settle(() => reject(new IsolatedError('CRASHED'))));
    child.once('exit', () => settle(() => reject(new IsolatedError('CRASHED'))));
    child.send({ job, file }, (err) => { if (err) settle(() => reject(new IsolatedError('CRASHED'))); });
  });
}

/**
 * @param {'list'|'emails'} job  child.js JOBS
 * @param {{ buffer: Buffer, fileName: string, sheetName?: string }} file
 * @throws {IsolatedError}
 */
async function readIsolated(job, file, { timeoutMs = TIMEOUT_MS, heapMb = MAX_HEAP_MB } = {}) {
  await takeTurn();
  try {
    return await inChild(job, file, { timeoutMs, heapMb });
  } finally {
    endTurn();
  }
}

module.exports = { readIsolated, IsolatedError, AT_ONCE, MAX_WAITING };
