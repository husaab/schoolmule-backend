// A few slots for the whole process, for the free tool's PDF downloads (each
// one is a headless Chromium). A burst of downloads from many workspaces or
// share links can't open a browser per request: two render at once, four
// more wait their turn, each for up to 10 seconds, and anything past that is
// refused with SlotsBusy (the route answers 503, see
// controllers/timetableExport.controller.js). Excel files and the in-app
// planner's PDFs don't use these slots.
//
//   publicPdf.run(fn) -> fn()'s result, once a slot is free; the slot is
//                        given back however fn ends, a throw included.

const PUBLIC_PDF_CONCURRENCY = 2;
const PUBLIC_PDF_QUEUE = 4;
const PUBLIC_PDF_WAIT_MS = 10 * 1000;
const BUSY = 'Lots of people are downloading right now. Try again in a minute.';

class SlotsBusy extends Error {
  constructor() {
    super(BUSY);
    this.name = 'SlotsBusy';
  }
}

function createSlots({ concurrency, queue, waitMs }) {
  let active = 0;
  const waiting = [];

  function take() {
    if (active < concurrency) {
      active += 1;
      return Promise.resolve();
    }
    if (waiting.length >= queue) return Promise.reject(new SlotsBusy());
    return new Promise((resolve, reject) => {
      const turn = { resolve };
      turn.timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(turn), 1);
        reject(new SlotsBusy());
      }, waitMs);
      if (turn.timer.unref) turn.timer.unref();
      waiting.push(turn);
    });
  }

  /** Hands the slot straight to the next one waiting, else frees it. */
  function give() {
    const next = waiting.shift();
    if (!next) {
      active -= 1;
      return;
    }
    clearTimeout(next.timer);
    next.resolve();
  }

  async function run(fn) {
    await take();
    try {
      return await fn();
    } finally {
      give();
    }
  }

  return {
    run,
    stats: () => ({ active, waiting: waiting.length }),
    limits: () => ({ concurrency, queue, waitMs }),
  };
}

const publicPdf = createSlots({
  concurrency: PUBLIC_PDF_CONCURRENCY,
  queue: PUBLIC_PDF_QUEUE,
  waitMs: PUBLIC_PDF_WAIT_MS,
});

module.exports = {
  createSlots, publicPdf, SlotsBusy, BUSY, PUBLIC_PDF_CONCURRENCY, PUBLIC_PDF_QUEUE, PUBLIC_PDF_WAIT_MS,
};
