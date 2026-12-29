// The free tool's PDF renders share a few slots for the whole process: two
// render at once, four more wait (each up to 10 seconds), and anything past
// that is refused with SlotsBusy, which the route turns into a 503.

const {
  createSlots, publicPdf, SlotsBusy, PUBLIC_PDF_CONCURRENCY, PUBLIC_PDF_QUEUE, PUBLIC_PDF_WAIT_MS,
} = require('../../../../services/timetable/pdfSlots');

/** A job that runs until it is told to finish. */
function gate() {
  let finish;
  let fail;
  const started = jest.fn();
  const job = () => {
    started();
    return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  };
  return { job, started, finish: (v) => finish(v), fail: (e) => fail(e) };
}

const settle = () => new Promise((r) => setImmediate(r));

afterEach(() => {
  jest.useRealTimers();
});

describe('the free tool\'s PDF slots', () => {
  it('render two at once, keep four waiting for up to 10 seconds', () => {
    expect(PUBLIC_PDF_CONCURRENCY).toBe(2);
    expect(PUBLIC_PDF_QUEUE).toBe(4);
    expect(PUBLIC_PDF_WAIT_MS).toBe(10000);
    expect(publicPdf.limits()).toEqual({ concurrency: 2, queue: 4, waitMs: 10000 });
  });

  it('makes a third render wait until one of the first two finishes', async () => {
    const slots = createSlots({ concurrency: 2, queue: 4, waitMs: 10000 });
    const [a, b, c] = [gate(), gate(), gate()];
    const ra = slots.run(a.job);
    const rb = slots.run(b.job);
    const rc = slots.run(c.job);
    await settle();
    expect(a.started).toHaveBeenCalled();
    expect(b.started).toHaveBeenCalled();
    expect(c.started).not.toHaveBeenCalled();
    expect(slots.stats()).toEqual({ active: 2, waiting: 1 });

    a.finish('a');
    await expect(ra).resolves.toBe('a');
    await settle();
    expect(c.started).toHaveBeenCalled();
    expect(slots.stats()).toEqual({ active: 2, waiting: 0 });

    b.finish('b');
    c.finish('c');
    await expect(Promise.all([rb, rc])).resolves.toEqual(['b', 'c']);
    expect(slots.stats()).toEqual({ active: 0, waiting: 0 });
  });

  it('refuses a render at once when two are running and four are waiting', async () => {
    const slots = createSlots({ concurrency: 2, queue: 4, waitMs: 10000 });
    const gates = Array.from({ length: 6 }, gate);
    const runs = gates.map((g) => slots.run(g.job));
    await settle();
    expect(slots.stats()).toEqual({ active: 2, waiting: 4 });

    const extra = jest.fn(async () => 'never');
    await expect(slots.run(extra)).rejects.toBeInstanceOf(SlotsBusy);
    expect(extra).not.toHaveBeenCalled();
    expect(slots.stats()).toEqual({ active: 2, waiting: 4 });

    for (const g of gates) {
      await settle();
      g.finish('done');
    }
    await expect(Promise.all(runs)).resolves.toEqual(Array(6).fill('done'));
    expect(slots.stats()).toEqual({ active: 0, waiting: 0 });
  });

  it('gives up on a wait after 10 seconds, without ever running it', async () => {
    jest.useFakeTimers();
    const slots = createSlots({ concurrency: 2, queue: 4, waitMs: 10000 });
    const [a, b] = [gate(), gate()];
    const ra = slots.run(a.job);
    const rb = slots.run(b.job);
    const late = jest.fn(async () => 'late');
    const waited = slots.run(late);
    expect(slots.stats()).toEqual({ active: 2, waiting: 1 });

    jest.advanceTimersByTime(9999);
    expect(slots.stats()).toEqual({ active: 2, waiting: 1 });
    jest.advanceTimersByTime(1);
    await expect(waited).rejects.toBeInstanceOf(SlotsBusy);
    expect(slots.stats()).toEqual({ active: 2, waiting: 0 });

    a.finish('a');
    b.finish('b');
    await Promise.all([ra, rb]);
    expect(late).not.toHaveBeenCalled();
    expect(slots.stats()).toEqual({ active: 0, waiting: 0 });
  });

  it('frees the slot when a render throws, and hands it to the next one waiting', async () => {
    const slots = createSlots({ concurrency: 2, queue: 4, waitMs: 10000 });
    const [a, b, c] = [gate(), gate(), gate()];
    const ra = slots.run(a.job);
    const rb = slots.run(b.job);
    const rc = slots.run(c.job);
    await settle();
    a.fail(new Error('Chromium crashed'));
    await expect(ra).rejects.toThrow('Chromium crashed');
    await settle();
    expect(c.started).toHaveBeenCalled();
    b.finish();
    c.finish();
    await Promise.all([rb, rc]);
    expect(slots.stats()).toEqual({ active: 0, waiting: 0 });
  });

  it('frees the slot when a render throws before it returns a promise', async () => {
    const slots = createSlots({ concurrency: 1, queue: 0, waitMs: 10000 });
    await expect(slots.run(() => { throw new Error('bad arguments'); })).rejects.toThrow('bad arguments');
    expect(slots.stats()).toEqual({ active: 0, waiting: 0 });
    await expect(slots.run(async () => 'next')).resolves.toBe('next');
  });

  it('SlotsBusy says, in plain words, to try again in a minute', () => {
    const err = new SlotsBusy();
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('Lots of people are downloading right now. Try again in a minute.');
  });
});
