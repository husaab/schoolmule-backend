// services/billing/columns.js
//
// The billing columns of a schools row (alias `s`), for the queries every
// school goes through: its standing, the email gate, sign-in, Observe's list.
// Should a server run before billing_migration.sql is applied, those must go on
// as they did: the first "no such column" makes this process ask without them
// from then on, with billing off (rules.billingOn), and says so once.

const logger = require('../../logger');

// No such column, or no such table: either may be what a query meets first.
const NOT_THERE = new Set(['42703', '42P01']);

// What a founder school agreed to pay (agreed.js), read with its row.
const FIRST_MONTH = `(SELECT to_char(min(b.starts_on), 'YYYY-MM') FROM billing_price_schedule b WHERE b.school = s.school_code::text)`;
const TERMS = `(SELECT json_agg(json_build_object('from', to_char(b.starts_on, 'YYYY-MM'), 'monthlyCents', b.monthly_cents) ORDER BY b.starts_on)
    FROM billing_price_schedule b WHERE b.school = s.school_code::text)`;
const WORKED_OUT = { billing_first_month: FIRST_MONTH, billing_terms: TERMS };

// name -> what stands in for it before the migration
const STATE = {
  billing_exempt: 'FALSE', stripe_subscription_id: 'NULL::text', subscription_status: 'NULL::text', subscription_first_paid_at: 'NULL::timestamptz', subscription_ended_at: 'NULL::timestamptz',
  billing_first_paid_at: 'NULL::timestamptz', billing_paid_to: 'NULL::timestamptz',
  current_period_end: 'NULL::timestamptz', cancel_at_period_end: 'FALSE', past_due_since: 'NULL::timestamptz',
  billing_started_at: 'NULL::timestamptz', billing_enforced: 'FALSE', billing_enforced_at: 'NULL::timestamptz', billing_first_month: 'NULL::text',
};
const OWNER = {
  ...STATE,
  plan: 'NULL::text', billing_interval: 'NULL::text', custom_monthly_cents: 'NULL::int',
  subscription_amount_cents: 'NULL::int', subscription_interval: 'NULL::text', subscription_discount_note: 'NULL::text',
  billing_terms: 'NULL::json',
};

const list = (columns, write) => ['s.origin', 's.trial_ends_at', ...Object.keys(columns).map(write)].join(', ');
const lists = (write) => Object.freeze({ state: list(STATE, write(STATE)), owner: list(OWNER, write(OWNER)) });

/**
 * `state`: what billing/state.js reads. `owner`: that and what is shown of a plan.
 * `enforced`: a condition, a founder school that is held to paying.
 */
const WITH = Object.freeze({ ...lists(() => (name) => (WORKED_OUT[name] ? `${WORKED_OUT[name]} AS ${name}` : `s.${name}`)), enforced: 's.billing_enforced' });
const WITHOUT = Object.freeze({ ...lists((columns) => (name) => `${columns[name]} AS ${name}`), enforced: 'FALSE' });

let missing = false;
const columnsMissing = () => missing;

/**
 * @param {(columns: { state: string, owner: string, enforced: string }) => Promise<T>} query runs its SQL with one of the lists.
 *   Not inside a transaction: there, a failed statement is the end of it
 * @returns {Promise<T>}
 * @template T
 */
async function withBillingColumns(query) {
  if (missing) return query(WITHOUT);
  try {
    return await query(WITH);
  } catch (err) {
    if (!NOT_THERE.has(err?.code)) throw err;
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
