#!/usr/bin/env node
// qa/shop/setup-db.js
//
// Makes the kit's own database, schoolmule_shop_qa, on the local Postgres
// named in qa.env: the app's tables (from the test schema,
// __tests__/integration/setup/seed.sql) and the kit's people (lib/seed.js).
//
//   node qa/shop/setup-db.js           make it if it isn't there, and (re)seed it
//   node qa/shop/setup-db.js --reset   throw it away and start again (also clears the product photos)
//
// Refuses any database host that isn't this computer.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./lib/config');
const { pool, readMarker, explainConnectError } = require('./lib/db');
const {
  seed, PASSWORD, PEOPLE, SCHOOL, OTHER_SCHOOL, DISCOUNT,
} = require('./lib/seed');

const SCHEMA_FILE = path.join(config.BACKEND, '__tests__', 'integration', 'setup', 'seed.sql');

const schemaSha = () => crypto.createHash('sha1').update(fs.readFileSync(SCHEMA_FILE)).digest('hex').slice(0, 12);

async function main() {
  const reset = process.argv.includes('--reset');
  const cfg = config.load();
  const name = cfg.dbName;
  console.log(`Kit database: ${name} on ${cfg.pg.host}:${cfg.pg.port} (user ${cfg.pg.user})`);

  let state;
  try {
    state = await readMarker(cfg, name);
  } catch (error) {
    throw new Error(explainConnectError(cfg, error));
  }

  const admin = pool(cfg, 'postgres');
  try {
    if (state.exists && !state.marker && !reset) {
      throw new Error(`A database called ${name} already exists but the kit didn't make it. Run with --reset to replace it.`);
    }
    if (state.exists && reset) {
      const { rows } = await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [name],
      );
      if (rows.length) console.log(`Closed ${rows.length} connection(s) to it (a running kit backend stops; start it again afterwards).`);
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      console.log('Old database removed.');
      fs.rmSync(path.join(cfg.outDir, 'shop-images'), { recursive: true, force: true });
      console.log('Old product photos removed.');
    }
    if (!state.exists || reset) {
      await admin.query(`CREATE DATABASE ${name}`);
      console.log('Database created.');
    }
  } finally {
    await admin.end();
  }

  const db = pool(cfg, name);
  try {
    const { rows: [{ ready }] } = await db.query("SELECT to_regclass('public.shop_orders') IS NOT NULL AS ready");
    const sha = schemaSha();
    if (!ready) {
      process.stdout.write('Loading the app\'s tables (about 10 seconds)... ');
      await db.query(fs.readFileSync(SCHEMA_FILE, 'utf8'));
      console.log('done.');
    } else if (state.marker && state.marker.schemaSha !== sha) {
      console.log('NOTE: the app\'s tables changed since this database was made. If something fails, run with --reset.');
    }
    const marker = JSON.stringify({ kit: config.DB_MARKER, schemaSha: ready && state.marker ? state.marker.schemaSha : sha, madeAt: new Date().toISOString() });
    await db.query(`COMMENT ON DATABASE ${name} IS '${marker.replace(/'/g, "''")}'`);

    await db.query('BEGIN');
    await seed(db, { stripeAccountId: cfg.stripe.accountId });
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await db.end();
  }

  fs.mkdirSync(path.join(cfg.outDir, 'shop-images'), { recursive: true });
  console.log('\nReady. The kit\'s people (password for all: ' + PASSWORD + '):');
  for (const p of PEOPLE) console.log(`  ${p.email.padEnd(30)} ${p.what}`);
  console.log(`\nSchools: ${SCHOOL.name} (link name ${SCHOOL.slug}) and ${OTHER_SCHOOL.name} (${OTHER_SCHOOL.slug}).`);
  console.log(`A discount code to try at checkout: ${DISCOUNT.code} (${DISCOUNT.percent}% off everything, no limits).`);
  console.log(cfg.stripe.accountId
    ? `Stripe: the test school is connected to the sandbox account in qa.env (${cfg.stripe.accountId.slice(0, 5)}…).`
    : 'Stripe: no sandbox account in qa.env, so the test school can\'t take cards (card checks will be SKIPPED).');
}

main().catch((error) => {
  console.error(`\nsetup-db FAILED: ${error.message}`);
  process.exit(1);
});
