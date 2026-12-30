// services/spreadsheets/isolated.js
//
// Reads an uploaded spreadsheet in a process of its own, with little memory and
// little time. Running out of memory can't be caught in Node: it ends the
// process it happens in, and that must not be the server. So a file that beats
// every check in workbook.js costs this child and nothing else.
//
// Each kind of upload has a queue of its own, so one can't hold up the other. A
// turn is for all the files dropped together: they are read one after another,
// or refused as busy before the first one is.

const path = require('path');
const fs = require('fs/promises');
const { fork, execFile } = require('child_process');

const CHILD = path.join(__dirname, 'child.js');
const MAX_HEAP_MB = 256;
const MAX_MEMORY_MB = 400; // of the whole process: the heap's limit doesn't cover buffers and strings on their way
const LOOK_EVERY_MS = 200;
const TIMEOUT_MS = 15_000;
const MAX_WAITING = 4;

class IsolatedError extends Error {
  /** @param {'CRASHED'|'MEMORY'|'TIMEOUT'|'UNREADABLE'|'BUSY'|'REFUSED'} reason  @param {{ status: number, code?: string, message: string }} [refusal] */
  constructor(reason, refusal) {
    super(refusal?.message || reason);
    this.reason = reason;
    this.refusal = refusal;
  }
}

/** So many turns at once, so many waiting, and past that BUSY. `atOnce` is asked each time. */
function queue(atOnce) {
  let running = 0;
  const waiting = [];
  const start = () => new Promise((resolve, reject) => {
    if (running < atOnce()) { running += 1; resolve(); return; }
    if (waiting.length >= MAX_WAITING) { reject(new IsolatedError('BUSY')); return; }
    waiting.push(resolve);
  });
  const end = () => { const next = waiting.shift(); if (next) next(); else running -= 1; };
  return async (work) => { await start(); try { return await work(); } finally { end(); } };
}
const parsers = () => { const n = Number(process.env.LIST_IMPORT_PARSERS); return Number.isInteger(n) && n > 0 ? Math.min(n, 8) : 1; };
const QUEUES = { list: queue(parsers), emails: queue(() => 1) };

/** A process's memory in megabytes, or null when it can't be told (it has just ended). */
async function memoryOf(pid) {
  try {
    if (process.platform === 'linux') return Number(/VmRSS:\s+(\d+)/.exec(await fs.readFile(`/proc/${pid}/status`, 'utf8'))[1]) / 1024;
    return await new Promise((resolve) => { execFile('ps', ['-o', 'rss=', '-p', String(pid)], (err, out) => resolve(err ? null : Number(out) / 1024)); });
  } catch {
    return null;
  }
}

/** One file in one child -> the parts it sent. */
function readInChild(job, file, { timeoutMs = TIMEOUT_MS, heapMb = MAX_HEAP_MB, memoryMb = MAX_MEMORY_MB } = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD, [], { env: {}, execArgv: [`--max-old-space-size=${heapMb}`, '--max-semi-space-size=16'], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const parts = [];
    let done = false;
    let timer;
    let watch;
    const settle = (act) => { if (done) return; done = true; clearTimeout(timer); clearInterval(watch); child.kill('SIGKILL'); act(); };
    const fail = (reason, refusal) => settle(() => reject(new IsolatedError(reason, refusal)));
    timer = setTimeout(() => fail('TIMEOUT'), timeoutMs);
    watch = setInterval(async () => { if ((await memoryOf(child.pid)) > memoryMb) fail('MEMORY'); }, LOOK_EVERY_MS);
    child.on('message', (message) => {
      if (!message.done) parts.push(message.part);
      else if (!message.failed) settle(() => resolve(parts));
      else if (message.refusal) fail('REFUSED', message.refusal);
      else fail('UNREADABLE');
    });
    child.once('error', () => fail('CRASHED'));
    child.once('exit', () => fail('CRASHED'));
    child.send({ job, file }, (err) => { if (err) fail('CRASHED'); });
  });
}

/**
 * Takes one turn in a job's queue for everything `work` reads.
 * @param {'list'|'emails'} job  child.js JOBS
 * @param {(read: (file: { buffer: Buffer, fileName: string, sheetName?: string }, limits?: object) => Promise<Array>) => Promise<T>} work
 * @returns {Promise<T>}
 * @throws {IsolatedError} BUSY before `work` has begun; `read` throws the others
 * @template T
 */
const inTurn = (job, work) => QUEUES[job](() => work((file, limits) => readInChild(job, file, limits)));

module.exports = { inTurn, IsolatedError, MAX_WAITING, TIMEOUT_MS };
