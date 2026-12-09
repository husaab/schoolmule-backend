// The office's view of a shop order (services/shop/officeView.js) and the
// small pure helpers of its reads (services/shop/officeOrders.js): who it is
// for, the items line, the payment read from the charge, what the panel
// offers, the history's sentences, slip order, and CSV safety.
const view = require('../../../services/shop/officeView');
const { searchOf, dayParam, csvCell, toCsv, swapStock } = require('../../../services/shop/officeOrders');

const order = (over = {}) => ({
  order_id: 'o1',
  order_number: 1042,
  created_at: '2026-12-01T15:00:00Z',
  status: 'new',
  method: 'office',
  fulfilment: 'pickup',
  buyer_name: 'Sara Khan',
  buyer_email: 'sara.khan@example.com',
  parent_user_id: null,
  student_name: null,
  student_grade: null,
  total_cents: 6100,
  hold_until: '2026-12-08T15:00:00Z',
  charge_id: 'c1',
  charge_status: 'unpaid',
  charge_amount_cents: 6100,
  charge_paid_cents: 0,
  ready_at: null,
  ...over,
});
const line = (over = {}) => ({
  name: 'Polo navy', sizeLabel: 'Youth M', quantity: 1, handedOver: 0, studentId: null, studentName: null, studentGrade: null, ...over,
});

describe('who an order is for, and its items', () => {
  it('the guest’s student with "Grade", or each child on the lines with "Gr"', () => {
    expect(view.forWhom(order({ student_name: 'Omar Ali', student_grade: '5' }), [])).toBe('Omar Ali, Grade 5');
    expect(view.forWhom(order({ student_name: 'Omar Ali', student_grade: 'SK' }), [])).toBe('Omar Ali, SK');
    expect(view.forWhom(order({ student_name: 'Omar Ali' }), [])).toBe('Omar Ali');
    const lines = [
      line({ studentId: 's1', studentName: 'Noor', studentGrade: '5' }),
      line({ studentId: 's2', studentName: 'Zayd', studentGrade: '2' }),
      line({ studentId: 's1', studentName: 'Noor', studentGrade: '5' }),
    ];
    expect(view.forWhom(order({ parent_user_id: 'p1' }), lines)).toBe('Noor Gr 5 · Zayd Gr 2');
    expect(view.forWhom(order({ parent_user_id: 'p1' }), [line()])).toBe('');
  });

  it('"Polo navy · Youth M × 2 · Spirit hoodie"', () => {
    expect(view.itemsSummary([line({ quantity: 2 }), line({ name: 'Spirit hoodie', sizeLabel: null })])).toBe('Polo navy · Youth M × 2 · Spirit hoodie');
  });
});

describe('the payment, from the charge', () => {
  it.each([
    ['unpaid', 0, 'to_pay', 6100],
    ['partially_paid', 1000, 'part_paid', 5100],
    ['paid', 6100, 'paid', 0],
    ['waived', 0, 'paid', 0],
    ['refunded', 6100, 'refunded', 0],
    ['partially_refunded', 6100, 'part_refunded', 0],
  ])('%s', (status, paid, payment, balance) => {
    const row = order({ charge_status: status, charge_paid_cents: paid });
    expect([view.paymentOf(row), view.balanceOf(row)]).toEqual([payment, balance]);
  });

  it('a cancelled order owes nothing, its charge gone or not', () => {
    expect(view.balanceOf(order({ status: 'cancelled', charge_status: null, charge_id: null }))).toBe(0);
    expect(view.paymentOf(order({ status: 'cancelled', charge_status: null }))).toBe('to_pay');
    expect(view.balanceOf(order({ status: 'cancelled', charge_status: 'refunded', charge_paid_cents: 1000 }))).toBe(0);
  });

  it('holds an office order only while nothing is paid', () => {
    expect(view.toRow(order(), [line()]).holdUntil).toBe('2026-12-08T15:00:00Z');
    expect(view.toRow(order({ charge_status: 'partially_paid', charge_paid_cents: 100 }), [line()]).holdUntil).toBeNull();
    expect(view.toRow(order({ method: 'card', charge_status: 'paid', charge_paid_cents: 6100 }), [line()]).holdUntil).toBeNull();
  });
});

describe('what the panel offers', () => {
  it.each([
    ['new, unpaid', order(), {
      ready: true, backToNew: false, handOver: true, cancel: true, recordPayment: true, resendReceived: true, resendReady: false, payByCard: true,
    }],
    ['ready, part paid', order({ status: 'ready', ready_at: 'x', charge_status: 'partially_paid', charge_paid_cents: 100 }), {
      ready: false, backToNew: true, handOver: true, cancel: false, recordPayment: true, resendReceived: true, resendReady: true, payByCard: true,
    }],
    ['handed over, paid by card', order({ status: 'handed_over', method: 'card', charge_status: 'paid', charge_paid_cents: 6100 }), {
      ready: false, backToNew: false, handOver: true, cancel: false, recordPayment: false, resendReceived: true, resendReady: false, payByCard: false,
    }],
    ['cancelled', order({ status: 'cancelled', charge_id: null, charge_status: null }), {
      ready: false, backToNew: false, handOver: false, cancel: false, recordPayment: false, resendReceived: false, resendReady: false, payByCard: false,
    }],
    ['a counter order without an email: nothing to send again', order({ channel: 'counter', buyer_email: null, status: 'ready', ready_at: 'x' }), {
      ready: false, backToNew: true, handOver: true, cancel: true, recordPayment: true, resendReceived: false, resendReady: false, payByCard: true,
    }],
  ])('%s', (name, row, can) => {
    expect(view.canOf(row, view.balanceOf(row), { cards: true })).toEqual(can);
  });

  it('pay by card only while the school takes cards and at least $0.50 is owed', () => {
    expect(view.canOf(order(), 6100).payByCard).toBe(false);
    expect(view.payableByCard(order({ charge_status: 'partially_paid', charge_paid_cents: 6070 }), { cards: true })).toBe(false);
    expect(view.payableByCard(order({ charge_status: 'waived' }), { cards: true })).toBe(false);
  });
});

describe('counter orders', () => {
  it('a row says where it was made, and by whom', () => {
    expect(view.toRow(order({ channel: 'counter', placed_by_name: 'Sara Ahmed' }), [line()])).toMatchObject({ channel: 'counter', placedBy: 'Sara Ahmed' });
    expect(view.toRow(order({ channel: 'online', placed_by_name: 'Sara Ahmed' }), [line()])).toMatchObject({ channel: 'online', placedBy: null });
    expect(view.toRow(order(), [line()])).toMatchObject({ channel: 'online', placedBy: null });
  });

  it('its history starts "Made at the counter by …"', () => {
    const placed = { kind: 'placed', detail: { method: 'office', items: 2, totalCents: 5600, channel: 'counter' }, created_at: 'x', by_name: 'Sara Ahmed' };
    expect(view.historyText(placed, order())).toBe('Made at the counter by Sara Ahmed · 2 items, $56.00');
  });
});

describe('the hand-out shape', () => {
  const row = (over = {}) => ({
    ...order(),
    grades: ['5', 'SK'],
    lines: [
      { lineId: 'l1', name: 'Polo', sizeLabel: 'M', imagePath: null, quantity: 2, handedOver: 1, studentId: 's1', studentName: 'Noor Haddad', studentGrade: '5' },
      { lineId: 'l2', name: 'Cap', sizeLabel: null, imagePath: null, quantity: 1, handedOver: 0, studentId: 's2', studentName: 'Zayd Haddad', studentGrade: 'SK' },
    ],
    note: 'Family note', office_note: 'Office note', buyer_phone: '416',
    ...over,
  });

  it('who it is for, every grade (JK and SK first), the counts, and whether it is paid', () => {
    const h = view.toHandout(row());
    expect(h).toEqual({
      orderId: 'o1',
      orderNumber: 1042,
      placedAt: '2026-12-01T15:00:00Z',
      status: 'new',
      fulfilment: 'pickup',
      forWhom: 'Noor · Zayd',
      grades: ['SK', '5'],
      paid: false,
      itemCount: 3,
      handedOverCount: 1,
      lines: [
        {
          lineId: 'l1', name: 'Polo', sizeLabel: 'M', thumbUrl: null, quantity: 2, handedOver: 1, studentName: 'Noor Haddad', studentGrade: '5', kind: 'item', parentLineId: null,
        },
        {
          lineId: 'l2', name: 'Cap', sizeLabel: null, thumbUrl: null, quantity: 1, handedOver: 0, studentName: 'Zayd Haddad', studentGrade: 'SK', kind: 'item', parentLineId: null,
        },
      ],
    });
  });

  it('never carries money, contact details or notes', () => {
    const text = JSON.stringify(view.toHandout(row()));
    for (const word of ['Cents', 'buyer', 'Email', 'email', 'phone', 'note', 'Note', 'sara.khan', '6100']) expect(text).not.toContain(word);
  });

  it('one child by full name; the typed student; else the buyer; paid when nothing is owed', () => {
    expect(view.toHandout(row({ lines: [row().lines[0]] })).forWhom).toBe('Noor Haddad');
    expect(view.toHandout(row({ student_name: 'Omar Ali' })).forWhom).toBe('Omar Ali');
    expect(view.toHandout(row({ lines: [{ ...row().lines[0], studentName: null }] })).forWhom).toBe('Sara Khan');
    expect(view.toHandout(row({ charge_status: 'paid', charge_paid_cents: 6100 })).paid).toBe(true);
    expect(view.toHandout(row({ charge_status: 'partially_paid', charge_paid_cents: 100 })).paid).toBe(false);
  });
});

describe('the history, as sentences', () => {
  const at = '2026-12-01T15:00:00Z';
  const e = (kind, detail = {}, by = null) => ({ kind, detail, created_at: at, by_name: by });
  it.each([
    [e('placed', { method: 'office', items: 3, totalCents: 6100 }), 'Placed by Sara Khan · 3 items, $61.00 · to pay at the office'],
    [e('placed', { method: 'card', items: 1, totalCents: 1200 }), 'Placed by Sara Khan · 1 item, $12.00 · paying by card'],
    [e('ready', { emailed: true }, 'Sara Ahmed'), 'Marked ready by Sara Ahmed · family emailed'],
    [e('back_to_new', {}, 'Sara Ahmed'), 'Moved back to new by Sara Ahmed'],
    [e('handed_over', { lines: [{ name: 'Polo', sizeLabel: 'M', from: 0, to: 2 }, { name: 'Cap', from: 0, to: 1 }] }, 'Sara Ahmed'),
      'Handed over by Sara Ahmed: Polo · M × 2, Cap'],
    [e('handed_back', { lines: [{ name: 'Cap', from: 1, to: 0 }] }, 'Sara Ahmed'), 'Taken back by Sara Ahmed: Cap'],
    [e('swapped', { name: 'Polo', from: 'S', to: 'M' }, 'Sara Ahmed'), 'Polo: S swapped for M by Sara Ahmed'],
    [e('payment_recorded', { kind: 'cheque', amountCents: 1000 }, 'Sara Ahmed'), 'Cheque of $10.00 recorded by Sara Ahmed'],
    [e('refunded', { amountCents: 6100, full: true }), 'Refunded: $61.00'],
    [e('cancelled', { reason: 'office', restocked: 2, emailed: true }, 'Sara Ahmed'), 'Cancelled by Sara Ahmed · items put back in stock · family emailed'],
    [e('cancelled', { reason: 'hold_expired', restocked: 0, emailed: true }), 'Cancelled: not paid for at the office in time · family emailed'],
    [e('email_sent', { kind: 'shop_order_received', to: 'a@example.com' }), 'Order confirmation emailed to a@example.com'],
    [e('email_sent', { kind: 'shop_order_ready', to: 'a@example.com', resent: true }, 'Sara Ahmed'), 'The “ready” email sent again to a@example.com by Sara Ahmed'],
  ])('%#', (event, text) => {
    expect(view.historyText(event, order())).toBe(text);
  });

  it('leaves out what is told elsewhere, and kinds it doesn’t know', () => {
    const events = [
      e('email_sent', { kind: 'shop_order_new', to: 'office@example.com' }),
      e('email_sent', { kind: 'shop_order_ready', to: 'a@example.com' }),
      e('something_new'),
    ];
    expect(view.toHistory(events, order())).toEqual([]);
  });
});

describe('packing slips', () => {
  it('by grade (JK, SK, then numbers, then the rest, none last), then student, then order number', () => {
    const slip = (n, grade, name) => ({ orderNumber: n, grade, sortName: name });
    const sorted = view.sortSlips([
      slip(1, '5', 'zara'), slip(2, null, 'amy'), slip(3, 'SK', 'bea'), slip(4, '5', 'Adam'), slip(5, '10', 'cy'),
      slip(6, 'JK', 'dee'), slip(7, 'Staff', 'ed'), slip(8, '5', 'adam'),
    ]);
    expect(sorted.map((s) => s.orderNumber)).toEqual([6, 3, 4, 8, 1, 5, 7, 2]);
    expect(sorted[0]).not.toHaveProperty('sortName');
  });
});

describe('the reads’ small helpers', () => {
  it('a search: an order number with or without #, and LIKE wildcards taken literally', () => {
    expect(searchOf('#1042')).toEqual({ pattern: '%#1042%', number: 1042 });
    expect(searchOf(' 1042 ')).toEqual({ pattern: '%1042%', number: 1042 });
    expect(searchOf('50%_off\\')).toEqual({ pattern: '%50\\%\\_off\\\\%', number: null });
    expect(searchOf('')).toEqual({ pattern: null, number: null });
  });

  it('a day is YYYY-MM-DD and real', () => {
    expect(dayParam('2026-12-01', 'start')).toBe('2026-12-01');
    expect(dayParam(undefined, 'start')).toBeNull();
    expect(() => dayParam('2026-02-30', 'start')).toThrow('Choose the start date as YYYY-MM-DD.');
    expect(() => dayParam('12/01/2026', 'end')).toThrow('Choose the end date as YYYY-MM-DD.');
  });

  it('a CSV cell is quoted when it must be, and never runs as a formula', () => {
    expect(csvCell('Lee, "Jo"')).toBe('"Lee, ""Jo"""');
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell('+1 416')).toBe("'+1 416");
    expect(csvCell(null)).toBe('');
    expect(toCsv([['a', 1], ['b', 2]])).toBe('a,1\r\nb,2\r\n');
  });

  it('a swap’s stock is about the line’s quantity, low at the school’s mark', () => {
    expect([swapStock(null, 5), swapStock(0, 1), swapStock(2, 3), swapStock(3, 2), swapStock(10, 2)]).toEqual(['in', 'out', 'out', 'low', 'in']);
    expect([swapStock(10, 2, 10), swapStock(11, 2, 10), swapStock(3, 2, 1)]).toEqual(['low', 'in', 'in']);
  });
});
