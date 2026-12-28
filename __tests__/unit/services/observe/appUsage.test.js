const db = require('../../../__mocks__/config/database');
const appUsage = require('../../../../services/observe/appUsage');

const USER = '550e8400-e29b-41d4-a716-446655440000';
const IOS = 'SchoolMule/24 CFNetwork/3896.200.61 Darwin/27.2.0';
const params = () => db.query.mock.calls.map(([, p]) => p);

beforeEach(() => {
  appUsage._reset();
  db.query.mockReset();
  db.query.mockResolvedValue({ rows: [] });
});

describe('clientOf', () => {
  it.each([
    ['an iPhone that says its version', { 'user-agent': IOS, 'x-app-client': 'ios/1.0.6' }, { platform: 'ios', version: '1.0.6', build: '24' }],
    ['an Android phone that says its version', { 'user-agent': 'okhttp/4.12.0', 'x-app-client': 'android/1.0.6' }, { platform: 'android', version: '1.0.6', build: null }],
    ['an older iPhone app', { 'user-agent': IOS }, { platform: 'ios', version: null, build: '24' }],
    ['an older Android app', { 'user-agent': 'okhttp/4.9.2' }, { platform: 'android', version: null, build: null }],
    ['a header that makes no sense, from a browser', { 'user-agent': 'Mozilla/5.0', 'x-app-client': 'ios/<script>' }, null],
    ['Safari on an iPhone', { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15' }, null],
    ["the website's own server", { 'user-agent': 'node' }, null],
    ["Muley's server", { 'user-agent': 'schoolmule-assistant/1' }, null],
    ['no headers at all', undefined, null],
  ])('%s', (_, headers, expected) => expect(appUsage.clientOf(headers)).toEqual(expected));
});

describe('versionOf', () => {
  it('believes the app first, then the App Store build, then the push token', () => {
    expect(appUsage.versionOf({ appVersion: '1.0.6', build: '24', pushVersion: '1.0.4' })).toBe('1.0.6');
    expect(appUsage.versionOf({ appVersion: null, build: '22', pushVersion: '1.0.2' })).toBe('1.0.4');
    expect(appUsage.versionOf({ appVersion: null, build: null, pushVersion: '1.0.3' })).toBe('1.0.3');
    expect(appUsage.versionOf({ appVersion: null, build: '23', pushVersion: null })).toBeNull();
  });
});

describe('touch', () => {
  it('writes once in five minutes, for each platform', () => {
    let now = Date.parse('2026-12-28T15:00:00Z');
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    expect(appUsage.touch(USER, { 'user-agent': IOS })).toBe(true);
    expect(appUsage.touch(USER, { 'user-agent': IOS })).toBe(false);
    expect(appUsage.touch(USER, { 'user-agent': 'okhttp/4.12.0' })).toBe(true);
    now += appUsage.TOUCH_MS;
    expect(appUsage.touch(USER, { 'user-agent': IOS })).toBe(true);
    expect(db.query).toHaveBeenCalledTimes(3);
    clock.mockRestore();
  });

  it('writes an updated app at once, and a request that names no version is not an update', () => {
    appUsage.touch(USER, { 'user-agent': IOS, 'x-app-client': 'ios/1.0.5' });
    expect(appUsage.touch(USER, { 'user-agent': IOS })).toBe(false);
    expect(appUsage.touch(USER, { 'user-agent': IOS, 'x-app-client': 'ios/1.0.5' })).toBe(false);
    expect(appUsage.touch(USER, { 'user-agent': IOS, 'x-app-client': 'ios/1.0.6' })).toBe(true);
    expect(params()).toEqual([[USER, 'ios', '1.0.5', '24'], [USER, 'ios', '1.0.6', '24']]);
  });

  it('never throws when the database is down', async () => {
    db.query.mockRejectedValueOnce(new Error('down'));
    expect(() => appUsage.touch(USER, { 'user-agent': IOS })).not.toThrow();
    await new Promise(setImmediate);
  });
});
