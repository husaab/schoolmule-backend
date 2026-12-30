// services/billing/unknownCustomers.js
//
// Schools whose customer Stripe says it never had. Stripe goes on answering for
// a customer somebody deleted, so this means the key is wrong: another account's,
// or the other mode's (or the school's customer was made with one). Nothing is
// written about such a school's plan, and SchoolMule's owner is told.
//
// Told once for as long as it lasts, in one notice for all the schools it is
// about: a wrong key would otherwise send one a school, every day. billing_notices
// remembers which schools were in a notice, and forgets one when Stripe knows
// its customer again.

const db = require('../../config/database');
const { noticeUnknownCustomers } = require('./emails');

const KIND = 'stripe_customer_unknown';

const selectCustomers = `
  SELECT school_code::text AS code, stripe_customer_id AS customer FROM schools WHERE stripe_customer_id IS NOT NULL ORDER BY 1`;
const selectTold = 'SELECT 1 FROM billing_notices WHERE kind = $1 AND ($2::text IS NULL OR school = $2) LIMIT 1';
const claim = `
  INSERT INTO billing_notices (school, kind, sent_on)
  SELECT code, $1, (NOW() AT TIME ZONE 'America/Toronto')::date FROM unnest($2::text[]) AS code
  ON CONFLICT (school, kind) DO NOTHING RETURNING school`;
const forget = 'DELETE FROM billing_notices WHERE kind = $1 AND school = ANY($2::text[])';
const forgetOthers = 'DELETE FROM billing_notices WHERE kind = $1 AND school <> ALL($2::text[])';

async function askAboutAll(stripe) {
  const { rows } = await db.query(selectCustomers);
  const unknown = [];
  for (const { code, customer } of rows) if (!(await stripe.findCustomer(customer))) unknown.push(code);
  await db.query(forgetOthers, [KIND, unknown]);
  const { rows: added } = await db.query(claim, [KIND, unknown]);
  if (!added.length) return;
  const news = added.map((r) => r.school);
  // Not sent: the next time it is met tries again.
  if (!(await noticeUnknownCustomers({ schools: unknown, news, of: rows.length }))) await db.query(forget, [KIND, news]);
}

let asking = null;
/** Ask Stripe about every school's customer, once at a time in this process, and tell the owner what is new. */
const askOnce = (stripe) => { asking ??= askAboutAll(stripe).finally(() => { asking = null; }); return asking; };

const told = async (code) => (await db.query(selectTold, [KIND, code])).rows.length > 0;

/** This school's customer turned out to be unknown to Stripe. */
const report = async (stripe, code) => { if (!(await told(code))) await askOnce(stripe); };

/** Once a day: is what the owner was told still so? */
const recheck = async (stripe) => { if (await told(null)) await askOnce(stripe); };

module.exports = { report, recheck, KIND };
