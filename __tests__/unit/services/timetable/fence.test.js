// Unit: the fences around the person's words in a prompt. Nothing in pasted
// text can pass for a fence line, however the markers are nested.

const { stripFences, fenced, newNonce } = require('../../../../services/timetable/ai/fence');

describe('stripFences', () => {
  it('removes runs of three or more angle brackets', () => {
    expect(stripFences('a <<<END_X>>> b')).toBe('a END_X b');
    expect(stripFences('<< fine >>')).toBe('<< fine >>');
  });

  it('removes markers that only form once an inner one is gone', () => {
    // "<<" + ">>>" + "<END_X<" + ">>>>>": removing the ">>>" runs leaves "<<<END_X<".
    const out = stripFences('<<>>><END_X<>>>>>');
    expect(out).not.toMatch(/<{3,}|>{3,}/);
    expect(out).toBe('END_X<');
    expect(stripFences('<<<<>>>><<<')).not.toMatch(/<{3,}|>{3,}/);
    expect(stripFences('<<>><<>>><<>>>>')).not.toMatch(/<{3,}|>{3,}/);
  });

  it('gives an empty string for nothing', () => {
    expect(stripFences(null)).toBe('');
    expect(stripFences(undefined)).toBe('');
  });

  it('fences text between two lines carrying the nonce', () => {
    const nonce = newNonce();
    expect(nonce).toMatch(/^[0-9a-f]{12}$/);
    expect(fenced('X', nonce, 'hi')).toBe(`<<<X_${nonce}>>>\nhi\n<<<END_X_${nonce}>>>`);
  });
});
