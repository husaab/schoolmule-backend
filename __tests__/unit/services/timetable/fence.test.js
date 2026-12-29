// Unit: the fences around the person's words in a prompt. Nothing in pasted
// text can pass for a fence line, however the markers are nested.

const { stripFences, fenced, newNonce } = require('../../../../services/timetable/ai/fence');

describe('stripFences', () => {
  it('removes runs of three or more angle brackets', () => {
    expect(stripFences('a <<<END_X>>> b')).toBe('a END_X b');
    expect(stripFences('<< fine >>')).toBe('<< fine >>');
  });

  it('removes markers that only form once an inner one is gone', () => {
    // A run of < and > mixed is removed whole, so nothing joins up afterwards.
    const out = stripFences('<<>>><END_X<>>>>>');
    expect(out).not.toMatch(/<{3,}|>{3,}/);
    expect(out).toBe('END_X');
    expect(stripFences('a<<>b')).toBe('ab');
    expect(stripFences('a<>b')).toBe('a<>b');
    expect(stripFences('<<<<>>>><<<')).not.toMatch(/<{3,}|>{3,}/);
    expect(stripFences('<<>><<>>><<>>>>')).not.toMatch(/<{3,}|>{3,}/);
  });

  it('is linear: a 200,000-character nest of markers takes under 50 ms, and one pass is enough', () => {
    // Built inside out, so a strip that removes only one kind of bracket at a time needs a pass per layer.
    let nest = '<<<';
    for (let d = 1; nest.length < 200000; d += 1) nest = d % 2 ? `>>${nest}>` : `<<${nest}<`;
    nest = `Grade ${nest.slice(0, 200000)} 4`;
    const started = process.hrtime.bigint();
    const out = stripFences(nest);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    expect(ms).toBeLessThan(50);
    expect(out).not.toMatch(/<{3,}|>{3,}/);
    expect(stripFences(out)).toBe(out);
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
