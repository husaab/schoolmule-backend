const { toDesigns, parseJson, LOOKS } = require('../../../../services/certificates/suggest');
const { designFor } = require('../../../../services/certificates/design');

const BASE = designFor('ALHAADIACADEMY', { paper: 'a4' });

describe('certificate suggestions', () => {
  it('reads the JSON object out of an answer, whatever surrounds it', () => {
    expect(parseJson('Here you go:\n```json\n{"designs":[]}\n```')).toEqual({ designs: [] });
    expect(parseJson('no json here')).toBeNull();
    expect(parseJson('{broken')).toBeNull();
  });

  it("builds three different looks on the school's own colours, paper and signers", () => {
    const designs = toDesigns(
      {
        designs: [
          { title: "Qur'an Memorization", presented: 'is awarded with pride to', body: "For memorizing Juz' 30.", showGrade: true, showMetric: false },
          { title: 'Hifz Award', presented: 'is presented to', body: 'For {student} of grade {grade}.' },
          { title: 'Memorization Excellence', body: 'Well done.' },
          { title: 'A fourth that is dropped' },
        ],
      },
      BASE,
    );
    expect(designs.map((d) => d.name)).toEqual(LOOKS.map((l) => l.name));
    expect(designs.map((d) => d.design.frame)).toEqual(['double', 'corners', 'band']);
    expect(designs.map((d) => d.design.lettering)).toEqual(['classic', 'script', 'modern']);
    for (const { design } of designs) {
      expect(design).toMatchObject({ color: '#062f6e', accent: '#d6b25b', paper: 'a4' });
      expect(design.signers).toEqual(BASE.signers);
    }
    expect(designs[0].design).toMatchObject({ title: "Qur'an Memorization", showMetric: false });
    // A design without its own line above the name keeps the base's.
    expect(designs[2].design.presented).toBe(BASE.presented);
  });

  it('keeps only what a design can hold: no colours, markup stays text, lengths are capped', () => {
    const [{ design }] = toDesigns(
      { designs: [{ title: 'T'.repeat(200), body: '<img src=x onerror=alert(1)>', color: 'red', frame: 'neon', lettering: 'comic', showMetric: 'yes' }] },
      BASE,
    );
    expect(design.title).toHaveLength(60);
    expect(design.color).toBe('#062f6e');
    expect(design.frame).toBe('double');
    expect(design.lettering).toBe('classic');
    expect(design.showMetric).toBe(false);
    // Stored as plain text; the template escapes it when it prints.
    expect(design.body).toBe('<img src=x onerror=alert(1)>');
  });

  it('answers nothing for an answer without designs', () => {
    expect(toDesigns(null, BASE)).toEqual([]);
    expect(toDesigns({ designs: [{ body: 'no title' }] }, BASE)).toEqual([]);
  });
});

describe('suggestDesigns', () => {
  const { suggestDesigns } = require('../../../../services/certificates/suggest');
  const realFetch = global.fetch;
  const realKey = process.env.OPENAI_API_KEY;
  afterEach(() => {
    global.fetch = realFetch;
    if (realKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = realKey;
  });

  const answer = (content, usage = { prompt_tokens: 310, completion_tokens: 140 }) => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }], usage }),
  });

  it('is unavailable without a key, and asks nothing', async () => {
    delete process.env.OPENAI_API_KEY;
    global.fetch = jest.fn();
    expect(await suggestDesigns({ prompt: 'Honour roll', schoolName: 'Al Haadi Academy', base: BASE })).toEqual({ unavailable: true });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("asks for JSON about the school and the award only, and builds designs from the answer", async () => {
    process.env.OPENAI_API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue(
      answer(JSON.stringify({ designs: [{ title: 'Honour Roll', presented: 'is proudly presented to', body: 'For an average of {average}%.', showMetric: true }] })),
    );

    const result = await suggestDesigns({ prompt: '  Honour roll\n for Term 1 ', schoolName: 'Al Haadi Academy', base: BASE });

    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    const body = JSON.parse(options.body);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages.at(-1).content).toBe('School: Al Haadi Academy\nAward: Honour roll for Term 1');
    expect(result.usage).toEqual({ prompt_tokens: 310, completion_tokens: 140 });
    expect(result.designs).toHaveLength(1);
    expect(result.designs[0].design).toMatchObject({ title: 'Honour Roll', showMetric: true, color: '#062f6e' });
  });

  it('answers no designs for an answer that is not JSON, and throws when the request is refused', async () => {
    process.env.OPENAI_API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue(answer('Sorry, I cannot do that.'));
    expect((await suggestDesigns({ prompt: 'Honour roll', schoolName: 'S', base: BASE })).designs).toEqual([]);

    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 401, text: async () => 'bad key', clone: () => ({ json: async () => ({}) }) });
    await expect(suggestDesigns({ prompt: 'Honour roll', schoolName: 'S', base: BASE })).rejects.toThrow(/OpenAI returned 401/);
  });
});
