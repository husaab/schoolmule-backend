// Unit: the reader's request bodies, checked the same way for the public
// routes and their in-app twins.

const { readInput, reviseInput, checkInput, InvalidSetup } = require('../../../../services/timetable/ai/requests');
const { k8Setup } = require('./setupFixtures');

const req = (body, files) => ({ body, files });
const refusal = (fn) => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected a refusal');
};

describe('readInput', () => {
  it('takes text, a template and files', () => {
    expect(readInput(req({ text: 'Grade 4', template: 'camp' }, []))).toEqual({ text: 'Grade 4', template: 'camp', setup: null, files: [] });
    expect(readInput(req({})).template).toBe('school');
  });

  it('refuses more than 8,000 characters with 413', () => {
    const err = refusal(() => readInput(req({ text: 'a'.repeat(8001) })));
    expect([err.status, err.message]).toEqual([413, 'Paste up to 8,000 characters.']);
  });

  it('takes a half-edited current setup: only its names are used, so it only has to be an object', () => {
    expect(readInput(req({ text: 'x', setup: JSON.stringify(k8Setup()) })).setup).toEqual(k8Setup());
    const broken = k8Setup();
    broken.activities[0].groupIds = ['nowhere'];
    delete broken.version;
    expect(readInput(req({ text: 'x', setup: broken })).setup).toEqual(broken);
    expect(readInput(req({ text: 'x', setup: { groups: 'not a list' } })).setup).toEqual({ groups: 'not a list' });
    expect(readInput(req({ text: 'x', setup: '' })).setup).toBeNull();
  });

  it('refuses a current setup past the size cap with 413, before checking it', () => {
    const list = Array.from({ length: 300 }, (_, i) => ({ id: `x${i}`, name: `${'n'.repeat(800)}${i}` }));
    const err = refusal(() => readInput(req({ text: 'x', setup: { groups: list, people: list, places: list, activities: list } })));
    expect(err.status).toBe(413);
  });

  it('refuses a setup nested too deeply to measure with 400, on read, revise and check', () => {
    const deep = (depth) => `{"groups":[{"name":"Grade 4","x":${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}}]}`;
    const message = 'This setup is too complicated to read.';
    for (const setup of [deep(40000), JSON.parse(deep(40000))]) {
      let err = refusal(() => readInput(req({ text: 'x', setup })));
      expect([err.status, err.message]).toEqual([400, message]);
      err = refusal(() => reviseInput(req({ setup, instruction: 'More math' })));
      expect([err.status, err.message]).toEqual([400, message]);
      err = refusal(() => checkInput(req({ setup })));
      expect([err.status, err.message]).toEqual([400, message]);
    }
  });

  it("says plainly when the setup can't be read", () => {
    expect(refusal(() => readInput(req({ setup: '{not json' }))).message).toBe("That setup can't be read.");
    expect(refusal(() => readInput(req({ setup: [1, 2] }))).message).toBe("That setup can't be read.");
  });
});

describe('reviseInput and checkInput', () => {
  it('need a valid setup, and revise needs words', () => {
    expect(reviseInput(req({ setup: k8Setup(), instruction: ' More math ' }))).toEqual({ setup: k8Setup(), instruction: 'More math' });
    expect(refusal(() => reviseInput(req({ setup: k8Setup(), instruction: '  ' }))).message).toBe('Type the change you want.');
    expect(refusal(() => checkInput(req({ setup: { version: 1 } })))).toBeInstanceOf(InvalidSetup);
  });
});
