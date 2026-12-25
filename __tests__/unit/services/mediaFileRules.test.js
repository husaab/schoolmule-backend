const { readFile, renameFile, looksRight, maxFileBytes } = require('../../../services/media/fileRules');
const { readTaken } = require('../../../services/media/uploads');

const heif = (brand) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`), Buffer.alloc(12)]);

describe('what the library takes', () => {
  it.each([['a.JPG', 'photo'], ['a.heic', 'photo'], ['a.webp', 'photo'], ['a.pdf', 'pdf'], ['a.docx', 'document'], ['a.key', 'document']])('%s is a %s', (name, kind) => {
    expect(readFile(name).kind).toBe(kind);
  });
  it.each(['a.svg', 'a.html', 'a.exe', 'a.js', 'a.mp4', 'a.mov', 'a.zip', 'a.pdf.exe', 'noending', ''])('refuses %s', (name) => {
    expect(readFile(name).error).toMatch(/photos/);
  });
  it('reads a photo by its first bytes, and a video called .heic is not one', () => {
    expect(looksRight('jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe1]))).toBe(true);
    expect(looksRight('heic', heif('heic'))).toBe(true);
    expect(looksRight('heic', heif('qt  '))).toBe(false);
    expect(looksRight('png', Buffer.from('<html><script>'))).toBe(false);
    expect(looksRight('pdf', Buffer.from('MZ program'))).toBe(false);
    expect(looksRight('jpg', Buffer.alloc(0))).toBe(false);
  });
  it('allows 50 MB until the setting says more, and never over the bucket’s 100', () => {
    const before = process.env.MEDIA_LIBRARY_MAX_MB;
    delete process.env.MEDIA_LIBRARY_MAX_MB;
    expect(maxFileBytes()).toBe(50 * 1024 * 1024);
    process.env.MEDIA_LIBRARY_MAX_MB = '400';
    expect(maxFileBytes()).toBe(100 * 1024 * 1024);
    if (before === undefined) delete process.env.MEDIA_LIBRARY_MAX_MB; else process.env.MEDIA_LIBRARY_MAX_MB = before;
  });
});

describe('renaming', () => {
  it('keeps the ending whatever is typed', () => {
    expect(renameFile('IMG_1.JPG', 'Fun fair')).toBe('Fun fair.JPG');
    expect(renameFile('IMG_1.JPG', 'Fun fair.jpg')).toBe('Fun fair.JPG');
    expect(renameFile('IMG_1.JPG', 'evil.exe')).toBe('evil.exe.JPG');
    expect(renameFile('IMG_1.JPG', '   ')).toBeNull();
  });
});

describe('the date a photo was taken', () => {
  it('takes a real one and refuses the rest', () => {
    expect(readTaken('2026-05-01T09:30:00')).toBe('2026-05-01T09:30:00');
    expect(readTaken('2026-02-30T09:30:00')).toBeNull();
    expect(readTaken('0000-00-00T00:00:00')).toBeNull();
    expect(readTaken('2999-01-01T00:00:00')).toBeNull();
    expect(readTaken('yesterday')).toBeNull();
  });
});
