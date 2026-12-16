jest.mock('../../../services/studentViewEvaluator', () => ({ evaluateView: jest.fn() }));

const { evaluateView } = require('../../../services/studentViewEvaluator');
const { evaluateViewCached, clear, TTL_MS } = require('../../../services/studentViewCache');

const view = (over = {}) => ({
  view_id: 'v1',
  school: 'ALHAADIACADEMY',
  updated_at: '2026-12-16T12:00:00Z',
  criteria: { termScope: 'active', thresholdPercent: 85, aggregationMode: 'overall_avg' },
  ...over,
});
const students = (n) => Array.from({ length: n }, (_, i) => ({ studentId: `s${i}` }));

beforeEach(() => {
  clear();
  evaluateView.mockReset();
});

describe('evaluateViewCached', () => {
  it('works a view out once and answers the next requests from it', async () => {
    evaluateView.mockResolvedValue(students(3));
    const first = await evaluateViewCached(view());
    const second = await evaluateViewCached(view());
    expect(evaluateView).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ cached: false });
    expect(second).toMatchObject({ cached: true, evaluatedAt: first.evaluatedAt });
    expect(second.students).toHaveLength(3);
  });

  it('works it out again when asked for a fresh answer, and keeps that one', async () => {
    evaluateView.mockResolvedValueOnce(students(3)).mockResolvedValueOnce(students(4));
    await evaluateViewCached(view());
    expect((await evaluateViewCached(view(), { fresh: true })).students).toHaveLength(4);
    expect((await evaluateViewCached(view())).students).toHaveLength(4);
    expect(evaluateView).toHaveBeenCalledTimes(2);
  });

  it('never answers an edited view, another view or another school from an older answer', async () => {
    evaluateView.mockResolvedValue(students(1));
    await evaluateViewCached(view());
    await evaluateViewCached(view({ updated_at: '2026-12-16T12:05:00Z' }));
    await evaluateViewCached(view({ criteria: { termScope: 'active', thresholdPercent: 90, aggregationMode: 'overall_avg' } }));
    await evaluateViewCached(view({ view_id: 'v2' }));
    await evaluateViewCached(view({ school: 'PLAYGROUND' }));
    expect(evaluateView).toHaveBeenCalledTimes(5);
  });

  it('forgets an answer after five minutes', async () => {
    const start = new Date('2026-12-16T12:00:00Z').getTime();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      evaluateView.mockResolvedValue(students(2));
      await evaluateViewCached(view());
      clock.mockReturnValue(start + TTL_MS - 1000);
      expect((await evaluateViewCached(view())).cached).toBe(true);
      expect(evaluateView).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(start + TTL_MS + 1000);
      expect((await evaluateViewCached(view())).cached).toBe(false);
      expect(evaluateView).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('lets two requests at once share one evaluation', async () => {
    let finish;
    evaluateView.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const a = evaluateViewCached(view());
    const b = evaluateViewCached(view());
    finish(students(5));
    expect((await a).students).toHaveLength(5);
    expect((await b).students).toHaveLength(5);
    expect(evaluateView).toHaveBeenCalledTimes(1);
  });

  it('never keeps a failure', async () => {
    evaluateView.mockRejectedValueOnce(new Error('database down')).mockResolvedValueOnce(students(1));
    await expect(evaluateViewCached(view())).rejects.toThrow('database down');
    expect((await evaluateViewCached(view())).students).toHaveLength(1);
  });
});
