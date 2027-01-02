// A .csv in whatever encoding the school's computer writes. Made-up names only.
const { performance } = require('perf_hooks');
const { decodeText } = require('../../../../services/listImport/decode');

/** Text as an old Windows of that alphabet saves it: the decoder, turned round. */
const saved = (encoding, text) => {
  const bytes = new Map(Array.from({ length: 256 }, (_, b) => [new TextDecoder(encoding).decode(Uint8Array.of(b)), b]));
  return Buffer.from([...text].map((ch) => { if (!bytes.has(ch)) throw new Error(`${encoding} has no ${ch}`); return bytes.get(ch); }));
};

it.each([
  ['windows-1256', 'Name,Grade\nمحمد علي,4\nأحمد حسن,5\nفاطمة الزهراء,3'],
  ['windows-1256', 'الاسم,الصف\nسارة خان,4'],
  ['windows-1256', 'Name,Grade,Note\nمحمد علي,4,café'],
  ['windows-1256', 'Name,Grade\nپروين چوہدرے,4\nگل,3'],
  ['windows-1252', 'Name\nJosé García'],
  ['windows-1252', 'Name\nHélène Côté\nÉMILIE LÉVÊQUE\nZoë'],
  ['windows-1252', 'École,Élève\nÇelik,Ömer'],
  ['windows-1252', 'Name\nD’Angelo “x” – ½ day'],
  ['windows-1251', 'Имя,Класс\nИван Петров,4\nОльга СМИРНОВА,5'],
  ['utf-8', 'Name\nمحمد علي\nHélène\nИван'],
])('%s is read as it was written: %#', (encoding, text) => {
  expect(decodeText(encoding === 'utf-8' ? Buffer.from(text) : saved(encoding, text))).toEqual({ text, unsure: false });
});

it.each([
  ['Polish', 'windows-1250', 'Name\nPawłowski Łukasz\nŻółć'], ['Turkish', 'windows-1254', 'Name\nAyşe Yıldız\nGüneş'], ['an old Mac', 'macintosh', 'Name\nHélène Côté'],
])('%s is read as Western, as before, and we say we are not sure', (_what, encoding, text) => {
  const bytes = saved(encoding, text);
  expect(decodeText(bytes)).toEqual({ text: new TextDecoder('windows-1252').decode(bytes), unsure: true });
});

it('UTF-8 with one broken character is not sure either', () => {
  expect(decodeText(Buffer.concat([Buffer.from('Name\nHélène Côté\n'), Buffer.from([0xe9])])).unsure).toBe(true);
});

it('UTF-16 by its mark; and what is no text at all', () => {
  expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('علي', 'utf16le')])).text).toBe('علي');
  for (const bytes of ['%PDF-1.7', 'PK\u0003\u0004abc', 'a\u0000b']) expect(decodeText(Buffer.from(bytes, 'latin1'))).toBe(null);
});

it('two megabytes of any one byte take no time to speak of', () => {
  for (const byte of [0x81, 0xb3, 0xe3, 0xe9]) {
    const from = performance.now();
    decodeText(Buffer.alloc(2 * 1024 * 1024, byte));
    expect(performance.now() - from).toBeLessThan(3000);
  }
});
