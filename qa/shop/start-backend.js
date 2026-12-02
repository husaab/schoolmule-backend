#!/usr/bin/env node
// qa/shop/start-backend.js
//
// Starts the backend for QA: on the kit's port, against the kit's database
// only, with an environment built from nothing (lib/config.js backendEnv)
// and the guard loaded first (lib/guard.js: no .env, no network beyond this
// computer and Stripe's sandbox, live Stripe keys refused). Prints nothing
// secret. Leave it running in its own terminal window; Ctrl+C stops it.
//
//   node qa/shop/start-backend.js

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const config = require('./lib/config');
const { readMarker, explainConnectError } = require('./lib/db');

const portInUse = (port) => new Promise((resolve) => {
  const socket = net.connect({ port, host: '127.0.0.1' });
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
});

async function waitForHealth(url, child, ms = 60000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (child.exitCode !== null) return false;
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function main() {
  const cfg = config.load({ backendEnvFallback: true });

  let state;
  try {
    state = await readMarker(cfg);
  } catch (error) {
    throw new Error(explainConnectError(cfg, error));
  }
  if (!state.exists) throw new Error('The kit\'s database isn\'t there yet. Run: node qa/shop/setup-db.js');
  if (!state.marker) throw new Error(`The database ${cfg.dbName} wasn't made by the kit. Run: node qa/shop/setup-db.js --reset`);

  if (await portInUse(cfg.apiPort)) {
    throw new Error(`Something is already using port ${cfg.apiPort}. Stop it (or the kit's backend you started earlier), `
      + `or pick another port with QA_API_PORT in qa.env. To see what it is: lsof -nP -iTCP:${cfg.apiPort} -sTCP:LISTEN`);
  }

  const runDir = path.join(cfg.outDir, 'run'); // an empty folder: no .env can be found from here
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(path.join(cfg.outDir, 'shop-images'), { recursive: true });
  const logFile = path.join(cfg.outDir, 'backend.log');
  const log = fs.createWriteStream(logFile, { flags: 'a' });

  console.log('Starting the backend for shop QA');
  console.log(`  API:        ${cfg.apiUrl}/api`);
  console.log(`  Database:   ${cfg.dbName} on ${cfg.pg.host}:${cfg.pg.port} (this computer only)`);
  console.log(`  Website:    expected at ${cfg.webUrl} (start it with: node qa/shop/start-web.js)`);
  console.log(`  Stripe:     ${cfg.stripe.secretKey ? `sandbox key ${config.mask(cfg.stripe.secretKey)} from ${cfg.stripe.secretSource}` : 'no key: card payments are off (card checks will be SKIPPED)'}`);
  console.log(`  Webhooks:   ${cfg.stripe.webhookSecret ? 'signed with the secret from `stripe listen`' : 'none (fine: a card payment is recorded when the page comes back from Stripe)'}`);
  console.log('  Emails:     never sent (queued in the database; see render-emails.js)');
  console.log(`  Photos:     ${path.join(cfg.outDir, 'shop-images')}`);
  console.log(`  Log:        ${logFile}`);
  for (const note of cfg.notes) console.log(`\n  NOTE: ${note}`);
  console.log('');

  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'lib', 'guard.js'), path.join(cfg.backendDir, 'server.js')], {
    cwd: runDir,
    env: config.backendEnv(cfg),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const quiet = process.argv.includes('--quiet');
  child.stdout.on('data', (chunk) => { log.write(chunk); if (!quiet) process.stdout.write(chunk); });
  child.stderr.on('data', (chunk) => { log.write(chunk); process.stderr.write(chunk); });
  const stop = () => child.kill('SIGTERM');
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  child.on('exit', (code, signal) => {
    console.log(`\nThe kit's backend stopped (${signal || `exit ${code}`}).`);
    process.exit(code === null ? 0 : code);
  });

  if (await waitForHealth(cfg.apiUrl, child)) {
    console.log(`\n[qa-kit] Ready at ${cfg.apiUrl}. Leave this window open. Ctrl+C stops it.\n`);
  } else if (child.exitCode === null) {
    console.log('\n[qa-kit] The backend is taking long to answer. Check the messages above.\n');
  }
}

main().catch((error) => {
  console.error(`\nstart-backend FAILED: ${error.message}`);
  process.exit(1);
});
