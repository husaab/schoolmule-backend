// services/billing/rules.js: the switches, the plans and their prices.
const rules = require('../../../../services/billing/rules');

const KEYS = ['BILLING', 'BILLING_TAX'];
const env = { ...process.env };
afterEach(() => KEYS.forEach((k) => { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }));

describe('billing rules', () => {
  it.each([[undefined, false], ['', false], ['true', false], ['ON', false], ['off', false], ['on', true]])('BILLING=%s is %s', (value, on) => {
    if (value === undefined) delete process.env.BILLING; else process.env.BILLING = value;
    expect(rules.billingOn()).toBe(on);
  });

  it('tax is off unless BILLING_TAX is exactly on', () => {
    delete process.env.BILLING_TAX;
    expect(rules.billingTax()).toBe(false);
    process.env.BILLING_TAX = 'on';
    expect(rules.billingTax()).toBe(true);
  });

  it("has the owner's prices, in whole cents, a year costing ten months", () => {
    expect(rules.PLANS.map((p) => [p.key, p.minStudents, p.maxStudents, p.monthlyCents, p.annualCents])).toEqual([
      ['small', 0, 49, 7900, 79000],
      ['medium', 50, 150, 17900, 179000],
      ['large', 151, 300, 27500, 275000],
      ['custom', 301, null, null, null],
    ]);
    for (const plan of rules.PLANS.filter((p) => p.monthlyCents !== null)) {
      expect(Number.isInteger(plan.monthlyCents)).toBe(true);
      expect(plan.annualCents).toBe(plan.monthlyCents * rules.ANNUAL_MONTHS);
    }
    expect([rules.CURRENCY, rules.GRACE_DAYS, rules.PAST_DUE_GRACE_DAYS, rules.BANNER_FROM_DAYS_LEFT, rules.ANNUAL_MONTHS]).toEqual(['cad', 7, 7, 7, 10]);
  });

  it.each([[0, 'small'], [49, 'small'], [50, 'medium'], [150, 'medium'], [151, 'large'], [300, 'large'], [301, 'custom'], [5000, 'custom']])(
    '%i students: the %s plan', (students, key) => expect(rules.planForStudents(students).key).toBe(key));

  it('every number of students is in one plan and no other', () => {
    for (let n = 0; n <= 400; n += 1) {
      const held = rules.PLANS.filter((p) => n >= p.minStudents && (p.maxStudents === null || n <= p.maxStudents));
      expect([n, held.map((p) => p.key)]).toEqual([n, [rules.planForStudents(n).key]]);
    }
  });

  it('is over a plan only past its last student, and never over a custom one', () => {
    expect([49, 50].map((n) => rules.isOverPlan('small', n))).toEqual([false, true]);
    expect([150, 151].map((n) => rules.isOverPlan('medium', n))).toEqual([false, true]);
    expect([300, 301].map((n) => rules.isOverPlan('large', n))).toEqual([false, true]);
    expect(rules.isOverPlan('custom', 10_000)).toBe(false);
    expect(rules.isOverPlan(null, 10_000)).toBe(false);
  });

  it("a price in cents: the plan's, or ten times the custom month for a year", () => {
    expect(rules.priceCents('medium', 'month')).toBe(17900);
    expect(rules.priceCents('medium', 'year')).toBe(179000);
    expect(rules.priceCents('custom', 'month', 45150)).toBe(45150);
    expect(rules.priceCents('custom', 'year', 45150)).toBe(451500);
    expect(rules.priceCents('custom', 'month', null)).toBeNull();
  });

  it("a year of the highest custom price, with tax, is a charge Stripe takes", () => {
    expect(rules.priceCents('custom', 'year', rules.CUSTOM_MAX_CENTS) * 1.15).toBeLessThanOrEqual(99_999_999);
  });

  it('names a price the way Stripe finds it, and reads the name back', () => {
    expect(rules.lookupKey('small', 'month')).toBe('schoolmule_small_month');
    expect(rules.readLookupKey('schoolmule_large_year')).toEqual({ plan: 'large', interval: 'year' });
    for (const other of [null, undefined, '', 'large_year', 'schoolmule_custom_month', 'schoolmule_huge_month', 'schoolmule_small_week', 'xschoolmule_small_month']) {
      expect(rules.readLookupKey(other)).toBeNull();
    }
    expect(rules.STANDARD_PRICES).toHaveLength(6);
    // One product a plan, or Stripe's portal couldn't offer moving from one to another.
    expect(new Set(rules.PLANS.map((p) => rules.productId(p.key))).size).toBe(4);
  });
});
