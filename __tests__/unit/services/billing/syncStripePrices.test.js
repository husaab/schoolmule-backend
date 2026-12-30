// scripts/billing/syncStripePrices.js against a stand-in for Stripe: it makes
// what is missing, never touches a price that is there, and does nothing at all
// without a key or on a dry run.
const { execFileSync } = require('child_process');
const path = require('path');
const { sync } = require('../../../../scripts/billing/syncStripePrices');
const { createClient } = require('../../../../services/billing/stripe');
const { STANDARD_PRICES } = require('../../../../services/billing/rules');
const { fakeBillingStripe } = require('../../../helpers/fakeBillingStripe');

describe('syncing the prices to Stripe', () => {
  let stripe, client, lines;
  beforeEach(() => {
    stripe = fakeBillingStripe();
    client = createClient({ secretKey: 'sk_test_script', fetchImpl: stripe.fetch });
    lines = [];
  });
  const run = (options = {}) => sync({ stripe: client, log: (line) => lines.push(line), ...options });
  const posts = () => stripe.calls.filter((c) => c.method === 'POST');
  const priceOf = (key) => [...stripe.prices.values()].find((p) => p.lookup_key === key);

  it('makes a product for each plan and the six prices, and nothing the second time', async () => {
    expect(await run()).toBe(true);
    expect([...stripe.products.values()].map((p) => [p.id, p.name])).toEqual([
      ['schoolmule_small', 'SchoolMule Small plan'], ['schoolmule_medium', 'SchoolMule Medium plan'],
      ['schoolmule_large', 'SchoolMule Large plan'], ['schoolmule_custom', 'SchoolMule Custom plan'],
    ]);
    expect([...stripe.prices.values()].map((p) => [p.lookup_key, p.unit_amount, p.currency, p.recurring.interval, p.metadata.plan, p.tax_behavior, p.product]).sort()).toEqual(
      STANDARD_PRICES.map((p) => [p.lookupKey, p.cents, 'cad', p.interval, p.plan, 'exclusive', `schoolmule_${p.plan}`]).sort());
    expect(posts()).toHaveLength(10);
    expect(posts().every((c) => c.key)).toBe(true);
    expect(await run()).toBe(true);
    expect(posts()).toHaveLength(10);
    expect(lines.slice(-6).every((l) => /already/.test(l))).toBe(true);
  });

  it('fills in only what is missing', async () => {
    await run();
    priceOf('schoolmule_large_year').active = false;
    stripe.idempotent.clear(); // a day later
    expect(await run()).toBe(true);
    expect(posts()).toHaveLength(11);
  });

  it('a dry run says what it would do and does none of it', async () => {
    expect(await run({ dryRun: true })).toBe(true);
    expect(posts()).toEqual([]);
    expect(lines.filter((l) => /^Would make/.test(l))).toHaveLength(10);
    expect(lines.join('\n')).toContain('$1,790.00');
  });

  it("leaves a price that differs alone, and says it isn't right", async () => {
    await run();
    const price = priceOf('schoolmule_small_month');
    price.unit_amount = 9900;
    expect(await run()).toBe(false);
    expect(price.unit_amount).toBe(9900);
    expect(posts()).toHaveLength(10);
    expect(lines.join('\n')).toMatch(/schoolmule_small_month.*\$99\.00.*\$79\.00/);
  });

  it('refuses to run without BILLING_STRIPE_SECRET_KEY, before anything else', () => {
    const { BILLING_STRIPE_SECRET_KEY: _key, ...env } = process.env;
    const script = path.resolve(__dirname, '../../../../scripts/billing/syncStripePrices.js');
    for (const args of [[], ['--dry-run']]) {
      let failure;
      try {
        execFileSync(process.execPath, [script, ...args], { env: { ...env, STRIPE_SECRET_KEY: 'sk_test_connect' }, stdio: 'pipe' });
      } catch (err) { failure = err; }
      expect(failure.status).toBe(1);
      expect(failure.stderr.toString()).toContain('BILLING_STRIPE_SECRET_KEY');
    }
  });
});
