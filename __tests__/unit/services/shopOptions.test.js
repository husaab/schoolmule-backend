// School Shop slice 6, the pure parts: options and their combinations
// (services/shop/options.js), the words for who can buy it, a photo kept on
// its choice, one cart line per size and child (services/shop/pricing.js)
// and the limit's sentences (services/shop/limits.js).
const crypto = require('crypto');
const opts = require('../../../services/shop/options');
const pricing = require('../../../services/shop/pricing');
const { reached } = require('../../../services/shop/limits');

const refused = (fn) => {
  try {
    fn();
  } catch (error) {
    return [error.status, error.message];
  }
  throw new Error('it was not refused');
};

describe('options', () => {
  it('cleans what the office typed: trimmed, without HTML, in its order', () => {
    expect(opts.cleanOptions([{ name: ' <b>Size</b> ', values: [' Youth S', 'Youth M '] }, { name: 'Colour', values: ['Navy', 2] }])).toEqual([
      { name: 'Size', values: ['Youth S', 'Youth M'] }, { name: 'Colour', values: ['Navy', '2'] },
    ]);
    expect(opts.cleanOptions([])).toEqual([]);
  });

  it('refuses in the product’s voice', () => {
    const twenty = Array.from({ length: 20 }, (_, i) => `C${i}`);
    const cases = [
      ['nope', 'Send the options as a list.'],
      [[{ name: 'A', values: ['1'] }, { name: 'B', values: ['1'] }, { name: 'C', values: ['1'] }, { name: 'D', values: ['1'] }], 'A product can have up to 3 options.'],
      [[{ name: 'Colour', values: ['Navy'] }, { name: ' colour ', values: ['Red'] }], 'You have two options called Colour.'],
      [[{ name: 'Colour', values: ['Navy', 'navy '] }], 'Colour has Navy twice.'],
      [[{ name: '', values: ['A'] }], 'Every option needs a name.'],
      [[{ name: 'x'.repeat(21), values: ['A'] }], "Keep each option's name to 20 characters."],
      [[{ name: 'Colour', values: [] }], 'Give Colour at least one choice.'],
      [[{ name: 'Colour', values: [''] }], 'Every choice of Colour needs a name.'],
      [[{ name: 'Colour', values: ['x'.repeat(41)] }], 'Keep each choice to 40 characters.'],
      [[{ name: 'Colour', values: [{}] }], 'Send each option with its name and its choices.'],
      [['Colour'], 'Send each option with its name and its choices.'],
      [[{ name: 'Size', values: ['S'] }, { name: 'Colour', values: [...twenty, 'C20'] }], 'Colour can have up to 20 choices.'],
      [[{ name: 'Size', values: Array.from({ length: 41 }, (_, i) => `S${i}`) }], 'Size can have up to 40 choices.'],
      [[{ name: 'Size', values: twenty.slice(0, 12) }, { name: 'Colour', values: twenty }], 'A product can have up to 200 combinations. This would make 240.'],
    ];
    for (const [raw, message] of cases) expect(refused(() => opts.cleanOptions(raw))).toEqual([400, message]);
    // One option keeps the 40 sizes a product could always have; 10 × 20 is 200 exactly.
    expect(opts.cleanOptions([{ name: 'Size', values: Array.from({ length: 40 }, (_, i) => `S${i}`) }])[0].values).toHaveLength(40);
    expect(opts.combinationCount(opts.cleanOptions([{ name: 'Size', values: twenty.slice(0, 10) }, { name: 'Colour', values: twenty }]))).toBe(200);
  });

  it('a combination names one value of each option, as the option spells it', () => {
    const options = [{ name: 'Size', values: ['Youth S', 'Youth M'] }, { name: 'Colour', values: ['Navy', 'White'] }];
    expect(opts.cleanCombination([' youth m', 'NAVY'], options)).toEqual({ values: ['Youth M', 'Navy'], index: [1, 0] });
    expect(opts.labelOf(['Youth M', 'Navy'])).toBe('Youth M / Navy');
    expect(opts.labelOf(['Youth M'])).toBe('Youth M');
    for (const bad of [['Youth M'], ['Youth M', 'Red'], 'Youth M / Navy', ['Youth M', 'Navy', 'Extra'], [null, 'Navy']]) {
      expect(refused(() => opts.cleanCombination(bad, options))).toEqual([400, 'Choose one of each option for every combination.']);
    }
    expect(opts.isCombination(['Youth M', 'Navy'], options)).toBe(true);
    expect(opts.isCombination(['Youth M', 'Red'], options)).toBe(false);
    expect(opts.isCombination([], [])).toBe(false);
    const sorted = [{ index: [1, 0] }, { index: [0, 1] }, { index: [0, 0] }].sort(opts.byGrid);
    expect(sorted.map((s) => s.index)).toEqual([[0, 0], [0, 1], [1, 0]]);
  });

  it('reads stored options safely', () => {
    expect(opts.optionsOf({ options: [{ name: 'Size', values: ['S'] }, { nope: true }] })).toEqual([{ name: 'Size', values: ['S'] }]);
    expect(opts.optionsOf({ options: null })).toEqual([]);
    expect(opts.optionsOf({})).toEqual([]);
  });

  it('keeps a photo on its choice: renamed, moved, or untied when it is gone', () => {
    const before = [{ name: 'Size', values: ['S', 'M'] }, { name: 'Colour', values: ['Navy', 'White'] }];
    const navy = { optionIndex: 1, optionValue: 'Navy' };
    const kept = (from, to) => [{ before: ['S', from], after: ['S', to] }, { before: ['M', from], after: ['M', to] }];
    // The value is still there (in another case too).
    expect(opts.retie(navy, { before, after: before, kept: [] })).toEqual(navy);
    expect(opts.retie({ optionIndex: 1, optionValue: 'navy' }, { before, after: before, kept: [] })).toEqual(navy);
    // Renamed: every kept combination with Navy now says Dark navy.
    const renamed = [before[0], { name: 'Colour', values: ['Dark navy', 'White'] }];
    expect(opts.retie(navy, { before, after: renamed, kept: kept('Navy', 'Dark navy') })).toEqual({ optionIndex: 1, optionValue: 'Dark navy' });
    // The options swapped places: found by name.
    const swapped = [before[1], before[0]];
    expect(opts.retie(navy, { before, after: swapped, kept: [] })).toEqual({ optionIndex: 0, optionValue: 'Navy' });
    expect(opts.retie({ optionIndex: 0, optionValue: 'M' }, { before, after: swapped, kept: [] })).toEqual({ optionIndex: 1, optionValue: 'M' });
    // The option renamed in place (same number of options).
    expect(opts.retie(navy, { before, after: [before[0], { name: 'Color', values: ['Navy', 'White'] }], kept: [] })).toEqual(navy);
    // The value removed, the option removed, no options left.
    expect(opts.retie(navy, { before, after: [before[0], { name: 'Colour', values: ['White'] }], kept: [] })).toBeNull();
    expect(opts.retie(navy, { before, after: [before[0]], kept: [] })).toBeNull();
    expect(opts.retie(navy, { before, after: [], kept: [] })).toBeNull();
    // Two different new names for Navy: no single rename, untied.
    expect(opts.retie(navy, {
      before, after: [before[0], { name: 'Colour', values: ['Ink', 'Sky'] }], kept: [{ before: ['S', 'Navy'], after: ['S', 'Ink'] }, { before: ['M', 'Navy'], after: ['M', 'Sky'] }],
    })).toBeNull();
  });
});

describe('who can buy it', () => {
  it('says the grades in words', () => {
    const cases = [
      [['1', '2', '3'], 'Grades 1 to 3'],
      [['5'], 'Grade 5'],
      [['JK', 'SK'], 'JK and SK'],
      [['SK'], 'SK'],
      [['1', '3', '5'], 'Grades 1, 3 and 5'],
      [['5', '6'], 'Grades 5 and 6'],
      [['3', '1', '2', '5'], 'Grades 1 to 3 and 5'],
      [['JK', 'SK', '1', '2'], 'JK to Grade 2'],
      [['JK', '4', '5', '6'], 'JK and Grades 4 to 6'],
      [['JK', 'SK', '1', '2', '3', '4', '5', '6', '7', '8'], 'JK to Grade 8'],
      [[], ''],
    ];
    for (const [grades, words] of cases) expect([grades, opts.gradePhrase(grades)]).toEqual([grades, words]);
    expect([opts.gradeWords('5'), opts.gradeWords('JK'), opts.gradeWords(null), opts.gradeWords(' ')]).toEqual(['Grade 5', 'JK', null, null]);
  });

  it('the line families and the office see', () => {
    expect(opts.limitLine({ grades: ['1', '2', '3'], limitQty: 1, limitPer: 'student' })).toBe('For Grades 1 to 3 · 1 per student');
    expect(opts.limitLine({ grades: ['5'] })).toBe('For Grade 5');
    expect(opts.limitLine({ grades: [], limitQty: 2, limitPer: 'family' })).toBe('2 per family');
    expect(opts.limitLine({ grades: [], limitQty: null, limitPer: null })).toBeNull();
    expect([opts.isLimited({ grades: [], limitQty: null }), opts.isLimited({ grades: ['1'], limitQty: null }), opts.isLimited({ grades: [], limitQty: 1 })])
      .toEqual([false, true, true]);
  });

  it('takes the school’s grades only, once each, in order; a limit both or neither', () => {
    expect(opts.cleanGrades(['3', 'jk', '1', '3', 2])).toEqual(['JK', '1', '2', '3']);
    expect(opts.cleanGrades(null)).toEqual([]);
    for (const bad of [['13'], ['Grade 1'], 'JK']) expect(refused(() => opts.cleanGrades(bad))).toEqual([400, "Choose from your school's grades."]);
    expect(opts.cleanLimit(2, 'family')).toEqual({ limitQty: 2, limitPer: 'family' });
    expect(opts.cleanLimit(null, null)).toEqual({ limitQty: null, limitPer: null });
    expect(refused(() => opts.cleanLimit(1, null))).toEqual([400, 'Choose how many, and whether it is per student or per family.']);
    expect(refused(() => opts.cleanLimit(null, 'student'))).toEqual([400, 'Choose how many, and whether it is per student or per family.']);
    for (const n of [0, 100, 1.5, '2']) expect(refused(() => opts.cleanLimit(n, 'student'))).toEqual([400, 'Choose a limit from 1 to 99.']);
    expect(refused(() => opts.cleanLimit(1, 'class'))).toEqual([400, 'Choose per student or per family.']);
  });

  it('the limit’s sentences', () => {
    const noor = { per: 'student', limitQty: 1, firstName: 'Noor' };
    expect(reached({ ...noor, had: 1, room: 0 })).toEqual({ code: 'LIMIT_REACHED', message: 'You can order 1 per student. Noor already has one.' });
    expect(reached({ ...noor, limitQty: 2, had: 2, room: 0 })).toEqual({ code: 'LIMIT_REACHED', message: 'You can order 2 per student. Noor already has 2.' });
    expect(reached({ ...noor, limitQty: 2, had: 1, room: 1 })).toEqual({ code: 'LIMIT_REACHED', message: 'Only 1 more for Noor.', availableQuantity: 1 });
    expect(reached({ ...noor, limitQty: 2, had: 0, room: 2 })).toEqual({ code: 'LIMIT_REACHED', message: 'You can order 2 per student.', availableQuantity: 2 });
    const family = { per: 'family', limitQty: 2, firstName: 'Noor' };
    expect(reached({ ...family, had: 2, room: 0 })).toEqual({ code: 'LIMIT_REACHED', message: 'Your family can order 2 of these. You already have 2.' });
    expect(reached({ ...family, had: 1, room: 1 })).toEqual({ code: 'LIMIT_REACHED', message: 'Only 1 more for your family.', availableQuantity: 1 });
    expect(reached({ ...family, had: 0, room: 2 })).toEqual({ code: 'LIMIT_REACHED', message: 'Your family can order 2 of these.', availableQuantity: 2 });
  });
});

describe('cart lines: one per size and child', () => {
  const noor = { studentId: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'Noor Haddad', grade: '5' };
  const zayd = { studentId: 'aaaaaaaa-0000-4000-8000-000000000002', name: 'Zayd Haddad', grade: '2' };
  const v1 = 'bbbbbbbb-0000-4000-8000-000000000001';
  const v2 = 'bbbbbbbb-0000-4000-8000-000000000002';

  it('merges the same size for the same child (or none), keeps two children apart, in the order sent', () => {
    expect(pricing.cleanItems([
      { variantId: v1, quantity: 1, studentId: noor.studentId },
      { variantId: v2, quantity: 1 },
      { variantId: v1, quantity: 2, studentId: zayd.studentId },
      { variantId: v1, quantity: 3, studentId: noor.studentId.toUpperCase() },
      { variantId: v2, quantity: 1, studentId: '' },
    ], { withStudents: true })).toEqual([
      // A bundle's choices (slice 7): none for these.
      {
        variantId: v1, quantity: 4, studentId: noor.studentId, choices: [],
      },
      {
        variantId: v2, quantity: 2, studentId: null, choices: [],
      },
      {
        variantId: v1, quantity: 2, studentId: zayd.studentId, choices: [],
      },
    ]);
    // Without children (a cart before slice 6): one line per size.
    expect(pricing.cleanItems([{ variantId: v1, quantity: 1, studentId: noor.studentId }, { variantId: v1, quantity: 2, studentId: zayd.studentId }]))
      .toEqual([{
        variantId: v1, quantity: 3, studentId: null, choices: [],
      }]);
    const many = Array.from({ length: 21 }, () => ({ variantId: v1, quantity: 1, studentId: crypto.randomUUID() }));
    expect(refused(() => pricing.cleanItems(many, { withStudents: true }))).toEqual([400, pricing.TOO_MANY_SIZES]);
    expect(refused(() => pricing.cleanItems([{ variantId: v1, quantity: 60 }, { variantId: v1, quantity: 40 }], { counter: true }))).toEqual([400, pricing.TOO_MANY_OF_ONE]);
    // At the counter, 60 for each of two students is two lines.
    expect(pricing.cleanItems([{ variantId: v1, quantity: 60, studentId: noor.studentId }, { variantId: v1, quantity: 60, studentId: zayd.studentId }], { withStudents: true, counter: true }))
      .toHaveLength(2);
  });

  it('finds each line’s child as the order will, and merges again', () => {
    const items = [{ variantId: v1, quantity: 1, studentId: null }, { variantId: v1, quantity: 2, studentId: noor.studentId }];
    // A parent with one child: the line without a child is hers, so the two are one.
    const one = pricing.mergeByChild(pricing.resolveChildren(items, { parent: { userId: 'p' }, children: [noor] }));
    expect(one.map((l) => [l.variantId, l.quantity, l.child.name])).toEqual([[v1, 3, 'Noor Haddad']]);
    // Two children: the line without a child stays without one.
    const two = pricing.mergeByChild(pricing.resolveChildren(items, { parent: { userId: 'p' }, children: [noor, zayd] }));
    expect(two.map((l) => [l.quantity, l.child && l.child.name])).toEqual([[1, null], [2, 'Noor Haddad']]);
    // Placing an order: no parent is 401, someone else's child 403.
    const other = [{ variantId: v1, quantity: 1, studentId: 'cccccccc-0000-4000-8000-000000000009' }];
    expect(refused(() => pricing.resolveChildren(items, { parent: null, children: [], strict: true }))).toEqual([401, pricing.SIGN_IN_AGAIN]);
    expect(refused(() => pricing.resolveChildren(other, { parent: { userId: 'p' }, children: [noor], strict: true }))).toEqual([403, pricing.NOT_YOUR_CHILD]);
    // A quote: kept with the id it named, no child; someone else's child is marked.
    expect(pricing.resolveChildren(other, { parent: null, children: [] })).toEqual([{ ...other[0], child: null }]);
    expect(pricing.resolveChildren(other, { parent: { userId: 'p' }, children: [noor] })).toEqual([{ ...other[0], child: null, badChild: true }]);
    expect(refused(() => pricing.mergeByChild([{ variantId: v1, quantity: 60, child: noor }, { variantId: v1, quantity: 60, studentId: noor.studentId, child: noor }], { counter: true })))
      .toEqual([400, pricing.TOO_MANY_OF_ONE]);
  });

  it('a limited product needs a signed-in parent', () => {
    expect([pricing.mayOrder({ signedIn: false }, 'anyone', 'shop'), pricing.mayOrder({ signedIn: false }, 'anyone', 'shop', true), pricing.mayOrder({ signedIn: true }, 'anyone', 'shop', true)])
      .toEqual([true, false, true]);
    expect(pricing.firstName(' Noor  Haddad ')).toBe('Noor');
  });
});
