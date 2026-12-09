// qa/shop/lib/guard.js
//
// Loaded before any backend code, in the kit's backend (`node -r`) and in the
// kit's scripts that load backend modules. It makes four promises:
//
//   1. The database is on this computer and is one of the kit's own.
//   2. A Stripe key, if any, is a sandbox key, and live mode is off.
//   3. The backend's .env is never loaded (dotenv's loader does nothing), so
//      a production value in it can't fill a gap.
//   4. Network connections go only to this computer, and to Stripe's API
//      when a sandbox key is set. Anything else (email, file storage, push,
//      AI, Google...) is refused before it leaves the computer.
//
// Any broken promise stops the process before the app starts.

const net = require('net');
const {
  DB_NAME, TEST_DB_NAME, LOCAL_HOSTS, isTestSecret, isKitDatabase,
} = require('./config');

const stop = (message) => {
  process.stderr.write(`\n[qa-kit] STOPPED: ${message}\n\n`);
  process.exit(78);
};

const env = process.env;
if (env.QA_KIT !== '1') stop('This process was not started by the kit (start it with qa/shop/start-backend.js).');
if (!LOCAL_HOSTS.has(env.PG_HOST || '')) stop(`the database host is "${env.PG_HOST}", not this computer.`);
if (!isKitDatabase(env.PG_DATABASE)) stop(`the database is "${env.PG_DATABASE}", not one of the kit's (${DB_NAME}, ${TEST_DB_NAME}, or those with a QA_DB_SUFFIX).`);
if (env.STRIPE_SECRET_KEY && !isTestSecret(env.STRIPE_SECRET_KEY)) stop('the Stripe key is not a sandbox key (sk_test_…). Live keys are refused.');
delete env.STRIPE_LIVE_ENABLED;

// 3. dotenv: the app calls require('dotenv').config() at start. Make it a no-op.
const dotenv = require('dotenv');
const noLoad = () => ({ parsed: {} });
dotenv.config = noLoad;
dotenv.configDotenv = noLoad;

// 4. The network.
const allowed = new Set([...LOCAL_HOSTS, '0.0.0.0']);
if (env.STRIPE_SECRET_KEY) allowed.add('api.stripe.com');
const told = new Set();

function hostOf(args) {
  const [first, second] = args;
  if (Array.isArray(first)) return hostOf(first); // net's internal normalized form
  if (first && typeof first === 'object') {
    if (first.path) return null; // a local socket file
    return String(first.host || first.hostname || 'localhost');
  }
  if (typeof first === 'number' || /^\d+$/.test(String(first))) return typeof second === 'string' ? second : 'localhost';
  if (typeof first === 'string') return null; // a local socket file
  return 'localhost';
}

const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const host = hostOf(args);
  if (host !== null) {
    const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
    if (!allowed.has(bare) && !/^127\./.test(bare)) {
      if (!told.has(bare)) {
        told.add(bare);
        process.stderr.write(`[qa-kit] blocked a connection to ${bare}: the kit's backend only talks to this computer${env.STRIPE_SECRET_KEY ? ' and Stripe\'s sandbox' : ''}.\n`);
      }
      const error = new Error(`QA kit: connections to ${bare} are blocked`);
      error.code = 'EQAKITBLOCKED';
      process.nextTick(() => this.destroy(error));
      return this;
    }
  }
  return original.apply(this, args);
};

module.exports = { guarded: true };
