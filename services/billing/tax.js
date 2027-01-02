// services/billing/tax.js
//
// What an amount comes to with the tax, for a school: always Stripe's own
// figures, from the invoice it would make for that amount today at the school's
// address. Nothing is worked out here. Null until Stripe can say (tax is off, the
// school has given no address yet, or nobody answers), and never an error: the
// page then says "plus applicable taxes".

const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const { billingTax, productId, CURRENCY } = require('./rules');
const shown = require('./shown');

const UNKNOWN = Object.freeze({ totalCents: null, taxCents: null, taxLabel: null });

/**
 * @param {object|null} stripe services/billing/stripe.js
 * @param {string|null} customer
 * @param {number|null} cents a month's price before tax
 * @returns {Promise<{ totalCents: number|null, taxCents: number|null, taxLabel: string|null }>} `taxLabel`: "HST",
 *   "GST and QST"; null also where nothing is added
 */
async function withTax(stripe, customer, cents) {
  if (!billingTax() || !stripe || !customer || !cents) return UNKNOWN;
  try {
    const invoice = await stripe.previewInvoice({
      customer,
      currency: CURRENCY,
      automatic_tax: { enabled: true },
      subscription_details: { items: [{ quantity: 1, price_data: { currency: CURRENCY, unit_amount: cents, recurring: { interval: 'month' }, product: productId('custom'), tax_behavior: 'exclusive' } }] },
      expand: ['total_taxes.tax_rate_details.tax_rate'],
    });
    if (invoice.automatic_tax?.status !== 'complete') return UNKNOWN;
    // One that isn't collected there is in the list too, at $0.
    const taxes = (invoice.total_taxes ?? []).filter((tax) => tax.amount !== 0);
    const names = [...new Set(taxes.map((tax) => tax.tax_rate_details?.tax_rate?.display_name).filter(Boolean))];
    return { totalCents: invoice.total, taxCents: taxes.reduce((sum, tax) => sum + tax.amount, 0), taxLabel: names.join(' and ') || null };
  } catch (err) {
    logger.warn({ err: bareError(err) }, "Billing: Stripe couldn't be asked what an amount comes to with tax");
    return UNKNOWN;
  }
}

const selectCustomers = 'SELECT school_code::text AS code, stripe_customer_id AS customer FROM schools WHERE school_code::text = ANY($1::text[]) AND stripe_customer_id IS NOT NULL';

/**
 * The same for the schools Observe shows, whose price was agreed with the owner.
 * Changes and returns them.
 * @param {{ code: string, billing: object|null }[]} schools
 */
async function addTax(schools, stripe) {
  const agreed = schools.filter((s) => s.billing?.ownerSet && s.billing.nextCharge);
  if (!agreed.length || !stripe || !billingTax()) return schools;
  try {
    const { rows } = await db.query(selectCustomers, [agreed.map((s) => s.code)]);
    await Promise.all(rows.map(async ({ code, customer }) => {
      const { billing } = agreed.find((s) => s.code === code);
      const cents = billing.nextCharge.monthlyCents;
      const [key, of] = [`${code}/tax`, `${customer}:${cents}`];
      const tax = shown.recall(key, of) ?? shown.keep(key, of, await withTax(stripe, customer, cents));
      Object.assign(billing, { nextCharge: { ...billing.nextCharge, ...tax }, taxLabel: tax.taxLabel });
    }));
  } catch (err) {
    logger.warn({ err: bareError(err) }, "Billing: the schools' taxes could not be read");
  }
  return schools;
}

module.exports = { withTax, addTax, UNKNOWN };
