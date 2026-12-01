#!/usr/bin/env node
// qa/shop/start-web.js
//
// Starts the website (the web repo next to this one) in development mode,
// pointed at the kit's backend. Every setting that could point it somewhere
// else is passed here, so the web repo's own .env.local can't: Next.js
// never lets a .env file replace a variable that is already set.
//
//   node qa/shop/start-web.js           start it (leave the window open; Ctrl+C stops it)
//   node qa/shop/start-web.js --print   only show the command (the Stripe key hidden)
//
// Only one `next dev` can run per web checkout: stop any other first.

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const config = require('./lib/config');

const portInUse = (port) => new Promise((resolve) => {
  const socket = net.connect({ port, host: '127.0.0.1' });
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
});

function webEnv(cfg) {
  const env = {};
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'LOGNAME', 'TERM', 'SystemRoot', 'TEMP', 'TMP']) if (process.env[k] !== undefined) env[k] = process.env[k];
  return Object.assign(env, {
    // The one address the website calls for everything.
    NEXT_PUBLIC_BASE_URL: `${cfg.apiUrl}/api`,
    // The Stripe sandbox key for the payment form, or empty (no card form): never the one in .env.local.
    NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: cfg.stripe.publishableKey || '',
    // Everything else the website reads, set to harmless values.
    NEXT_PUBLIC_SUPABASE_URL: 'https://mock.supabase.co',
    NEXT_PUBLIC_GOOGLE_CLIENT_ID: '',
    NEXT_PUBLIC_GOOGLE_API_KEY: '',
    OPENAI_API_KEY: 'sk-qa-kit-not-a-real-key',
    NEXT_TELEMETRY_DISABLED: '1',
  });
}

async function main() {
  const cfg = config.load();
  const nextBin = path.join(cfg.webDir, 'node_modules', 'next', 'dist', 'bin', 'next');
  const shown = [
    `cd "${cfg.webDir}"`,
    `NEXT_PUBLIC_BASE_URL=${cfg.apiUrl}/api NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=${cfg.stripe.publishableKey ? 'pk_test_…(from qa.env)' : '""'} \\`,
    '  NEXT_PUBLIC_SUPABASE_URL=https://mock.supabase.co NEXT_PUBLIC_GOOGLE_CLIENT_ID="" NEXT_PUBLIC_GOOGLE_API_KEY="" OPENAI_API_KEY=sk-qa-kit-not-a-real-key \\',
    `  node node_modules/next/dist/bin/next dev --webpack -p ${cfg.webPort}`,
  ].join('\n');
  if (process.argv.includes('--print')) {
    console.log(`The command start-web.js runs:\n\n${shown}\n`);
    return;
  }
  if (!fs.existsSync(path.join(cfg.webDir, 'package.json'))) {
    throw new Error(`No web repo at ${cfg.webDir}. Clone it next to the backend (as "schoolmule"), or set QA_WEB_DIR in qa.env.`);
  }
  if (!fs.existsSync(nextBin)) throw new Error(`The website's packages aren't installed. Run: cd "${cfg.webDir}" && npm install`);
  if (await portInUse(cfg.webPort)) {
    throw new Error(`Something is already using port ${cfg.webPort} (another website dev server?). Stop it, or set QA_WEB_PORT in qa.env `
      + `and restart the kit's backend too. To see what it is: lsof -nP -iTCP:${cfg.webPort} -sTCP:LISTEN`);
  }

  console.log('Starting the website for shop QA');
  console.log(`  Website:   ${cfg.webUrl}  (the shop: ${cfg.webUrl}/maple-grove/shop)`);
  console.log(`  Calls:     ${cfg.apiUrl}/api (the kit's backend), whatever .env.local says`);
  console.log(`  Stripe:    ${cfg.stripe.publishableKey ? `publishable key ${config.mask(cfg.stripe.publishableKey)} from qa.env` : 'no publishable key: the card form inside the page won\'t show (card checks in the browser will fail or be SKIPPED)'}`);
  console.log('  The first visit to each page takes a while (it is built then).\n');

  const child = spawn(process.execPath, [nextBin, 'dev', '--webpack', '-p', String(cfg.webPort)], { cwd: cfg.webDir, env: webEnv(cfg), stdio: ['ignore', 'pipe', 'pipe'] });
  const watch = (chunk) => {
    const s = chunk.toString();
    if (/Unable to acquire lock|is another instance of next dev running/i.test(s)) {
      console.error(`\n[qa-kit] Another "next dev" is already running for ${cfg.webDir}. Only one can run per checkout: stop it first`
        + ' (find it with: ps -axo pid,command | grep "next dev"), then run this again.\n');
    }
  };
  child.stdout.on('data', (c) => { process.stdout.write(c); watch(c); });
  child.stderr.on('data', (c) => { process.stderr.write(c); watch(c); });
  const stop = () => child.kill('SIGTERM');
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  child.on('exit', (code, signal) => {
    console.log(`\nThe website stopped (${signal || `exit ${code}`}).`);
    process.exit(code === null ? 0 : code);
  });
}

main().catch((error) => {
  console.error(`\nstart-web FAILED: ${error.message}`);
  process.exit(1);
});
