// School Shop slice 8, the pure rules: staff prices, the sibling percent,
// a code on the reduced lines (a percent, an amount spread to the cent), the
// labels and the totals' "Discounts", and a code's state and summary words.
// Every sum is written out.
const discounts = require('../../../services/shop/discounts');
const codes = require('../../../services/shop/discountCodes');

const line = (over = {}) => ({
  listCents: 2800, quantity: 1, staffUnitCents: null, studentId: null, discountable: true, productId: 'p-polo', ...over,
});

describe('a staff price', () => {
  it('is the combination\'s own, else the product\'s, and only when lower than the ordinary price', () => {
    const row = (over) => ({
      price_cents: null, product_price_cents: 2800, staff_price_cents: null, product_staff_price_cents: null, ...over,
    });
    expect(discounts.staffUnit(row({ product_staff_price_cents: 2000 }))).toBe(2000);
    expect(discounts.staffUnit(row({ product_staff_price_cents: 2000, staff_price_cents: 2200 }))).toBe(2200);
    // A combination's own lower price (1800) is below the product's staff price (2000): no staff price.
    expect(discounts.staffUnit(row({ price_cents: 1800, product_staff_price_cents: 2000 }))).toBeNull();
    expect(discounts.staffUnit(row({ product_staff_price_cents: 2800 }))).toBeNull();
    expect(discounts.staffUnit(row({}))).toBeNull();
    expect(discounts.staffUnit(null)).toBeNull();
  });
});

describe('the reductions before a code', () => {
  it('a staff price: 2 polos at 2800 with a 2000 staff price: 5600 − 1600 = 4000', () => {
    expect(discounts.reduce([line({ listCents: 5600, quantity: 2, staffUnitCents: 2000 })])).toEqual([
      {
        listCents: 5600, baseCents: 4000, staffCents: 1600, siblingCents: 0,
      },
    ]);
  });

  it('the sibling percent: the child whose items come to the most pays full; the others\' lines that can be discounted get 10% off', () => {
    // Aisha: 2 polos, 5600. Bilal: a hoodie with no discounts (4500) and a polo (2800), 7300: Bilal pays full.
    const lines = [
      line({ listCents: 5600, quantity: 2, studentId: 'aisha' }),
      line({ listCents: 4500, studentId: 'bilal', discountable: false }),
      line({ listCents: 2800, studentId: 'bilal' }),
    ];
    expect(discounts.reduce(lines, { siblingPercent: 10, siblings: ['aisha', 'bilal'] }).map((r) => [r.baseCents, r.siblingCents])).toEqual([
      [5600 - 560, 560], [4500, 0], [2800, 0],
    ]);
  });

  it('a tie goes to the child listed first in the family; one child, or none named, gets nothing', () => {
    const tie = [line({ studentId: 'bilal' }), line({ studentId: 'aisha' })];
    // 2800 each: Aisha is first in the family, so Bilal's 2800 − 280 = 2520.
    expect(discounts.reduce(tie, { siblingPercent: 10, siblings: ['aisha', 'bilal'] }).map((r) => r.baseCents)).toEqual([2520, 2800]);
    expect(discounts.reduce([line({ studentId: 'aisha' }), line({ studentId: 'aisha' })], { siblingPercent: 10, siblings: ['aisha', 'bilal'] })
      .map((r) => r.baseCents)).toEqual([2800, 2800]);
    expect(discounts.reduce([line({ studentId: 'aisha' }), line({ studentId: null })], { siblingPercent: 10, siblings: ['aisha', 'bilal'] })
      .map((r) => r.baseCents)).toEqual([2800, 2800]);
    // A child of another family (not in `siblings`) is nobody's sibling.
    expect(discounts.reduce([line({ studentId: 'aisha' }), line({ studentId: 'omar' })], { siblingPercent: 10, siblings: ['aisha', 'bilal'] })
      .map((r) => r.baseCents)).toEqual([2800, 2800]);
    // The sibling percent off: no family, nothing.
    expect(discounts.reduce(tie, { siblingPercent: null, siblings: ['aisha', 'bilal'] }).map((r) => r.baseCents)).toEqual([2800, 2800]);
  });

  it('one reduction per line: with both a staff price and the sibling percent, the lower price wins (the staff price on a tie)', () => {
    // Bilal: a polo at the staff price 2000. Aisha: a cap at 1000, staff 950, sibling 10% 900: the sibling price wins.
    // Who pays full is worked out after staff prices: Bilal 2000, Aisha 950.
    const lines = [
      line({ listCents: 1000, staffUnitCents: 950, studentId: 'aisha', productId: 'p-cap' }),
      line({ listCents: 2800, staffUnitCents: 2000, studentId: 'bilal' }),
    ];
    expect(discounts.reduce(lines, { siblingPercent: 10, siblings: ['aisha', 'bilal'] })).toEqual([
      {
        listCents: 1000, baseCents: 900, staffCents: 0, siblingCents: 100,
      },
      {
        listCents: 2800, baseCents: 2000, staffCents: 800, siblingCents: 0,
      },
    ]);
    // A polo for Aisha instead: staff 2000 beats sibling 2520.
    const polo = [line({ staffUnitCents: 2000, studentId: 'aisha' }), line({ listCents: 5600, quantity: 2, staffUnitCents: 2000, studentId: 'bilal' })];
    expect(discounts.reduce(polo, { siblingPercent: 10, siblings: ['aisha', 'bilal'] }).map((r) => [r.baseCents, r.staffCents, r.siblingCents]))
      .toEqual([[2000, 800, 0], [4000, 1600, 0]]);
    // Equal (a 2520 staff price and 10% off 2800): the staff price.
    expect(discounts.reduce([line({ staffUnitCents: 2520, studentId: 'aisha' }), line({ listCents: 9000, studentId: 'bilal' })], { siblingPercent: 10, siblings: ['aisha', 'bilal'] })[0])
      .toEqual({
        listCents: 2800, baseCents: 2520, staffCents: 280, siblingCents: 0,
      });
  });

  it('rounds a percent to the cent, half up, line by line', () => {
    // 15% of 1999 is 299.85: 300. 10% of 2805 is 280.5: 281.
    expect(discounts.percentOf(1999, 15)).toBe(300);
    expect(discounts.percentOf(2805, 10)).toBe(281);
    expect(discounts.percentOf(50, 100)).toBe(50);
  });
});

describe('spreading an amount off', () => {
  it('in proportion, rounded down, the cents left over on the largest line', () => {
    // $5.00 over 2800 and 1500 (4300): 325.58 → 325 and 174.41 → 174, 499; the 1 left goes on the polo: 326 + 174 = 500.
    expect(discounts.spread(500, [2800, 1500])).toEqual([326, 174]);
    // Three equal lines: 333 each, the 1 left on the first of the largest.
    expect(discounts.spread(1000, [700, 700, 700])).toEqual([334, 333, 333]);
  });

  it('never more than a line holds: the cents left spill to the next largest line', () => {
    // 1999 over 1000, 600, 400 (2000): 999, 599, 399 (1997); 2 left: the 1000 line takes 1 (to 1000), then the 600 line 1.
    expect(discounts.spread(1999, [1000, 600, 400])).toEqual([1000, 600, 399]);
  });

  it('an amount above the lines takes them all to zero, and no more', () => {
    expect(discounts.spread(10000, [2800, 1500])).toEqual([2800, 1500]);
    expect(discounts.spread(0, [2800])).toEqual([0]);
  });
});

describe('a code on the reduced lines', () => {
  const code = (over) => ({
    code: 'WELCOME10', kind: 'percent', percent: 10, amount_cents: null, product_ids: [], min_subtotal_cents: null, ...over,
  });
  const reduced = [
    { baseCents: 5600, discountable: true, productId: 'p-polo' },
    { baseCents: 4500, discountable: false, productId: 'p-hoodie' },
    { baseCents: 1500, discountable: true, productId: 'p-scarf' },
  ];

  it('a percent off each line it applies to (not the one with no discounts)', () => {
    expect(discounts.applyCode(reduced, code())).toEqual({ cents: [560, 0, 150], message: null });
  });

  it('only the chosen products', () => {
    expect(discounts.applyCode(reduced, code({ percent: 15, product_ids: ['P-SCARF'] }))).toEqual({ cents: [0, 0, 225], message: null });
    expect(discounts.applyCode(reduced, code({ product_ids: ['p-hoodie'] }))).toEqual({ cents: [0, 0, 0], message: "That code doesn't apply to anything in your cart." });
  });

  it('an amount spread across the lines it applies to', () => {
    // $5.00 over 5600 and 1500 (7100): 394.36 → 394 and 105.63 → 105, 499; the 1 left on the polo: 395 + 105.
    expect(discounts.applyCode(reduced, code({ kind: 'amount', percent: null, amount_cents: 500 }))).toEqual({ cents: [395, 0, 105], message: null });
  });

  it('the smallest order counts the lines that can be discounted, after the reductions', () => {
    // 5600 + 1500 = 7100 (the hoodie with no discounts doesn't count): $75.00 is too much, $71.00 is fine.
    expect(discounts.applyCode(reduced, code({ min_subtotal_cents: 7500 }))).toEqual({ cents: [0, 0, 0], message: 'That code needs an order of $75.00 or more.' });
    expect(discounts.applyCode(reduced, code({ min_subtotal_cents: 7100 })).message).toBeNull();
  });
});

describe('the words', () => {
  it('a line\'s reason, and the totals\' Discounts per reason, largest first', () => {
    expect(discounts.labelOf({ staffCents: 1600, codeCents: 400 }, { code: 'WELCOME10' })).toBe('Staff price + WELCOME10');
    expect(discounts.labelOf({ siblingCents: 560 }, { siblingPercent: 10 })).toBe('Sibling 10%');
    expect(discounts.labelOf({ codeCents: 0 }, { code: 'WELCOME10' })).toBeNull();
    expect(discounts.summarize([
      { staffCents: 1600, siblingCents: 0, codeCents: 400 },
      { staffCents: 0, siblingCents: 560, codeCents: 504 },
    ], { siblingPercent: 10, code: 'WELCOME10' })).toEqual([
      { label: 'Staff price', cents: 1600 }, { label: 'WELCOME10', cents: 904 }, { label: 'Sibling 10%', cents: 560 },
    ]);
    expect(discounts.summarize([{ staffCents: 0, siblingCents: 0, codeCents: 0 }], {})).toEqual([]);
  });

  it('the code messages, exactly', () => {
    const m = discounts.CODE_MESSAGES;
    expect([
      m.notFound, m.off, m.notStarted('2026-12-15'), m.ended('2026-12-15'), m.usedUp, m.familyUsed, m.signIn, m.minimum(5000), m.nothing, m.free,
    ]).toEqual([
      "We couldn't find that code.", 'That code is no longer in use.', 'That code starts on December 15.', 'That code ended on December 15.',
      'That code has been used up.', 'Your family has already used that code.', 'Sign in to use that code.', 'That code needs an order of $50.00 or more.',
      "That code doesn't apply to anything in your cart.", 'This code would make the order free. Ask the office.',
    ]);
    expect(discounts.cleanCode('  welcome10 ')).toBe('WELCOME10');
    expect([discounts.isCodeShape('WELCOME10'), discounts.isCodeShape('AB'), discounts.isCodeShape('BACK-TO-SCHOOL'), discounts.isCodeShape('NO SPACES')])
      .toEqual([true, false, true, false]);
  });

  it('a code\'s state and summary', () => {
    const row = (over) => ({
      active: true, starts_on: null, ends_on: null, max_uses: null, kind: 'percent', percent: 10, amount_cents: null, product_ids: [], min_subtotal_cents: null, ...over,
    });
    const today = '2026-12-09';
    expect([
      codes.stateOf(row({}), 0, today), codes.stateOf(row({ active: false }), 0, today), codes.stateOf(row({ starts_on: '2026-12-10' }), 0, today),
      codes.stateOf(row({ ends_on: '2026-12-08' }), 0, today), codes.stateOf(row({ max_uses: 2 }), 2, today), codes.stateOf(row({ ends_on: today, starts_on: today }), 0, today),
    ]).toEqual(['on', 'off', 'not_started', 'ended', 'used_up', 'on']);
    expect(codes.summaryOf(row({}), [])).toBe('10% off everything');
    expect(codes.summaryOf(row({
      kind: 'amount', percent: null, amount_cents: 500, product_ids: ['a', 'b'], min_subtotal_cents: 5000,
    }), [{ name: 'Polo' }, { name: 'Kilt' }])).toBe('$5.00 off 2 products, on orders of $50.00 or more');
    expect(codes.summaryOf(row({ percent: 15, product_ids: ['a'] }), [{ name: 'Polo shirt' }])).toBe('15% off Polo shirt');
  });

  it('the office\'s mistakes, in its own words', () => {
    const say = (fn) => {
      try {
        fn();
        return null;
      } catch (error) {
        return [error.status, error.message];
      }
    };
    expect(say(() => codes.normalize({ code: 'ab' }))).toEqual([400, 'Make the code 3 to 20 letters, numbers or hyphens.']);
    expect(say(() => codes.normalize({ code: 'TWENTY-ONE-CHARACTERS' }))).toEqual([400, 'Make the code 3 to 20 letters, numbers or hyphens.']);
    expect(say(() => codes.normalize({ kind: 'free' }))).toEqual([400, 'Choose a percent off or an amount off.']);
    expect(say(() => codes.normalize({ percent: 101 }))).toEqual([400, 'Choose a percent from 1 to 100.']);
    expect(say(() => codes.normalize({ amountCents: 49 }))).toEqual([400, 'Enter an amount from $0.50 to $10,000.00.']);
    expect(say(() => codes.normalize({ startsOn: '2026-02-30' }))).toEqual([400, 'Enter the first day as a date.']);
    expect(say(() => codes.normalize({ endsOn: 'soon' }))).toEqual([400, 'Enter the last day as a date.']);
    expect(say(() => codes.normalize({ minSubtotalCents: 0 }))).toEqual([400, 'Enter a smallest order from $0.01 to $10,000.00.']);
    expect(say(() => codes.normalize({ maxUses: 0 }))).toEqual([400, 'Choose how many times it can be used, from 1 to 100,000.']);
    expect(say(() => codes.normalize({ oncePerFamily: 'yes' }))).toEqual([400, 'Say whether each family can use it once.']);
    expect(say(() => codes.normalize({ active: 1 }))).toEqual([400, 'Say whether the code is on.']);
    expect(say(() => codes.normalize({ productIds: 'polo' }))).toEqual([400, 'Send the products as a list.']);
    expect(say(() => codes.normalize({ productIds: ['polo'] }))).toEqual([400, "One of those products isn't in your shop. Reload the page and try again."]);
    expect(say(() => codes.normalize({ note: 'x'.repeat(501) }))).toEqual([400, 'Keep the note to 500 characters.']);
    expect(say(() => codes.complete({ code: 'ABC', kind: 'percent', percent: null }))).toEqual([400, 'Choose a percent from 1 to 100.']);
    expect(say(() => codes.complete({ code: 'ABC', kind: 'amount', amount_cents: null }))).toEqual([400, 'Enter an amount from $0.50 to $10,000.00.']);
    expect(say(() => codes.complete({
      code: 'ABC', kind: 'percent', percent: 5, starts_on: '2026-12-10', ends_on: '2026-12-09',
    }))).toEqual([400, 'The last day is before the first day.']);
    // The other kind's value is cleared.
    expect(codes.complete({
      code: 'ABC', kind: 'amount', percent: 10, amount_cents: 500,
    })).toMatchObject({ percent: null, amount_cents: 500 });
  });
});
