// services/billing/columns.js
//
// The billing columns of a schools row (alias `s`), for the queries every
// school goes through: its standing, the email gate, sign-in, Observe's list.
// Should a server run before billing_migration.sql is applied, those must go on
// as they did: the first "no such column" makes this process ask without them
// from then on, with billing off (rules.billingOn), and says so once.

const logger = require('../../logger');

const UNDEFINED_COLUMN = '42703';

// name -> what stands in for it before the migration
const STATE = {
  billing_exempt: 'FALSE', stripe_subscription_id: 'NULL::text', subscription_status: 'NULL::text', subscription_first_paid_at: 'NULL::timestamptz',
  billing_first_paid_at: 'NULL::timestamptz', billing_paid_to: 'NULL::timestamptz',
  current_period_end: 'NULL::timestamptz', cancel_at_period_end: 'FALSE', past_due_since: 'NULL::timestamptz',
};
const OWNER = {
  ...STATE,
  plan: 'NULL::text', billing_interval: 'NULL::text', custom_monthly_cents: 'NULL::int',
  subscription_amount_cents: 'NULL::int', subscription_interval: 'NULL::text', subscription_discount_note: 'NULL::text',
};

const list = (columns, write) => ['s.origin', 's.trial_ends_at', ...Object.keys(columns).map(write)].join(', ');
const lists = (write) => Object.freeze({ state: list(STATE, write(STATE)), owner: list(OWNER, write(OWNER)) });

/** `state`: what billing/state.js reads. `owner`: that and what is shown of a plan. */
const WITH = lists(() => (name) => `s.${name}`);
const WITHOUT = lists((columns) => (name) => `${columns[name]} AS ${name}`);

let missing = false;
const columnsMissing = () => missing;

/**
 * @param {(columns: { state: string, owner: string }) => Promise<T>} query runs its SQL with one of the lists.
 *   Not inside a transaction: there, a failed statement is the end of it
 * @returns {Promise<T>}
 * @template T
 */
async function withBillingColumns(query) {
  if (missing) return query(WITHOUT);
  try {
    return await query(WITH);
  } catch (err) {
    if (err?.code !== UNDEFINED_COLUMN) throw err;
    const result = await query(WITHOUT); // fails too when something else is missing
    if (!missing) {
      missing = true;
      logger.error({ err }, 'billing_migration.sql has not been applied: billing is off until it is and the server restarts');
    }
    return result;
  }
}

/** Forget what was found (tests). */
const forgetMissing = () => { missing = false; };

module.exports = { WITH, WITHOUT, withBillingColumns, columnsMissing, forgetMissing };
