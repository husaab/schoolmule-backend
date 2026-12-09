#!/usr/bin/env node
// qa/shop/render-emails.js
//
// Every email the shop sends, built exactly as the outbox would build it
// (the backend's own email code), from the newest queued one of each kind in
// the kit's database. Saved as HTML and a PNG picture in qa/shop/out/emails/,
// with an index.html to open them all. Nothing is sent.
//
//   node qa/shop/render-emails.js
//
// Run check-api.js (or place a few orders by hand) first, so there is an
// email of each kind to show.

const fs = require('fs');
const path = require('path');
const config = require('./lib/config');

const cfg = config.load();
config.useBackendEnvHere(cfg);
process.env.LOG_LEVEL = 'warn';
require('./lib/guard');

const { SCHOOL } = require('./lib/seed');

const backend = (p) => require(path.join(cfg.backendDir, p));
const OUT = path.join(cfg.outDir, 'emails');

const KINDS = [
  ['shop_order_received', 'The family\'s receipt for an order', () => backend('services/shop/orderEmails').receivedHandler],
  ['shop_order_new', 'The office\'s "new order" email', () => backend('services/shop/orderEmails').placedHandler],
  ['shop_order_ready', 'The family: the order is ready (or on its way home)', () => backend('services/shop/orderEmails').readyHandler],
  ['shop_order_cancelled', 'The family: the order was cancelled', () => backend('services/shop/orderEmails').cancelledHandler],
  ['shop_order_reminder', 'The family: reminder to pay at the office', () => backend('services/shop/orderEmails').reminderHandler],
  ['shop_daily_summary', 'The office\'s daily summary of new orders', () => backend('services/shop/orderEmails').summaryHandler],
  ['shop_low_stock', 'The office: sizes an order just took to the low mark', () => backend('services/shop/orderEmails').lowStockHandler],
  ['payment_receipt', 'The ledger\'s receipt after paying at the counter (a shop order)', () => backend('services/payments/emails').receiptHandler],
  ['payment_refund', 'The ledger\'s refund email (a shop order)', () => backend('services/payments/emails').refundHandler],
];

async function main() {
  const db = backend('config/database');
  const { launch } = require('./lib/stripePay');
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launch({ headless: true });
  const index = [];
  let made = 0;
  try {
    for (const [kind, what, handlerOf] of KINDS) {
      const shopOnly = kind.startsWith('payment_')
        ? "AND x.subject_id IN (SELECT charge_id FROM charges WHERE source_type = 'shop_order')"
        : '';
      const { rows: [job] } = await db.query(
        `SELECT x.* FROM email_outbox x WHERE x.school = $1 AND x.kind = $2 ${shopOnly} ORDER BY x.created_at DESC LIMIT 1`,
        [SCHOOL.code, kind],
      );
      if (!job) {
        console.log(`${kind.padEnd(22)} none queued yet (run check-api.js first)`);
        index.push(`<li><b>${kind}</b>: ${what}. <i>None queued yet.</i></li>`);
        continue;
      }
      const built = await handlerOf().build(job, [], { now: new Date() });
      if (!built || !built.message) {
        console.log(`${kind.padEnd(22)} the newest one would be skipped (${built && built.skip}), as the outbox would`);
        index.push(`<li><b>${kind}</b>: ${what}. <i>The newest would not be sent: ${built && built.skip}.</i></li>`);
        continue;
      }
      const html = path.join(OUT, `${kind}.html`);
      const png = path.join(OUT, `${kind}.png`);
      fs.writeFileSync(html, built.message.html);
      const page = await browser.newPage();
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        let host = '';
        try { host = new URL(req.url()).hostname; } catch { /* data: */ }
        if (!host || config.LOCAL_HOSTS.has(host)) req.continue(); else req.abort();
      });
      await page.setViewport({ width: 680, height: 900 });
      await page.setContent(built.message.html, { waitUntil: 'load' });
      await page.screenshot({ path: png, fullPage: true });
      await page.close();
      made += 1;
      console.log(`${kind.padEnd(22)} to ${job.recipient_email} | "${built.message.subject}"`);
      index.push(`<li><b>${kind}</b>: ${what}.<br>To ${job.recipient_email}, subject <q>${built.message.subject.replace(/</g, '&lt;')}</q><br><a href="${kind}.html">Open the email</a> · <a href="${kind}.png">Picture</a></li>`);
    }
  } finally {
    await browser.close();
  }
  fs.writeFileSync(path.join(OUT, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Shop emails</title>
<body style="font-family:system-ui,sans-serif;max-width:760px;margin:24px auto;padding:0 16px;line-height:1.5">
<h1>The shop's emails</h1><p>Built from the kit's database on ${new Date().toLocaleString()}. None was sent.</p><ul>${index.join('\n')}</ul></body>`);
  console.log(`\n${made} email(s) saved in ${OUT} (open index.html).`);
  await db.end().catch(() => {});
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(`render-emails FAILED: ${error.message}`);
  process.exit(1);
});
