const { readFile, renameFile, looksRight, maxBytes } = require('../../../services/media/fileRules');
const { readTaken } = require('../../../services/media/uploads');

const heif = (brand) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`), Buffer.alloc(12)]);

describe('what the library takes', () => {
  it.each([['a.JPG', 'photo'], ['a.heic', 'photo'], ['a.webp', 'photo'], ['a.MOV', 'video'], ['a.webm', 'video'], ['a.pdf', 'pdf'], ['a.docx', 'document'], ['a.key', 'document']])('%s is a %s', (name, kind) => {
    expect(readFile(name).kind).toBe(kind);
  });
  it.each(['a.svg', 'a.html', 'a.exe', 'a.js', 'a.avi', 'a.mp4.exe', 'a.zip', 'a.pdf.exe', 'noending', ''])('refuses %s', (name) => {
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
  it('reads a video by its first bytes, and a picture or a playlist called .mp4 is not one', () => {
    expect(looksRight('mov', heif('qt  '))).toBe(true);
    expect(looksRight('mov', Buffer.concat([Buffer.alloc(4), Buffer.from('moov'), Buffer.alloc(8)]))).toBe(true);
    expect(looksRight('mp4', heif('heic'))).toBe(false);
    expect(looksRight('mp4', Buffer.from('ffconcat version 1.0'))).toBe(false);
    expect(looksRight('webm', heif('isom'))).toBe(false);
  });
  it('cleans a video’s name like any other', () => {
    expect(readFile('C:\\fakepath\\<Sports  day>.MOV')).toMatchObject({ name: 'Sports day.mov', mime: 'video/quicktime' });
    expect(readFile('', 'video/mp4')).toMatchObject({ name: 'video.mp4' });
  });
  it('allows 100 MB, 2 GB for a video, and never more than storage takes', () => {
    const MB = 1024 * 1024;
    expect([maxBytes('photo'), maxBytes('video')]).toEqual([100 * MB, 2048 * MB]);
    expect([maxBytes('photo', 50 * MB), maxBytes('video', 50 * MB)]).toEqual([50 * MB, 50 * MB]);
    process.env.MEDIA_LIBRARY_MAX_VIDEO_MB = '500';
    expect(maxBytes('video')).toBe(500 * MB);
    delete process.env.MEDIA_LIBRARY_MAX_VIDEO_MB;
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
