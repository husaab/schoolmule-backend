// What ffmpeg is asked for, without running it (the worker's image does).
const { fit, playsAsItIs, readWhen } = require('../../../services/media/convert');

const PLAIN = { width: 1920, height: 1080, codec: 'h264', pixels: 'yuv420p', turned: false, hdr: null, square: true, audio: 'aac', bits: 5_000_000, fps: 30 };

describe('the size of a playing copy', () => {
  it.each([
    [3840, 2160, 1920, 1080], [2160, 3840, 1080, 1920], [1920, 1440, 1440, 1080], [641, 361, 640, 360], [1280, 720, 1280, 720], [4096, 1716, 1920, 804],
  ])('%i × %i is shown at %i × %i', (width, height, w, h) => {
    const got = fit({ width, height });
    expect(Math.abs(got.width - w)).toBeLessThanOrEqual(2);
    expect(Math.abs(got.height - h)).toBeLessThanOrEqual(2);
    expect([got.width % 2, got.height % 2]).toEqual([0, 0]);
  });
});

describe('an original that only has to be rewrapped', () => {
  it('is an ordinary light H.264 video, with or without sound', () => {
    expect(playsAsItIs(PLAIN, 'mp4')).toBe(true);
    expect(playsAsItIs({ ...PLAIN, audio: null }, 'mov')).toBe(true);
  });
  it.each([
    ['HEVC', { codec: 'hevc' }], ['10 bit', { pixels: 'yuv420p10le' }], ['sideways', { turned: true }], ['HDR', { hdr: 'arib-std-b67' }],
    ['4K', { width: 3840, height: 2160 }], ['heavy', { bits: 20_000_000 }], ['of unknown weight', { bits: 0 }], ['with other sound', { audio: 'opus' }], ['120 a second', { fps: 120 }], ['stretched', { square: false }],
  ])('is not one that is %s', (_, over) => expect(playsAsItIs({ ...PLAIN, ...over }, 'mp4')).toBe(false));
  it('is not WebM', () => expect(playsAsItIs(PLAIN, 'webm')).toBe(false));
});

describe('when it was filmed', () => {
  it('keeps the clock where it was filmed', () => {
    expect(readWhen({ 'com.apple.quicktime.creationdate': '2026-05-14T18:20:00-0430', creation_time: '2026-05-14T22:50:00Z' })).toEqual({ takenAt: '2026-05-14T18:20:00', offset: -270 });
  });
  it('knows only the moment otherwise', () => expect(readWhen({ creation_time: '2026-05-14T22:20:00.000000Z' })).toEqual({ utc: new Date('2026-05-14T22:20:00Z') }));
  it('does not believe a camera without a clock', () => {
    expect(readWhen({ creation_time: '1904-01-01T00:00:00Z' })).toBeNull();
    expect(readWhen({})).toBeNull();
    expect(readWhen()).toBeNull();
  });
});
