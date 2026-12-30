// services/billing/agreedActions.js
//
// What SchoolMule's owner does in Observe about billing a founder school: start
// it at the price they agreed on (agreed.js), change what is to come, stop it, and
// hold the school to paying or not. The school itself can do none of these.
//
// Where the school has a plan in Stripe that is changed first and our table
// after it: should the second fail, the daily look (agreedPlan.js) puts Stripe
// back to what the table, and the owner's screen, still say.

const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const standing = require('../schools/standing');
const { skipStale } = require('../email/staleEmail');
const { getSchoolBilling } = require('./billing');
const { billingStateOf, hasLiveSubscription, isAgreed } = require('./state');
const { BillingError, refuse, badInput } = require('./refusals');
const { monthOf, addMonths, centsIn, readTerms, monthName } = require('./agreed');
const { keepToTerms, liveOnes, billedMonths } = require('./agreedPlan');
const { withSchoolLock } = require('./locks');
const { lookAt, tellSoon } = require('./events');
const shown = require('./shown');

const STOPPED_BY_US = 'Stopped by SchoolMule';
const busy = () => new BillingError(409, 'CHECKOUT_BUSY', 'The school is doing something about its plan right now. Try again in a minute.');

/** For the log: "2027-01 7500, 2027-07 not billed". */
const written = (terms) => (terms?.length ? terms.map((t) => `${t.from} ${t.monthlyCents ?? 'not billed'}`).join(', ') : null);

/** The school's row, when billing was started for it. */
async function startedRow(code) {
  const row = await getSchoolBilling(code);
  if (!row) throw refuse('SCHOOL_NOT_FOUND');
  if (!isAgreed(row)) throw new BillingError(409, 'NOT_STARTED', "Billing hasn't been started for this school.");
  return row;
}

const deleteTerms = 'DELETE FROM billing_price_schedule WHERE school = $1';
const insertTerms = `
  INSERT INTO billing_price_schedule (school, starts_on, monthly_cents)
  SELECT $1, (t.month || '-01')::date, t.cents FROM unnest($2::text[], $3::int[]) AS t(month, cents)`;

/**
 * Write to a school's row and its terms together, whatever `decide` says of the row as it is.
 * @param {string} code
 * @param {(row: object) => { columns?: Record<string, unknown>, terms?: object[]|null }} decide may throw. `terms`: the new ones, null for none
 */
async function write(code, decide) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT 1 FROM schools WHERE school_code::text = $1 FOR NO KEY UPDATE', [code]);
    if (!rows.length) throw refuse('SCHOOL_NOT_FOUND');
    const row = await getSchoolBilling(code, client);
    const { columns = {}, terms } = decide(row);
    if (terms !== undefined) {
      await client.query(deleteTerms, [code]);
      if (terms) await client.query(insertTerms, [code, terms.map((t) => t.from), terms.map((t) => t.monthlyCents)]);
    }
    const names = Object.keys(columns);
    if (names.length) await client.query(`UPDATE schools SET ${names.map((name, i) => `${name} = $${i + 2}`).join(', ')} WHERE school_code::text = $1`, [code, ...Object.values(columns)]);
    if (billingStateOf(row) === 'read_only' && billingStateOf(await getSchoolBilling(code, client)) !== 'read_only') await skipStale(client, code);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  standing.refresh(code);
  shown.forget(code);
}

/** Write down what became of these in Stripe. It was done: a fault here doesn't undo it. */
async function lookAfter(stripe, code, ids) {
  for (const id of ids) {
    await lookAt(stripe, id).catch((err) => logger.warn({ err: bareError(err), school: code }, "Billing: a change was made in Stripe and couldn't be written down yet"));
  }
}

/**
 * Start billing a founder school at the price agreed with it. Its administrators
 * are asked for a card; nothing is charged before there is one.
 * @param {string} code
 * @param {unknown} input the terms, agreed.js
 */
async function startBilling(code, input, now = new Date()) {
  const terms = readTerms(input, now);
  if (terms[0].from < monthOf(now)) throw badInput('Billing can start this month or later.');
  await write(code, (row) => {
    if (row.origin === 'self_serve') throw new BillingError(409, 'NOT_A_FOUNDER_SCHOOL', 'This school made itself and chooses its own plan. Give it a custom price instead.');
    if (row.billing_exempt) throw new BillingError(409, 'SCHOOL_IS_EXEMPT', 'This school is marked as never billed. Turn that off first.');
    if (row.billing_started_at) throw new BillingError(409, 'ALREADY_STARTED', 'Billing has been started for this school. Change its schedule instead.');
    if (hasLiveSubscription(row)) throw new BillingError(409, 'HAS_SUBSCRIPTION', 'This school has a subscription in Stripe already. Cancel it there first.');
    // Terms left from a school of the same name that was deleted go with this.
    // And what a plan before this one still owed is no trouble of this one's.
    return { columns: { billing_started_at: new Date(), billing_enforced: false, billing_enforced_at: null, past_due_since: null }, terms };
  });
  tellSoon(code);
  return { before: null, after: written(terms) };
}

/** Which months can't be changed any more: billed, or being billed. -> (month) => boolean */
async function whatIsBilled(stripe, row, live, now) {
  if (live.length) {
    const current = [monthOf(now), ...live.map((s) => monthOf(s.items.data[0].current_period_start * 1000))].sort().at(-1);
    return { months: null, until: current };
  }
  const months = row.stripe_customer_id ? [...await billedMonths(stripe, row.stripe_customer_id)].sort() : [];
  return { months, until: months.at(-1) ?? null };
}

/** Change what a school is to pay from a later month on. */
async function editTerms(code, input, stripe, now = new Date()) {
  const terms = readTerms(input, now);
  await startedRow(code);
  const { before, ids } = await withSchoolLock(code, busy, async (stillMine) => {
    const row = await startedRow(code);
    const was = row.billing_terms ?? [];
    if (written(was) === written(terms)) return { before: was, ids: [] };
    if (row.stripe_customer_id && !stripe) throw refuse('BILLING_NOT_READY');

    const live = row.stripe_customer_id ? await liveOnes(stripe, row) : [];
    const { months, until } = await whatIsBilled(stripe, row, live, now);
    for (let month = [was[0]?.from, terms[0].from].filter(Boolean).sort()[0]; until && month <= until; month = addMonths(month, 1)) {
      if (months && !months.includes(month)) continue;
      if (centsIn(was, month) !== centsIn(terms, month)) {
        throw new BillingError(409, 'MONTH_ALREADY_BILLED', `${monthName(month)} has been billed already, or is being billed now. Change a later month.`);
      }
    }
    if (!live.length && terms[0].from !== was[0]?.from && terms[0].from < monthOf(now)) throw badInput('Billing can start this month or later.');

    for (const sub of live) {
      await stillMine();
      await keepToTerms(stripe, code, sub, terms);
    }
    await write(code, (now_) => { if (!isAgreed(now_)) throw busy(); return { terms }; });
    return { before: was, ids: live.map((s) => s.id) };
  });
  await lookAfter(stripe, code, ids);
  return { before: written(before), after: written(terms) };
}

/**
 * Stop billing: its plan ends in Stripe at once, nothing is given back, and the
 * school pays nothing again, as before. An invoice it owes stays open in Stripe,
 * and its card is not tried any more.
 */
async function stopBilling(code, stripe) {
  await startedRow(code);
  const { before, ids } = await withSchoolLock(code, busy, async (stillMine) => {
    const row = await startedRow(code);
    if (row.stripe_customer_id && !stripe) throw refuse('BILLING_NOT_READY');
    const live = row.stripe_customer_id ? await liveOnes(stripe, row) : [];
    for (const sub of live) {
      await stillMine();
      await stripe.cancelSubscription(sub.id, { comment: STOPPED_BY_US });
    }
    await write(code, () => ({ columns: { billing_started_at: null, billing_enforced: false, billing_enforced_at: null }, terms: null }));
    return { before: written(row.billing_terms) ?? 'started', ids: live.map((s) => s.id) };
  });
  await lookAfter(stripe, code, ids);
  return { before, after: null };
}

/** Hold a school to paying, with the ordinary days of grace and then read-only, or not any more. */
async function setEnforced(code, enforced) {
  if (typeof enforced !== 'boolean') throw badInput('enforced must be true or false.');
  let before;
  await write(code, (row) => {
    if (!isAgreed(row)) throw new BillingError(409, 'NOT_STARTED', "Billing hasn't been started for this school.");
    before = row.billing_enforced;
    return before === enforced ? {} : { columns: { billing_enforced: enforced, billing_enforced_at: enforced ? new Date() : null } };
  });
  tellSoon(code);
  return { before, after: enforced };
}

module.exports = { startBilling, editTerms, stopBilling, setEnforced };
