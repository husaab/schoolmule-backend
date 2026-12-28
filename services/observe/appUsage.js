// Who uses the iPhone and Android app: one app_usage row per person and
// platform (Observe → App users). Called by middleware/observeRequest.js on
// every signed-in request; writes at most every 5 minutes a person.
const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/observe.queries');

const TOUCH_MS = 5 * 60 * 1000;
const touched = new Map();

// The app sends "ios/1.0.5" since the X-App-Client header. Older ones are
// known by what the phone puts in User-Agent: iOS names the app and its build
// number, Android's network library names only itself.
const CLIENT_RE = /^(ios|android)\/(\d{1,4}(?:\.\d{1,4}){0,3})$/;
const IOS_UA_RE = /^SchoolMule\/(\d{1,9}) CFNetwork\//;
const ANDROID_UA_RE = /^okhttp\//;

// The App Store builds from before the header (schoolmule-mobile/STATUS.md).
// Nothing to add for later ones: they say their version themselves.
const IOS_BUILD_VERSIONS = { 19: '1.0', 20: '1.0.1', 21: '1.0.2', 22: '1.0.4', 24: '1.0.5' };

/** { platform, version, build } for a request from the app, or null. */
function clientOf(headers = {}) {
  const ua = String(headers['user-agent'] || '');
  const said = CLIENT_RE.exec(String(headers['x-app-client'] || ''));
  const iosBuild = IOS_UA_RE.exec(ua);
  if (said) return { platform: said[1], version: said[2], build: said[1] === 'ios' && iosBuild ? iosBuild[1] : null };
  if (iosBuild) return { platform: 'ios', version: null, build: iosBuild[1] };
  if (ANDROID_UA_RE.test(ua)) return { platform: 'android', version: null, build: null };
  return null;
}

/** The version to show, from the best thing known about it. */
const versionOf = ({ appVersion, build, pushVersion }) => appVersion || IOS_BUILD_VERSIONS[build] || pushVersion || null;

const record = (userId, { platform, version, build }) => db.query(q.upsertAppUsage, [userId, platform, version, build]);

/** Notes that this person is using the app. Never throws, never waits. */
function touch(userId, headers) {
  const client = clientOf(headers);
  if (!client) return false;
  const key = `${userId}|${client.platform}`;
  const last = touched.get(key);
  const now = Date.now();
  // An app that has just updated is written at once. A request that doesn't
  // say its version (a file upload) never counts as a change.
  const updated = Boolean(client.version) && client.version !== last?.version;
  if (last && !updated && now - last.at < TOUCH_MS) return false;
  touched.set(key, { at: now, version: client.version || last?.version || null });
  Promise.resolve(record(userId, client)).catch((err) => {
    logger.warn({ observe: true, err }, 'observe: app usage update failed');
  });
  return true;
}

module.exports = { clientOf, versionOf, record, touch, TOUCH_MS, _reset: () => touched.clear() };
