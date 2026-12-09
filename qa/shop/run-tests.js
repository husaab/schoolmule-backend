#!/usr/bin/env node
// qa/shop/run-tests.js
//
// The backend's own automated tests for the shop and payments, against a
// test database of the kit's own (schoolmule_shop_qa_test, on the local
// Postgres in qa.env; the tests wipe and rebuild it every run). Then the
// commands for the website's and the app's tests.
//
//   node qa/shop/run-tests.js            unit and integration tests (about 3 to 6 minutes)
//   node qa/shop/run-tests.js --unit     unit tests only (no database needed, under a minute)
//
// The tests run with an environment built from nothing and from a folder
// with no .env in it, so the backend's .env (production) can't reach them.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const config = require('./lib/config');
const { pool, readMarker, explainConnectError } = require('./lib/db');

const INTEGRATION = [
  'shopCatalogue', 'shopVariants', 'shopPhotos', 'shopStock', 'shopStorefront', 'shopOrders',
  'shopOfficeOrders', 'shopOfficeLifecycle', 'shopIsolation', 'parentShop', 'shopExtras', 'shopCounter', 'shopHandout', 'shopOptions', 'shopLimits',
  'shopBundles', 'shopDiscounts',
  'payments', 'paymentsTax', 'paymentsWebhook', 'formPayments', 'officePayments', 'paymentRequests',
].map((name) => `__tests__/integration/routes/${name}.routes.test.js`);
const UNIT = [
  '__tests__/unit/services/parentShop.test.js', '__tests__/unit/services/shopOfficeView.test.js', '__tests__/unit/services/shopOptions.test.js',
  '__tests__/unit/services/shopBundles.test.js', '__tests__/unit/services/shopDiscounts.test.js',
  '__tests__/unit/services/payments/',
  '__tests__/unit/config/permissions.test.js',
];

async function ensureTestDb(cfg) {
  let state;
  try {
    state = await readMarker(cfg, cfg.testDbName);
  } catch (error) {
    throw new Error(explainConnectError(cfg, error));
  }
  if (state.exists && !state.marker) throw new Error(`A database called ${cfg.testDbName} exists but the kit didn't make it. Remove it, or pick another Postgres.`);
  if (!state.exists) {
    const admin = pool(cfg, 'postgres');
    try {
      await admin.query(`CREATE DATABASE ${cfg.testDbName}`);
      await admin.query(`COMMENT ON DATABASE ${cfg.testDbName} IS '${JSON.stringify({ kit: config.DB_MARKER, purpose: 'tests' })}'`);
    } finally {
      await admin.end();
    }
    console.log(`Made the kit's test database ${cfg.testDbName}.`);
  }
}

function jest(cfg, configFile, files, extraEnv = {}) {
  const runDir = path.join(cfg.outDir, 'run'); // no .env here
  fs.mkdirSync(runDir, { recursive: true });
  const env = {};
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'TERM']) if (process.env[k] !== undefined) env[k] = process.env[k];
  Object.assign(env, { NODE_ENV: 'test', ...extraEnv });
  const args = [
    path.join(cfg.backendDir, 'node_modules', 'jest', 'bin', 'jest.js'),
    '--config', path.join(cfg.backendDir, '__tests__', configFile),
    '--no-watchman', '--runInBand',
    ...files.map((f) => path.join(cfg.backendDir, f)),
  ];
  const res = spawnSync(process.execPath, args, { cwd: runDir, env, stdio: 'inherit' });
  return res.status === null ? 1 : res.status;
}

async function main() {
  const cfg = config.load();
  const unitOnly = process.argv.includes('--unit');
  const results = [];

  console.log('\n── Backend unit tests: shop and payments ──');
  results.push(['backend unit (shop, payments)', jest(cfg, 'jest.unit.config.js', UNIT)]);

  if (!unitOnly) {
    await ensureTestDb(cfg);
    console.log(`\n── Backend integration tests: shop and payments, on ${cfg.testDbName} at ${cfg.pg.host}:${cfg.pg.port} ──`);
    results.push(['backend integration (shop, payments)', jest(cfg, 'jest.integration.config.js', INTEGRATION, {
      CI: '1', // the database is already running: don't start Docker
      PG_HOST: cfg.pg.host, PG_PORT: String(cfg.pg.port), PG_USER: cfg.pg.user, PG_PASSWORD: cfg.pg.password, PG_DATABASE: cfg.testDbName,
    })]);
  }

  console.log('\n── Results ──');
  for (const [name, code] of results) console.log(`${code === 0 ? 'PASS   ' : 'FAIL   '} ${name}`);
  const npmBin = 'export TEC_NPM_BIN_DIR="$(dirname "$(realpath "$(command -v node)")")"   # only on a computer whose npm needs it';
  console.log(`
── The website's and the app's own tests (run them yourself) ──
Website (${cfg.webDir}):
  cd "${cfg.webDir}"
  ${npmBin}
  npx tsc --noEmit -p .
  npx vitest run src/lib/shop src/lib/parentShop                                        # the shop's logic
  npx vitest run                                                                        # everything

App (${cfg.appDir}):
  cd "${cfg.appDir}"
  npx tsc --noEmit
  npx vitest run
  npx jest test/screens/shop test/screens/payments.shop                                 # the shop's screens
  npx jest                                                                              # every screen test
`);
  process.exit(results.some(([, code]) => code !== 0) ? 1 : 0);
}

main().catch((error) => {
  console.error(`run-tests FAILED: ${error.message}`);
  process.exit(1);
});
