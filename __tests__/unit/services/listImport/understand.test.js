// When the model is asked, when it isn't, and what is counted. Made-up people only.
jest.mock('../../../../services/listImport/model', () => ({ askModel: jest.fn() }));
jest.mock('../../../../services/aiUsage', () => ({ start: jest.fn(), record: jest.fn() }));
const { understand } = require('../../../../services/listImport/understand');
const { askModel } = require('../../../../services/listImport/model');
const aiUsage = require('../../../../services/aiUsage');
const logger = require('../../../../logger');

const WHO = { school: 'PLAYGROUND', userId: 'u1' };
const sheet = (n) => ({ fileName: `f${n}.csv`, sheetName: null, rows: [['Student Name', 'Grade'], ['Amina Test', '4']] });
const answer = { kind: 'students', headerRow: 1, notes: '', valueMaps: {}, columns: [{ index: 0, field: 'name', confidence: 1 }] };

describe('understand', () => {
  const key = process.env.OPENAI_API_KEY;
  beforeEach(() => { jest.resetAllMocks(); process.env.OPENAI_API_KEY = 'test-key-not-real'; });
  afterAll(() => { if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key; });

  it("a trial school whose usage can't be read is refused, quietly, and the rules map the sheet", async () => {
    aiUsage.start.mockResolvedValue({ ok: false, code: 'AI_LIMIT_UNREADABLE', message: 'x' });
    const [got] = await understand([sheet(1)], WHO);
    expect(got).toMatchObject({ kind: 'students', kindSource: 'rules', mapping: { 0: 'name', 1: 'grade' }, ai: { used: false, reason: 'AI_LIMIT_UNREADABLE' } });
    expect(askModel).not.toHaveBeenCalled();
    expect(aiUsage.record).not.toHaveBeenCalled();
  });

  it('counts each sheet before any is asked, asks them together, and keeps their order', async () => {
    aiUsage.start.mockResolvedValue({ ok: true });
    let asked = 0;
    askModel.mockImplementation(() => new Promise((resolve) => {
      asked += 1;
      expect(aiUsage.start).toHaveBeenCalledTimes(3);
      setTimeout(() => resolve({ ok: true, answer, model: 'm', inputTokens: 10, cachedInputTokens: 0, outputTokens: 2, ms: 1 }), asked === 1 ? 30 : 1);
    }));
    const got = await understand([sheet(1), sheet(2), sheet(3)], WHO);
    expect(got.map((s) => [s.fileName, s.kindSource])).toEqual([['f1.csv', 'ai'], ['f2.csv', 'ai'], ['f3.csv', 'ai']]);
    expect(aiUsage.start).toHaveBeenCalledWith({ ...WHO, feature: 'list_import' });
    expect(aiUsage.record).toHaveBeenCalledTimes(3);
    expect(aiUsage.record).toHaveBeenCalledWith({ ...WHO, feature: 'list_import', inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 });
  });

  it('logs why the model failed and nothing about the list', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    aiUsage.start.mockResolvedValue({ ok: true });
    askModel.mockResolvedValue({ ok: false, reason: 'TIMEOUT', ms: 30000 });
    expect((await understand([sheet(1)], WHO))[0]).toMatchObject({ kindSource: 'rules', ai: { reason: 'TIMEOUT' } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/f1\.csv|Student Name|Amina/);
    warn.mockRestore();
  });

  it('without a key nobody is asked and nothing is counted', async () => {
    delete process.env.OPENAI_API_KEY;
    expect((await understand([sheet(1)], WHO))[0].ai).toEqual({ used: false, reason: 'NO_KEY' });
    expect(aiUsage.start).not.toHaveBeenCalled();
  });
});
