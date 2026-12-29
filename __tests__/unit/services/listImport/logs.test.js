// The question and the answer hold families' details, so neither is ever
// logged: not when all is well, and not when anything goes wrong. The real
// client against a stubbed network. Made-up people only.
jest.mock('../../../../services/aiUsage', () => ({ start: jest.fn().mockResolvedValue({ ok: true }), record: jest.fn().mockResolvedValue(undefined) }));
const { understand } = require('../../../../services/listImport/understand');
const logger = require('../../../../logger');

const NAMES = /zelda|quill|maple|peanut|example\.test/i;
const SHEET = { fileName: 'Zelda Quill.csv', sheetName: null, rows: [['Student Name', 'Grade', 'Notes'], ['Zelda Quill', '4', 'peanuts']] };
const echo = 'Zelda Quill is allergic to peanuts';
const reply = (body, { ok = true, status = 200 } = {}) => async () => ({ ok, status, json: async () => (typeof body === 'string' ? JSON.parse(body) : body) });
const output = (text) => ({ status: 'completed', model: 'a-model', usage: { input_tokens: 1, output_tokens: 1 }, output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });

describe('nothing of a list is logged', () => {
  const key = process.env.OPENAI_API_KEY;
  const { fetch } = global;
  let said;
  beforeEach(() => {
    process.env.OPENAI_API_KEY = 'test-key-not-real';
    said = [];
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) jest.spyOn(logger, level).mockImplementation((...args) => { said.push(...args); });
    for (const way of ['log', 'info', 'warn', 'error']) jest.spyOn(console, way).mockImplementation((...args) => { said.push(...args); });
  });
  afterEach(() => { jest.restoreAllMocks(); global.fetch = fetch; });
  afterAll(() => { if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key; });

  const good = { kind: 'students', headerRow: 1, columns: [{ index: 0, field: 'name', confidence: 1 }, { index: 1, field: 'grade', confidence: 1 }], valueMaps: { grade: [], gender: [], role: [] }, nameOrder: 'first_last', notes: echo };
  it.each([
    ['a good answer', reply(output(JSON.stringify(good))), 'ai'],
    ['an answer that is not JSON', reply(output(`${echo} {`)), 'rules'],
    ['an answer of the wrong kind', reply(output(JSON.stringify({ kind: echo }))), 'rules'],
    ['a refusal', reply({ output: [{ type: 'message', content: [{ type: 'refusal', refusal: echo }] }] }), 'rules'],
    ['an error that repeats what was sent', reply({ error: { message: echo, code: 'invalid_value', param: echo } }, { ok: false, status: 400 }), 'rules'],
    ['a body that cannot be read', reply(`${echo} {`), 'rules'],
    ['a network error', async (_url, { body }) => { throw new Error(`could not send ${body}`); }, 'rules'],
  ])('%s', async (_what, answer, kindSource) => {
    global.fetch = jest.fn(answer);
    const [got] = await understand([SHEET], { school: 'PLAYGROUND', userId: 'u1' });
    expect(got.kindSource).toBe(kindSource);
    const { body } = global.fetch.mock.calls[0][1];
    expect(body).toMatch(/Zelda Quill/); // it was asked about them
    expect(JSON.parse(body).store).toBe(false);
    for (const one of said) expect(one instanceof Error ? `${one.message}${one.stack}` : JSON.stringify(one)).not.toMatch(NAMES);
    expect(JSON.stringify(got.ai)).not.toMatch(NAMES); // nor kept beside the sheet, whatever else the model says
  });
});
