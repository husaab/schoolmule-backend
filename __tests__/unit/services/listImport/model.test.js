// The one place the list import talks to OpenAI. fetch is always a stub here.
const { askModel } = require('../../../../services/listImport/model');

const REQUEST = { system: 'the rules', user: '{"columns":[]}', schema: { type: 'object' } };
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const answered = (text, more = {}) => reply({
  status: 'completed', model: 'gpt-6.2-sol-2026-11-01',
  output: [{ type: 'reasoning', summary: [] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 100 }, output_tokens: 200, output_tokens_details: { reasoning_tokens: 40 } }, ...more,
});

describe('askModel', () => {
  const env = { ...process.env };
  beforeEach(() => { process.env.OPENAI_API_KEY = 'test-key-not-real'; delete process.env.LIST_IMPORT_MODEL; global.fetch = jest.fn(); });
  afterEach(() => { process.env = { ...env }; jest.useRealTimers(); });
  afterAll(() => { delete global.fetch; });

  it('asks the Responses API with a strict schema, low effort and nothing stored', async () => {
    fetch.mockResolvedValue(answered('{"kind":"students"}'));
    expect(await askModel(REQUEST)).toEqual({
      ok: true, answer: { kind: 'students' }, model: 'gpt-6.2-sol-2026-11-01', inputTokens: 900, cachedInputTokens: 100, outputTokens: 200, ms: expect.any(Number),
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(init.headers.Authorization).toBe('Bearer test-key-not-real');
    expect(JSON.parse(init.body)).toEqual({
      model: 'gpt-6.2-sol', store: false, reasoning: { effort: 'low' }, max_output_tokens: expect.any(Number),
      input: [{ role: 'developer', content: 'the rules' }, { role: 'user', content: '{"columns":[]}' }],
      text: { format: { type: 'json_schema', name: 'sheet_mapping', strict: true, schema: { type: 'object' } } },
    });
  });

  it('uses the model the environment names', async () => {
    process.env.LIST_IMPORT_MODEL = 'another-model';
    fetch.mockResolvedValue(answered('{}'));
    await askModel(REQUEST);
    expect(JSON.parse(fetch.mock.calls[0][1].body).model).toBe('another-model');
  });

  it('asks nobody without a key', async () => {
    delete process.env.OPENAI_API_KEY;
    expect(await askModel(REQUEST)).toEqual({ ok: false, reason: 'NO_KEY', ms: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['text that is not JSON', answered('Sure! Here is the mapping'), 'BAD_ANSWER'],
    ['no text', answered('', { output: [] }), 'BAD_ANSWER'],
    ['an answer cut short', answered('{"kind":', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }), 'INCOMPLETE'],
    ['a refusal', answered('', { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }), 'REFUSED'],
  ])('%s: says why, and still says what it cost', async (_what, response, reason) => {
    fetch.mockResolvedValue(response);
    expect(await askModel(REQUEST)).toMatchObject({ ok: false, reason, inputTokens: 900, outputTokens: 200 });
  });

  it('an error status is not tried again', async () => {
    fetch.mockResolvedValue(reply({ error: { message: 'long text that may repeat what was sent', code: 'model_not_found', param: 'model' } }, 404));
    expect(await askModel(REQUEST)).toEqual({ ok: false, reason: 'HTTP_404', detail: 'model_not_found', ms: expect.any(Number) });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a network error is tried once more, and only once', async () => {
    fetch.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(answered('{"kind":"staff"}'));
    expect(await askModel(REQUEST)).toMatchObject({ ok: true, answer: { kind: 'staff' } });
    fetch.mockReset().mockRejectedValue(new TypeError('fetch failed'));
    expect(await askModel(REQUEST)).toMatchObject({ ok: false, reason: 'NETWORK' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("so is a gateway's error, one more try for both together", async () => {
    const gateway = (status) => ({ ok: false, status, json: async () => { throw new SyntaxError('<html>'); } });
    for (const status of [502, 503, 504]) {
      fetch.mockReset().mockResolvedValueOnce(gateway(status)).mockResolvedValueOnce(answered('{"kind":"staff"}'));
      expect(await askModel(REQUEST)).toMatchObject({ ok: true, answer: { kind: 'staff' } });
    }
    fetch.mockReset().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValue(gateway(504));
    expect(await askModel(REQUEST)).toMatchObject({ ok: false, reason: 'HTTP_504' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives up after 30 seconds, both tries together', async () => {
    jest.useFakeTimers();
    fetch.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }));
    const asking = askModel(REQUEST);
    await jest.advanceTimersByTimeAsync(29_999);
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(2);
    expect(await asking).toMatchObject({ ok: false, reason: 'TIMEOUT' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a body that stalls counts too', async () => {
    jest.useFakeTimers();
    fetch.mockImplementation(async (_url, { signal }) => ({
      ok: true, status: 200, json: () => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); }),
    }));
    const asking = askModel(REQUEST);
    await jest.advanceTimersByTimeAsync(30_001);
    expect(await asking).toMatchObject({ ok: false, reason: 'TIMEOUT' });
  });
});
