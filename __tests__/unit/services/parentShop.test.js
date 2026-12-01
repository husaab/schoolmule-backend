// The families' side of the School Shop (slice 4): a parent's order as My
// orders shows it (services/shop/parentShop.js, in the office's words) and
// the order page's `mine` (services/shop/orderView.js).
const { toParentOrder, forWhom } = require('../../../services/shop/parentShop');
const { toPublicOrder } = require('../../../services/shop/orderView');

const TOKEN = '3f1c2b9e-1d4a-4c7b-9a51-2e8f0d6b7c11';
const row = (over = {}) => ({
  order_id: 'o1',
  order_number: 1042,
  public_token: TOKEN,
  created_at: '2026-12-01T15:00:00Z',
  status: 'new',
  method: 'office',
  fulfilment: 'pickup',
  buyer_name: 'Sara Khan',
  parent_user_id: 'p1',
  student_name: null,
  student_grade: null,
  total_cents: 6100,
  pay_by: null,
  hold_until: '2026-12-08T15:00:00Z',
  cancel_reason: null,
  charge_id: 'c1',
  charge_status: 'unpaid',
  charge_amount_cents: 6100,
  charge_paid_cents: 0,
  thumb_path: null,
  lines: [{ name: 'Polo shirt, navy', sizeLabel: 'Youth M', quantity: 2, handedOver: 0, studentId: 's1', studentName: 'Noor Khan' }],
  ...over,
});

describe('a parent’s order in My orders', () => {
  it('the whole shape, in the office’s words', () => {
    expect(toParentOrder(row())).toEqual({
      orderNumber: 1042,
      placedAt: '2026-12-01T15:00:00Z',
      status: 'new',
      payment: 'to_pay',
      method: 'office',
      fulfilment: 'pickup',
      itemsSummary: 'Polo shirt, navy · Youth M × 2',
      itemCount: 2,
      forWhom: 'Noor',
      thumbUrl: null,
      totalCents: 6100,
      balanceCents: 6100,
      payBy: null,
      holdUntil: '2026-12-08T15:00:00Z',
      cancelReason: null,
      orderPath: `/pay/${TOKEN}`,
      token: TOKEN,
    });
  });

  it.each([
    ['unpaid', 0, 'to_pay', 6100],
    ['partially_paid', 1000, 'part_paid', 5100],
    ['paid', 6100, 'paid', 0],
    ['waived', 0, 'paid', 0],
    ['refunded', 6100, 'refunded', 0],
    ['partially_refunded', 6100, 'part_refunded', 0],
  ])('the charge %s reads as %s', (status, paid, payment, balance) => {
    const o = toParentOrder(row({ charge_status: status, charge_paid_cents: paid }));
    expect([o.payment, o.balanceCents]).toEqual([payment, balance]);
    // Held only while nothing is paid.
    expect(o.holdUntil).toBe(payment === 'to_pay' ? '2026-12-08T15:00:00Z' : null);
  });

  it('a card order waiting for its payment says until when; nothing else does', () => {
    const waiting = toParentOrder(row({
      status: 'awaiting_payment', method: 'card', pay_by: '2026-12-01T16:00:00Z', hold_until: null,
    }));
    expect(waiting).toMatchObject({ status: 'awaiting_payment', payment: 'to_pay', payBy: '2026-12-01T16:00:00Z', holdUntil: null, balanceCents: 6100 });
    expect(toParentOrder(row({ status: 'new', method: 'card', pay_by: '2026-12-01T16:00:00Z', charge_status: 'paid', charge_paid_cents: 6100 })).payBy).toBeNull();
  });

  it('cancelled: why (never "unpaid"), nothing owed, no hold; a charge that is gone reads as to_pay', () => {
    for (const reason of ['office', 'hold_expired', 'refunded']) {
      expect(toParentOrder(row({ status: 'cancelled', cancel_reason: reason })).cancelReason).toBe(reason);
    }
    const gone = toParentOrder(row({
      status: 'cancelled', cancel_reason: 'office', charge_id: null, charge_status: null, charge_amount_cents: null, charge_paid_cents: null,
    }));
    expect(gone).toMatchObject({ payment: 'to_pay', balanceCents: 0, holdUntil: null, cancelReason: 'office' });
    expect(toParentOrder(row({ status: 'cancelled', cancel_reason: 'unpaid' })).cancelReason).toBeNull();
    expect(toParentOrder(row({ status: 'new', cancel_reason: 'office' })).cancelReason).toBeNull();
  });

  it('the first item’s photo', () => {
    expect(toParentOrder(row({ thumb_path: 'ALHAADIACADEMY/p1/i1-thumb.webp' })).thumbUrl).toContain('ALHAADIACADEMY/p1/i1-thumb.webp');
  });
});

describe('who it is for: the children’s first names', () => {
  const line = (studentId, studentName) => ({ name: 'Scarf', sizeLabel: null, quantity: 1, studentId, studentName });

  it('"Noor · Zayd", each child once, in the order they first appear', () => {
    expect(forWhom([line('s1', 'Noor Khan'), line('s2', 'Zayd Khan'), line('s1', 'Noor Khan')])).toBe('Noor · Zayd');
    expect(forWhom([line('s2', '  Zayd   Ali Khan ')])).toBe('Zayd');
  });

  it('null when no line names a child', () => {
    expect(forWhom([line(null, null)])).toBeNull();
    expect(forWhom([])).toBeNull();
    expect(forWhom([line(null, null), line('s1', 'Noor Khan')])).toBe('Noor');
  });
});

describe('the order page’s `mine`', () => {
  const facts = { shopName: 'Falcons Shop', shopPath: '/maple/shop', pickupNote: null, balanceCents: 0 };
  const order = (over = {}) => ({ ...row(), ...over });

  it('true only for the signed-in parent who placed it', () => {
    expect(toPublicOrder(order(), [], { ...facts, viewerId: 'p1' }).mine).toBe(true);
    expect(toPublicOrder(order(), [], { ...facts, viewerId: 'p2' }).mine).toBe(false);
    expect(toPublicOrder(order(), [], facts).mine).toBe(false);
    expect(toPublicOrder(order({ parent_user_id: null }), [], { ...facts, viewerId: 'p1' }).mine).toBe(false);
    expect(toPublicOrder(order({ parent_user_id: null }), [], { ...facts, viewerId: null }).mine).toBe(false);
  });
});
