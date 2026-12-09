// School Shop slice 7, the pure parts: a bundle's items (services/shop/bundles.js:
// what can be chosen, the stock note, the saving, a cart line's choices),
// a bundle's checklist (catalog.saleProblems), the cart's choices
// (pricing.cleanItems) and a bundle on the office's and the family's shapes
// (services/shop/officeView.js).
const bundles = require('../../../services/shop/bundles');
const { saleProblems } = require('../../../services/shop/catalog');
const pricing = require('../../../services/shop/pricing');
const view = require('../../../services/shop/officeView');

const refused = (fn) => {
  try {
    fn();
  } catch (error) {
    return [error.status, error.message];
  }
  throw new Error('it was not refused');
};

const v = (id, label, over = {}) => ({
  variant_id: id, label, option_values: [label], stock_qty: null, is_hidden: false, price_cents: null, ...over,
});
const polo = (over = {}) => ({
  itemId: 'i1',
  productId: 'p1',
  name: 'Polo shirt',
  status: 'active',
  kind: 'product',
  options: [{ name: 'Size', values: ['Youth S', 'Youth M', 'Youth L'] }],
  hasSizes: true,
  priceCents: 2800,
  quantity: 1,
  variants: [v('vs', 'Youth S', { stock_qty: 10 }), v('vm', 'Youth M', { stock_qty: 2 }), v('vl', 'Youth L', { is_hidden: true, price_cents: 1000 })],
  ...over,
});
const agenda = (over = {}) => ({
  itemId: 'i3',
  productId: 'p3',
  name: 'Agenda',
  status: 'draft',
  kind: 'product',
  options: [],
  hasSizes: false,
  priceCents: 1200,
  quantity: 2,
  variants: [{ ...v('va', 'One size', { stock_qty: 5 }), option_values: [] }],
  ...over,
});

describe('what the family chooses', () => {
  it('the choices that can be chosen (never a hidden one); nothing to choose with one combination', () => {
    expect(bundles.choiceOptions(polo())).toEqual([{ name: 'Size', values: ['Youth S', 'Youth M'] }]);
    expect(bundles.choiceOptions(agenda())).toEqual([]);
    expect(bundles.choiceOptions(polo({ variants: [v('vs', 'Youth S'), v('vm', 'Youth M', { is_hidden: true })] }))).toEqual([]);
  });

  it('the sentence that asks for a choice', () => {
    expect(bundles.chooseMessage(polo())).toBe('Choose a size for Polo shirt.');
    expect(bundles.chooseMessage(polo({ options: [{ name: 'Size', values: ['S'] }, { name: 'Colour', values: ['Navy'] }] }))).toBe('Choose a size and colour for Polo shirt.');
    expect(bundles.chooseMessage(polo({ name: 'Hat', options: [{ name: 'Edition', values: ['A'] }] }))).toBe('Choose an edition for Hat.');
  });

  it('a cart line\'s choices: the one chosen, else the only one there is; a hidden or unknown one is no choice; gone without something to choose', () => {
    const { gone, parts } = bundles.resolveParts([polo(), agenda()], [{ itemId: 'I1', variantId: 'VM' }]);
    expect(gone).toBe(false);
    expect(parts.map((p) => [p.item.name, p.row && p.row.variant_id, p.perBundle])).toEqual([['Polo shirt', 'vm', 1], ['Agenda', 'va', 2]]);
    expect(bundles.resolveParts([polo()], [{ itemId: 'i1', variantId: 'vl' }]).parts[0].row).toBeNull();
    expect(bundles.resolveParts([polo()], [{ itemId: 'other', variantId: 'vs' }]).parts[0].row).toBeNull();
    expect(bundles.resolveParts([], []).gone).toBe(true);
    expect(bundles.resolveParts([polo({ status: 'archived' })], []).gone).toBe(true);
    expect(bundles.resolveParts([polo({ variants: [v('vs', 'Youth S', { is_hidden: true })] })], []).gone).toBe(true);
    expect(bundles.partWords(parts[0])).toEqual({ name: 'Polo shirt', label: 'Youth M' });
    expect(bundles.partWords(parts[1])).toEqual({ name: 'Agenda', label: null });
    expect(bundles.partName({ name: 'Polo shirt', label: 'Youth M' })).toBe('Polo shirt · Youth M');
  });

  it('stock judged for one bundle: out below the item\'s count, "left" in bundles from 1 to 3', () => {
    expect(bundles.stockForOne(null, 2)).toEqual({ stock: 'in', left: null });
    expect(bundles.stockForOne(1, 2)).toEqual({ stock: 'out', left: null });
    expect(bundles.stockForOne(5, 2)).toEqual({ stock: 'low', left: 2 });
    expect(bundles.stockForOne(8, 2)).toEqual({ stock: 'in', left: null });
    expect(bundles.bestFor(polo())).toBe(10);
    expect(bundles.bestFor(agenda())).toBe(2);
    expect(bundles.bestFor(polo({ variants: [v('vs', 'Youth S')] }))).toBe(Infinity);
  });
});

describe('the office\'s words', () => {
  it('the stock note, at the school\'s low mark', () => {
    expect(bundles.stockLine(polo(), 3)).toBe('Youth M low');
    expect(bundles.stockLine(polo({ variants: [v('vs', 'Youth S', { stock_qty: 3 }), v('vm', 'Youth M', { stock_qty: 0 })] }), 3)).toBe('Youth M sold out · 1 other low');
    expect(bundles.stockLine(polo({ variants: [v('a', 'A', { stock_qty: 0 }), v('b', 'B', { stock_qty: 0 }), v('c', 'C', { stock_qty: 1 }), v('d', 'D', { stock_qty: 2 })] }), 3))
      .toBe('2 sold out · 2 others low');
    expect(bundles.stockLine(polo({ variants: [v('c', 'C', { stock_qty: 1 }), v('d', 'D', { stock_qty: 2 })] }), 3)).toBe('2 low');
    expect(bundles.stockLine(polo({ variants: [v('c', 'C', { stock_qty: 9 }), v('d', 'D')] }), 3)).toBe('All in stock');
    expect(bundles.stockLine(polo({ variants: [v('c', 'C'), v('d', 'D')] }), 3)).toBe('Not counted');
    expect(bundles.stockLine(agenda(), 3)).toBe('In stock');
    expect(bundles.stockLine(agenda({ variants: [{ ...v('va', 'One size', { stock_qty: 3 }) }] }), 3)).toBe('3 left');
    // Two a bundle: one left can't make one.
    expect(bundles.stockLine(agenda({ variants: [{ ...v('va', 'One size', { stock_qty: 1 }) }] }), 3)).toBe('Sold out');
    expect(bundles.stockLine(polo({ variants: [v('c', 'C', { is_hidden: true })] }), 3)).toBe('Nothing can be chosen');
  });

  it('the saving: the cheapest that can be chosen of each, on its own, less the bundle\'s price; null when it saves nothing', () => {
    // 2800 (Youth L at 1000 is hidden) + 2 × 1200 = 5200.
    expect(bundles.savingCents(5000, [polo(), agenda()])).toBe(200);
    expect(bundles.savingCents(5200, [polo(), agenda()])).toBeNull();
    expect(bundles.savingCents(null, [polo()])).toBeNull();
    expect(bundles.savingCents(1000, [])).toBeNull();
    // A combination's own price counts; an item without any price can't be priced on its own.
    expect(bundles.savingCents(2000, [polo({ variants: [v('vs', 'Youth S', { price_cents: 2500 })] })])).toBe(500);
    expect(bundles.savingCents(1000, [polo({ priceCents: null, variants: [v('vs', 'Youth S')] })])).toBeNull();
  });

  it('the checklist: a price, an item, every item there with something to choose, a way to be paid', () => {
    const pay = { canTakeCards: false, allowOffline: true };
    expect(saleProblems({ kind: 'bundle', priceCents: null, items: [] }, pay)).toEqual(['Give it a price.', 'Add at least one item.']);
    expect(saleProblems({
      kind: 'bundle', priceCents: 7000, items: [polo({ name: 'Gym shorts', status: 'archived' }), agenda({ variants: [{ ...v('va', 'One size', { is_hidden: true }) }] })],
    }, pay)).toEqual(['Gym shorts is archived. Restore it or take it out.', 'Agenda has nothing that can be chosen.']);
    expect(saleProblems({ kind: 'bundle', priceCents: 7000, items: [polo()] }, { canTakeCards: false, allowOffline: false }))
      .toEqual(['Your shop needs a way to be paid: connect Stripe, or allow paying at the office in Shop settings.']);
    expect(saleProblems({ kind: 'bundle', priceCents: 7000, items: [polo(), agenda()] }, pay)).toEqual([]);
  });
});

describe('the cart\'s choices', () => {
  it('are read with each line, sorted by item, and keep two different choices apart', () => {
    const items = pricing.cleanItems([
      { variantId: 'kit', quantity: 1, choices: [{ itemId: 'B', variantId: 'X' }, { itemId: 'a', variantId: 'y' }] },
      { variantId: 'kit', quantity: 2, choices: [{ itemId: 'a', variantId: 'y' }, { itemId: 'b', variantId: 'x' }] },
      { variantId: 'kit', quantity: 1, choices: [{ itemId: 'a', variantId: 'z' }] },
      { variantId: 'polo', quantity: 1 },
    ]);
    expect(items.map((i) => [i.variantId, i.quantity, i.choices.map((c) => `${c.itemId}=${c.variantId}`).join(',')])).toEqual([
      ['kit', 3, 'a=y,b=x'], ['kit', 1, 'a=z'], ['polo', 1, ''],
    ]);
    expect(refused(() => pricing.cleanItems([{ variantId: 'kit', quantity: 1, choices: 'Youth S' }])))
      .toEqual([400, "Send a bundle's choices as a list of its items and their sizes."]);
    expect(refused(() => pricing.cleanItems([{ variantId: 'kit', quantity: 1, choices: [{ itemId: 'a' }] }])))
      .toEqual([400, "Send a bundle's choices as a list of its items and their sizes."]);
    expect(refused(() => pricing.cleanItems([{ variantId: 'kit', quantity: 1, choices: [{ itemId: 'a', variantId: 'x' }, { itemId: 'A', variantId: 'y' }] }])))
      .toEqual([400, 'Choose one size for each item of a bundle.']);
  });
});

describe('a bundle on an order', () => {
  const line = (over) => ({
    lineId: 'l', name: 'Polo shirt', sizeLabel: 'Youth S', quantity: 1, handedOver: 0, kind: 'item', parentLineId: null, ...over,
  });
  const lines = [
    line({ lineId: 'b', name: 'Grade 1 starter kit', sizeLabel: null, quantity: 2, handedOver: 1, kind: 'bundle' }),
    line({ lineId: 'p1', quantity: 2, handedOver: 2, kind: 'part', parentLineId: 'b' }),
    line({ lineId: 'p2', name: 'Kilt', sizeLabel: '8', quantity: 2, handedOver: 1, kind: 'part', parentLineId: 'b' }),
    line({ lineId: 'p3', name: 'Agenda', sizeLabel: null, quantity: 4, handedOver: 4, kind: 'part', parentLineId: 'b' }),
    line({ lineId: 'i', name: 'Spirit hoodie', sizeLabel: 'Youth L' }),
  ];

  it('reads as its name, how many, and what one holds; counts its items, never its own line', () => {
    expect(view.itemsSummary(lines)).toBe('Grade 1 starter kit × 2 (Polo shirt · Youth S, Kilt · 8, Agenda × 2) · Spirit hoodie · Youth L');
    expect([view.countOf(lines), view.handedOverOf(lines)]).toEqual([9, 7]);
    expect(view.itemsSummary([line({ kind: 'part', parentLineId: 'gone' })])).toBe('Polo shirt · Youth S');
    expect(view.itemsSummary([line({ kind: 'bundle', name: 'Kit', sizeLabel: null })])).toBe('Kit');
  });

  it('the hand-out screen and slips carry each line\'s kind and its bundle', () => {
    const row = {
      order_id: 'o', order_number: 1001, status: 'new', fulfilment: 'pickup', charge_status: 'paid', charge_amount_cents: 100, charge_paid_cents: 100, lines,
    };
    const h = view.toHandout(row);
    expect([h.itemCount, h.handedOverCount]).toEqual([9, 7]);
    expect(h.lines.map((l) => [l.kind, l.parentLineId])).toEqual([['bundle', null], ['part', 'b'], ['part', 'b'], ['part', 'b'], ['item', null]]);
    const slip = view.toSlip({ ...row, buyer_name: 'Sara' });
    expect(slip.lines.map((l) => [l.kind, l.lineId, l.parentLineId])).toEqual([['bundle', 'b', null], ['part', 'p1', 'b'], ['part', 'p2', 'b'], ['part', 'p3', 'b'], ['item', 'i', null]]);
  });
});
