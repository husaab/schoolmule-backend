const { queue } = require('../../../../services/schoolSignup/queue');

const tick = () => new Promise((resolve) => { setImmediate(resolve); });

describe('queue', () => {
  it('runs one at a time, in order, each with its own result', async () => {
    const inTurn = queue();
    const seen = [];
    let running = 0;
    const job = (name) => async () => {
      running += 1;
      expect(running).toBe(1);
      seen.push(name);
      await tick();
      running -= 1;
      return name;
    };
    expect(await Promise.all([inTurn(job('a')), inTurn(job('b')), inTurn(job('c'))])).toEqual(['a', 'b', 'c']);
    expect(seen).toEqual(['a', 'b', 'c']);
  });

  it('a failure is told to whoever asked, and the next one still runs', async () => {
    const inTurn = queue();
    const failed = inTurn(async () => { throw new Error('no'); });
    const next = inTurn(async () => 'yes');
    await expect(failed).rejects.toThrow('no');
    await expect(next).resolves.toBe('yes');
  });

  it('one that never ends holds the others for half a minute, not for good', async () => {
    jest.useFakeTimers();
    try {
      const inTurn = queue();
      inTurn(() => new Promise(() => {}));
      const started = jest.fn();
      const next = inTurn(async () => { started(); return 'yes'; });
      await jest.advanceTimersByTimeAsync(29_000);
      expect(started).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2_000);
      await expect(next).resolves.toBe('yes');
    } finally {
      jest.useRealTimers();
    }
  });
});
