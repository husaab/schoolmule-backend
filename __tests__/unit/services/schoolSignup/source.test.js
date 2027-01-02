const { HEARD_FROM, readSource } = require('../../../../services/schoolSignup/source');

describe('where a new school came from', () => {
  it('keeps an answer from the list, and a plain word from our link', () => {
    for (const heardFrom of Object.keys(HEARD_FROM)) expect(readSource({ heardFrom }).heardFrom).toBe(heardFrom);
    expect(readSource({ heardFrom: 'search', cameFrom: ' OFIS-newsletter ' })).toEqual({ heardFrom: 'search', cameFrom: 'ofis-newsletter' });
  });

  it('drops anything else and never refuses', () => {
    const none = { heardFrom: null, cameFrom: null };
    expect(readSource()).toEqual(none);
    for (const odd of ['', '-x', 'a b', '<b>', 'https://x.test', 'a'.repeat(41), 7, null, ['search'], { a: 1 }, 'constructor!']) {
      expect(readSource({ heardFrom: odd, cameFrom: odd })).toEqual(none);
    }
    expect(readSource({ heardFrom: 'constructor' }).heardFrom).toBeNull();
  });
});
