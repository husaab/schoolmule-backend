// qa/shop/lib/config.js
//
// The kit's settings and its safety rules, shared by every script.
//
// Settings come from qa/shop/qa.env (copy qa.env.example), and a QA_* variable
// set in the shell wins over the file. Nothing else from the shell is read,
// and the backend's own .env is never loaded: the one exception is the Stripe
// sandbox key fallback below, read with grep, test keys only, never printed.
//
// Safety rules (each script stops with a plain message when one is broken):
//   - the database is on this computer (localhost, 127.0.0.1 or ::1) and is
//     one of the kit's own two databases (with QA_DB_SUFFIX, a second pair of
//     the kit's own: schoolmule_shop_qa_<suffix> and schoolmule_shop_qa_test_<suffix>);
//   - Stripe keys are sandbox keys (sk_test_, rk_test_, pk_test_); a live key
//     is refused;
//   - the kit's backend gets a fresh environment built here, so no production
//     value can reach it from the shell or from .env.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const KIT = path.resolve(__dirname, '..');
const BACKEND = path.resolve(KIT, '..', '..');
const OUT = path.join(KIT, 'out');
const ENV_FILE = path.join(KIT, 'qa.env');

/**
 * The kit's two databases. Fixed on purpose: the scripts only ever create,
 * reset or test these, or (QA_DB_SUFFIX, for a second kit on the same
 * computer) the same names with "_<suffix>" after them.
 */
const DB_NAME = 'schoolmule_shop_qa';
const TEST_DB_NAME = 'schoolmule_shop_qa_test';
const SUFFIX_RE = /^[a-z0-9]{1,20}$/;
/** Is this one of the kit's database names (its own two, or a suffixed pair)? */
const isKitDatabase = (name) => /^schoolmule_shop_qa(_test)?(_[a-z0-9]{1,20})?$/.test(String(name || ''));
/** Written on the kit's database when setup-db makes it, so no script ever uses a database the kit didn't make. */
const DB_MARKER = 'schoolmule-shop-qa-kit';

/**
 * Signs sign-in tokens for the kit's own local backend only. It is in git on
 * purpose: it is not a secret, and it can't open anything but this kit's
 * local database.
 */
const JWT_SECRET = 'schoolmule-shop-qa-kit-local-only-not-a-secret';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

class SafetyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SafetyError';
  }
}

const DEFAULTS = {
  QA_PG_HOST: '127.0.0.1',
  QA_PG_PORT: '5433',
  QA_PG_USER: 'test_user',
  QA_PG_PASSWORD: 'test_password',
  QA_API_PORT: '4471',
  QA_WEB_PORT: '3471',
  QA_STRIPE_SECRET_KEY: '',
  QA_STRIPE_PUBLISHABLE_KEY: '',
  QA_STRIPE_ACCOUNT_ID: '',
  QA_STRIPE_WEBHOOK_SECRET: '',
  QA_WEB_DIR: '',
  QA_APP_DIR: '',
  QA_HEADLESS: 'true',
  QA_DB_SUFFIX: '',
};

/** Reads qa.env with dotenv's parser only (never dotenv's loader). */
function readEnvFile(file = ENV_FILE) {
  if (!fs.existsSync(file)) return {};
  return require('dotenv').parse(fs.readFileSync(file));
}

const isTestSecret = (key) => /^(sk|rk)_test_[A-Za-z0-9_]+$/.test(key);
const isLiveSecret = (key) => /^(sk|rk)_live_/.test(key);
const isTestPublishable = (key) => /^pk_test_[A-Za-z0-9_]+$/.test(key);

/** Shows that a key is set without showing it. */
function mask(key) {
  if (!key) return '(not set)';
  const prefix = (/^[a-z]+_(test|live)_/.exec(key) || /^[a-z]+_/.exec(key) || [''])[0];
  return `${prefix}… (set, hidden)`;
}

/**
 * The fallback for the Stripe sandbox key: the backend's own .env, only the
 * STRIPE_SECRET_KEY line, read with grep. A live key there is refused (never
 * used). Never printed.
 * @returns {{ key: string|null, refused: string|null }}
 */
function secretKeyFromBackendEnv(file = path.join(BACKEND, '.env')) {
  if (!fs.existsSync(file)) return { key: null, refused: null };
  let line = '';
  try {
    line = execFileSync('grep', ['-m', '1', '-E', '^[[:space:]]*(export[[:space:]]+)?STRIPE_SECRET_KEY=', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return { key: null, refused: null }; // no such line, or no grep on this computer
  }
  const value = line.replace(/^[^=]*=/, '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  if (!value) return { key: null, refused: null };
  if (isTestSecret(value)) return { key: value, refused: null };
  if (isLiveSecret(value)) {
    return {
      key: null,
      refused: 'The backend\'s .env holds a LIVE Stripe key. The kit never uses a live key, so it was ignored and card payments are off. '
        + 'To test card payments, put a sandbox key (sk_test_…) in qa/shop/qa.env as QA_STRIPE_SECRET_KEY.',
    };
  }
  return { key: null, refused: 'The STRIPE_SECRET_KEY in the backend\'s .env is not a Stripe sandbox key, so it was ignored and card payments are off.' };
}

/**
 * Loads and checks the kit's settings.
 * @param {object} [opts]
 * @param {boolean} [opts.backendEnvFallback] look in the backend's .env for a sandbox key when qa.env has none
 * @returns the settings; throws SafetyError when a rule is broken
 */
function load({ backendEnvFallback = false } = {}) {
  const file = readEnvFile();
  const raw = {};
  for (const key of Object.keys(DEFAULTS)) {
    const fromShell = process.env[key];
    const fromFile = file[key];
    raw[key] = String((fromShell !== undefined && fromShell !== '' ? fromShell : fromFile) ?? DEFAULTS[key]).trim();
  }

  const pgHost = raw.QA_PG_HOST;
  if (!LOCAL_HOSTS.has(pgHost)) {
    throw new SafetyError(`QA_PG_HOST is "${pgHost}". The kit only uses a database on this computer: set it to localhost or 127.0.0.1.`);
  }
  const port = (name) => {
    const n = Number(raw[name]);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new SafetyError(`${name} must be a port number (it is "${raw[name]}").`);
    return n;
  };

  // "off" turns a Stripe value off on purpose (and stops the look in the backend's .env).
  const stripeOff = /^off$/i.test(raw.QA_STRIPE_SECRET_KEY);
  for (const key of ['QA_STRIPE_SECRET_KEY', 'QA_STRIPE_PUBLISHABLE_KEY', 'QA_STRIPE_ACCOUNT_ID', 'QA_STRIPE_WEBHOOK_SECRET']) {
    if (/^off$/i.test(raw[key])) raw[key] = '';
  }

  const notes = [];
  let secretKey = raw.QA_STRIPE_SECRET_KEY;
  let secretSource = secretKey ? 'qa.env' : null;
  if (secretKey && isLiveSecret(secretKey)) {
    throw new SafetyError('QA_STRIPE_SECRET_KEY is a LIVE Stripe key. The kit refuses live keys. Use a sandbox key that starts with sk_test_.');
  }
  if (secretKey && !isTestSecret(secretKey)) {
    throw new SafetyError('QA_STRIPE_SECRET_KEY is not a Stripe sandbox secret key (it must start with sk_test_).');
  }
  if (!secretKey && backendEnvFallback && !stripeOff) {
    const found = secretKeyFromBackendEnv();
    if (found.key) {
      secretKey = found.key;
      secretSource = 'the backend\'s .env (sandbox key)';
    }
    if (found.refused) notes.push(found.refused);
  }

  const publishableKey = raw.QA_STRIPE_PUBLISHABLE_KEY;
  if (publishableKey && !isTestPublishable(publishableKey)) {
    throw new SafetyError(/^pk_live_/.test(publishableKey)
      ? 'QA_STRIPE_PUBLISHABLE_KEY is a LIVE key. The kit refuses live keys. Use the sandbox one (pk_test_…).'
      : 'QA_STRIPE_PUBLISHABLE_KEY must be a Stripe sandbox publishable key (pk_test_…).');
  }
  const accountId = raw.QA_STRIPE_ACCOUNT_ID;
  if (accountId && !/^acct_[A-Za-z0-9]+$/.test(accountId)) {
    throw new SafetyError('QA_STRIPE_ACCOUNT_ID must look like acct_… (the test school\'s connected account in the Stripe sandbox).');
  }
  const webhookSecret = raw.QA_STRIPE_WEBHOOK_SECRET;
  if (webhookSecret && !/^whsec_[A-Za-z0-9]+$/.test(webhookSecret)) {
    throw new SafetyError('QA_STRIPE_WEBHOOK_SECRET must look like whsec_… (from `stripe listen`), or be left empty.');
  }

  const suffix = raw.QA_DB_SUFFIX;
  if (suffix && !SUFFIX_RE.test(suffix)) throw new SafetyError(`QA_DB_SUFFIX must be 1 to 20 lower-case letters or digits (it is "${suffix}").`);
  const apiPort = port('QA_API_PORT');
  const webPort = port('QA_WEB_PORT');
  const pg = { host: pgHost, port: port('QA_PG_PORT'), user: raw.QA_PG_USER, password: raw.QA_PG_PASSWORD };
  const webDir = raw.QA_WEB_DIR ? path.resolve(KIT, raw.QA_WEB_DIR) : path.resolve(BACKEND, '..', 'schoolmule');
  const appDir = raw.QA_APP_DIR ? path.resolve(KIT, raw.QA_APP_DIR) : path.resolve(BACKEND, '..', 'schoolmule-mobile');

  return {
    kitDir: KIT,
    backendDir: BACKEND,
    webDir,
    appDir,
    // A second kit (QA_DB_SUFFIX) keeps its results, photos and log apart, in out/<suffix>.
    outDir: suffix ? path.join(OUT, suffix) : OUT,
    envFileExists: fs.existsSync(ENV_FILE),
    pg,
    dbName: suffix ? `${DB_NAME}_${suffix}` : DB_NAME,
    testDbName: suffix ? `${TEST_DB_NAME}_${suffix}` : TEST_DB_NAME,
    dbSuffix: suffix || null,
    apiPort,
    webPort,
    apiUrl: `http://localhost:${apiPort}`,
    webUrl: `http://localhost:${webPort}`,
    stripe: { secretKey: secretKey || null, secretSource, publishableKey: publishableKey || null, accountId: accountId || null, webhookSecret: webhookSecret || null },
    headless: !/^(false|0|no)$/i.test(raw.QA_HEADLESS),
    notes,
  };
}

/**
 * The whole environment of the kit's backend, built from nothing: no value
 * from the shell or from .env gets in. Everything that could reach a real
 * service is a dummy, and the guard (lib/guard.js) blocks the network anyway.
 */
function backendEnv(cfg, { database = cfg.dbName } = {}) {
  const keep = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'LOGNAME', 'SystemRoot', 'TEMP', 'TMP'];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  Object.assign(env, {
    QA_KIT: '1',
    NODE_ENV: 'development',
    PORT: String(cfg.apiPort),
    PG_HOST: cfg.pg.host,
    PG_PORT: String(cfg.pg.port),
    PG_USER: cfg.pg.user,
    PG_PASSWORD: cfg.pg.password,
    PG_DATABASE: database,
    PG_SSL_DISABLE: 'true',
    PG_POOL_MAX: '10',
    JWT_SECRET,
    FRONTEND_URL: cfg.webUrl,
    BACKEND_URL: cfg.apiUrl,
    CROSS_ORIGIN_URL: cfg.webUrl,
    EMAIL_ASSET_BASE_URL: cfg.webUrl,
    // Dummies: none of these can reach a real service.
    RESEND_API_KEY: 're_qa_kit_not_a_real_key',
    SUPABASE_URL: 'https://mock.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'qa-kit-mock',
    SUPABASE_ANON_KEY: 'qa-kit-mock',
    OPENAI_API_KEY: 'sk-qa-kit-not-a-real-key',
    ASSISTANT_ENABLED: 'false',
    SUPPORT_EMAIL: 'support@example.com',
    MAIL_DOMAIN: 'example.com',
    PUSH_DISABLED: 'true',
    ALERT_PUSH_DISABLED: 'true',
    ALERTS_ENABLED: 'false',
    REPORT_GENERATION_WORKER: 'false',
    PARENT_PAYMENTS_ENABLED: 'true',
    SHOP_IMAGES_LOCAL_DIR: path.join(cfg.outDir, 'shop-images'),
    // Stripe's signed webhooks only with `stripe listen` (optional); a placeholder otherwise.
    STRIPE_WEBHOOK_SECRET: cfg.stripe.webhookSecret || 'whsec_qakitplaceholdernotused',
    LOG_LEVEL: 'info',
  });
  if (cfg.stripe.secretKey) env.STRIPE_SECRET_KEY = cfg.stripe.secretKey;
  return env;
}

/** Points this process's own environment at the kit (for scripts that load backend modules in-process). */
function useBackendEnvHere(cfg, opts) {
  const env = backendEnv(cfg, opts);
  for (const key of Object.keys(process.env)) {
    if (!(key in env) && !/^(PATH|HOME|TMPDIR|LANG|USER|LOGNAME|TERM|SHELL|PWD|QA_.*)$/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, env);
}

module.exports = {
  load,
  backendEnv,
  useBackendEnvHere,
  mask,
  SafetyError,
  KIT,
  BACKEND,
  OUT,
  ENV_FILE,
  DB_NAME,
  TEST_DB_NAME,
  isKitDatabase,
  DB_MARKER,
  JWT_SECRET,
  LOCAL_HOSTS,
  isTestSecret,
  isLiveSecret,
  secretKeyFromBackendEnv,
};
