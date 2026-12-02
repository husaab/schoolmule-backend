#!/usr/bin/env node
// qa/shop/jobs.js
//
// The shop's timed jobs, run by hand for QA, and a way to move an order's
// clock so they have something to do. It calls the backend's own functions
// (no application code is changed), on the kit's database only.
//
//   node qa/shop/jobs.js sweep                    unpaid card orders past their hour are cancelled (the 5-minute pass)
//   node qa/shop/jobs.js hourly                   the hourly pass: reminders and expiry of unpaid pay-at-the-office orders, then the daily summary if due
//   node qa/shop/jobs.js summary [--at <time>]    the daily summary only, as if it were 4:05 p.m. (default: the next 4:05 p.m.,
//                                                 school time, of a day that has had no summary yet)
//   node qa/shop/jobs.js expire-card <number>     a card order still waiting for payment: its hour is over (then open its page, or run sweep)
//   node qa/shop/jobs.js age-office <number> --reminder   a pay-at-the-office order: 2 days old, 1 day left on its hold (then run hourly)
//   node qa/shop/jobs.js age-office <number> --expired    a pay-at-the-office order: its hold ran out an hour ago (then run hourly)
//   node qa/shop/jobs.js emails [<number>]        the shop emails queued (for one order, or the newest 30)
//
// <number> is the order number the office sees (#1001 or 1001). Orders of the test school only.

const config = require('./lib/config');

const cfg = config.load({ backendEnvFallback: true });
config.useBackendEnvHere(cfg);
process.env.LOG_LEVEL = 'warn';
require('./lib/guard');

const { SCHOOL } = require('./lib/seed');

const backend = (p) => require(require('path').join(cfg.backendDir, p));

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Stripe's client in sandbox mode, or a stand-in that says Stripe isn't set up. */
function stripeClient() {
  const charges = backend('services/payments/charges');
  const client = charges.clientOrNull();
  if (client) return client;
  const off = async () => { throw new Error('Stripe is not set up in the QA kit (no sandbox key)'); };
  return { livemode: false, mode: 'test', retrieveCheckoutSession: off, expireCheckoutSession: off };
}

/** The next 4:05 p.m. in Toronto after `from`. */
function nextFourPm(from = new Date()) {
  const day = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  for (let add = 0; add < 3; add += 1) {
    const candidateDay = day(new Date(from.getTime() + add * 86400000));
    // 16:05 Toronto: try both offsets (EST -05:00, EDT -04:00) and keep the one that reads 16:05 there.
    for (const offset of ['-05:00', '-04:00']) {
      const t = new Date(`${candidateDay}T16:05:00${offset}`);
      const hm = t.toLocaleTimeString('en-CA', { timeZone: 'America/Toronto', hour12: false, hour: '2-digit', minute: '2-digit' });
      if (hm === '16:05' && t > from) return t;
    }
  }
  throw new Error('could not work out 4 p.m.');
}

async function orderByNumber(db, raw) {
  const n = Number(String(raw || '').replace(/^#/, ''));
  if (!Number.isInteger(n)) throw new Error('Give the order number, like 1001.');
  const { rows: [o] } = await db.query(
    'SELECT order_id, order_number, status, method, pay_by, hold_until, created_at FROM shop_orders WHERE school = $1 AND livemode = false AND order_number = $2',
    [SCHOOL.code, n],
  );
  if (!o) throw new Error(`No order #${n} at ${SCHOOL.name}.`);
  return o;
}

async function main() {
  const [command, arg] = process.argv.slice(2);
  const db = backend('config/database');
  const lifecycle = backend('services/shop/lifecycle');
  const dailySummary = backend('services/shop/dailySummary');
  backend('services/shop/ledgerSource');

  switch (command) {
    case 'sweep': {
      const cancelled = await lifecycle.sweep({ client: stripeClient() });
      console.log(`Sweep done: ${cancelled} unpaid card order(s) cancelled.`);
      break;
    }
    case 'hourly': {
      const done = await lifecycle.hourly({ client: stripeClient(), now: new Date() });
      console.log(`Hourly pass done: ${done.reminded} reminder(s) queued, ${done.expired} order(s) cancelled because their hold ran out, ${done.summaries} daily summar${done.summaries === 1 ? 'y' : 'ies'} queued.`);
      break;
    }
    case 'summary': {
      const atIndex = process.argv.indexOf('--at');
      const { livemode } = stripeClient();
      let now = atIndex > 0 ? new Date(process.argv[atIndex + 1]) : nextFourPm();
      if (Number.isNaN(now.getTime())) throw new Error('--at needs a date and time, like 2026-12-01T16:05:00-05:00');
      // A day gets one summary (the outbox keeps one per school and day): by default, move on to a day that hasn't had one.
      for (let i = 0; atIndex < 0 && i < 60; i += 1) {
        const day = now.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
        const { rows } = await db.query('SELECT 1 FROM email_outbox WHERE kind = $1 AND dedupe_key = $2 LIMIT 1', ['shop_daily_summary', `shop:summary:${SCHOOL.code}:${livemode ? 'live' : 'test'}:${day}`]);
        if (rows.length === 0) break;
        now = nextFourPm(new Date(now.getTime() + 3600000));
      }
      const queued = await dailySummary.sendDue({ livemode, now });
      console.log(`Daily summary as at ${now.toLocaleString('en-CA', { timeZone: 'America/Toronto' })} (Toronto): ${queued} queued.`);
      if (queued === 0) console.log('Nothing queued: the shop must be set to "one summary a day" (Shop settings), with new orders since the last summary.');
      break;
    }
    case 'expire-card': {
      const o = await orderByNumber(db, arg);
      if (o.method !== 'card' || o.status !== 'awaiting_payment') throw new Error(`Order #${o.order_number} is ${o.status}, paid by ${o.method}: only a card order still waiting for payment can run out of time.`);
      await db.query("UPDATE shop_orders SET pay_by = now() - interval '10 minutes' WHERE order_id = $1", [o.order_id]);
      console.log(`Order #${o.order_number}: its hour to pay is over. Open its order page, or run: node qa/shop/jobs.js sweep`);
      break;
    }
    case 'age-office': {
      const o = await orderByNumber(db, arg);
      if (o.method !== 'office') throw new Error(`Order #${o.order_number} is paid by card, not at the office.`);
      if (process.argv.includes('--expired')) {
        await db.query("UPDATE shop_orders SET created_at = LEAST(created_at, now() - interval '8 days'), hold_until = now() - interval '1 hour' WHERE order_id = $1", [o.order_id]);
        console.log(`Order #${o.order_number}: its hold ran out an hour ago. Run: node qa/shop/jobs.js hourly`);
      } else {
        await db.query("UPDATE shop_orders SET created_at = LEAST(created_at, now() - interval '2 days'), hold_until = now() + interval '1 day', reminded_at = NULL WHERE order_id = $1", [o.order_id]);
        console.log(`Order #${o.order_number}: placed 2 days ago, 1 day left on its hold. Run: node qa/shop/jobs.js hourly`);
      }
      break;
    }
    case 'emails': {
      const params = [SCHOOL.code];
      let where = "x.school = $1 AND x.kind LIKE ANY (ARRAY['shop_%', 'payment_%'])";
      if (arg) {
        const o = await orderByNumber(db, arg);
        params.push(o.order_id);
        where += ' AND (x.subject_id = $2 OR x.subject_id = (SELECT charge_id FROM shop_orders WHERE order_id = $2))';
      }
      const { rows } = await db.query(
        `SELECT x.kind, x.recipient_email, x.status, x.created_at FROM email_outbox x WHERE ${where} ORDER BY x.created_at DESC LIMIT 30`,
        params,
      );
      if (rows.length === 0) console.log('No shop emails queued yet.');
      for (const r of rows) console.log(`${r.created_at.toISOString().slice(0, 19).replace('T', ' ')}  ${r.kind.padEnd(22)} ${r.recipient_email || '-'}  [${r.status}]`);
      console.log('\nEmails are never delivered by the kit. To see them: node qa/shop/render-emails.js');
      break;
    }
    default:
      console.log('Usage: node qa/shop/jobs.js sweep | hourly | summary [--at <time>] | expire-card <number> | age-office <number> --reminder|--expired | emails [<number>]');
      process.exitCode = command ? 1 : 0;
  }
  await pause(1500); // let a queued email's first send attempt finish
  await db.end().catch(() => {});
}

main().then(() => process.exit(process.exitCode || 0)).catch((error) => {
  console.error(`jobs FAILED: ${error.message}`);
  process.exit(1);
});
