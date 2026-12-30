// scripts/billing/syncStripePrices.js
//
// Makes SchoolMule's product and its six prices in Stripe (three plans, monthly
// and yearly) when they are missing. Safe to run again: it changes nothing that
// is there. Run by a person, once for a test key and once for the live one:
//
//   BILLING_STRIPE_SECRET_KEY=... node scripts/billing/syncStripePrices.js --dry-run
//   BILLING_STRIPE_SECRET_KEY=... node scripts/billing/syncStripePrices.js
//
// The prices come from services/billing/rules.js and are found by their lookup
// keys (schoolmule_small_month, ...). Stripe can't change a price's amount: when
// one in rules.js changes, make the new price in Stripe's dashboard, move the
// lookup key to it, and give it the metadata `plan`. Schools already on the old
// price stay on it.

const { STANDARD_PRICES, CURRENCY } = require('../../services/billing/rules');
const { clientFromEnv, StripeError } = require('../../services/billing/stripe');

const PRODUCT = { id: 'schoolmule_plan', name: 'SchoolMule' };
const dollars = (cents) => `$${(cents / 100).toLocaleString('en-CA', { minimumFractionDigits: 2 })}`;

async function findProduct(stripe) {
  try {
    return await stripe.retrieveProduct(PRODUCT.id);
  } catch (err) {
    if (err instanceof StripeError && err.code === 'resource_missing') return null;
    throw err;
  }
}

/** @returns {Promise<boolean>} whether Stripe now has (or on a dry run, would have) every price as rules.js says */
async function sync({ stripe, dryRun = false, log = console.log }) {
  if (await findProduct(stripe)) log(`The product ${PRODUCT.id} is there already.`);
  else if (dryRun) log(`Would make the product ${PRODUCT.id}.`);
  else {
    await stripe.createProduct(PRODUCT, `billing-product-${PRODUCT.id}`);
    log(`Made the product ${PRODUCT.id}.`);
  }

  let right = true;
  for (const { lookupKey, plan, interval, cents } of STANDARD_PRICES) {
    const what = `${lookupKey}: ${dollars(cents)} a ${interval}`;
    const price = await stripe.findPrice(lookupKey);
    if (price) {
      const same = price.unit_amount === cents && price.currency === CURRENCY && price.recurring?.interval === interval && price.recurring?.interval_count === 1;
      if (same) log(`${what} is there already.`);
      else {
        right = false;
        log(`NOT RIGHT: ${lookupKey} is ${dollars(price.unit_amount)} ${price.currency} a ${price.recurring?.interval} in Stripe, and should be ${dollars(cents)} ${CURRENCY} a ${interval}. Left as it is; schools can't choose it until it is put right.`);
      }
    } else if (dryRun) log(`Would make ${what}.`);
    else {
      await stripe.createPrice({
        product: PRODUCT.id, currency: CURRENCY, unit_amount: cents, recurring: { interval }, lookup_key: lookupKey, tax_behavior: 'exclusive', metadata: { plan, interval },
      }, `billing-price-${lookupKey}-${cents}`);
      log(`Made ${what}.`);
    }
  }
  return right;
}

async function main() {
  const stripe = clientFromEnv();
  if (!stripe) {
    console.error('Set BILLING_STRIPE_SECRET_KEY to the Stripe key to use (sk_test_... or sk_live_...). Nothing was done.');
    return 1;
  }
  const dryRun = process.argv.includes('--dry-run');
  console.log(`${stripe.livemode ? 'LIVE' : 'Test'} mode${dryRun ? ', dry run' : ''}.`);
  return (await sync({ stripe, dryRun })) ? 0 : 1;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => { console.error(err.message); process.exitCode = 1; });
}

module.exports = { sync, PRODUCT };
