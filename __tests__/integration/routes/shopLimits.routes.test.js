// School Shop slice 6 against the real schema: limits on who can buy, and
// the same combination for two children. The office's grades and limit
// (both or neither, the line families see, the school's grades on the
// settings answer), one line per size and child (stock and most per order
// on the size's total, stock taken once), a product for certain grades (a
// guest signs in, a child in the wrong grade or no child refused), "at most
// N per student" and "per family" (what is already had, what is left, other
// combinations of the product, a cancelled order and last school year not
// counting, another parent's and the counter's orders counting), two orders
// at once that can't both pass, and the counter ignoring all of it. Stripe
// and Resend are fakes.
const mockClient = {
  mode: 'test',
  livemode: false,
  createCheckoutSession: jest.fn(),
  retrieveCheckoutSession: jest.fn(),
  expireCheckoutSession: jest.fn(),
  listPaymentMethodDomains: jest.fn(),
  createPaymentMethodDomain: jest.fn(),
  retrievePaymentIntent: jest.fn(),
  request: jest.fn(),
};
jest.mock('../../../services/payments/stripeClient', () => {
  const actual = jest.requireActual('../../../services/payments/stripeClient');
  return { ...actual, clientFromEnv: jest.fn(() => mockClient) };
});
jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'email-1' }, error: null }) } })),
}));

const crypto = require('crypto');
const {
  SCHOOL, pool, admin, expectStatus, patchProduct,
} = require('../../helpers/shopFixtures');
const {
  shopGet, quote, order, sign, parentToken, seedSchool, openShop, seedFamily, addStudent, productWithSizes, simpleProduct, orderBody,
} = require('../../helpers/storefrontFixtures');
const { placed, orderReq } = require('../../helpers/shopOfficeFixtures');

const OTHER_PARENT_ID = '660e8400-e29b-41d4-a716-446655440302';
const otherParentToken = () => sign({ userId: OTHER_PARENT_ID, email: 'omar.haddad@example.com', school: SCHOOL, role: 'PARENT' });

/** Sara Khan's two children: Noor in Grade 5 and Zayd in Grade 2. */
async function family() {
  const ids = await seedFamily(['Noor Haddad', 'Zayd Haddad']);
  await pool().query(`UPDATE students SET grade = '2' WHERE student_id = $1`, [ids['Zayd Haddad']]);
  return { noor: ids['Noor Haddad'], zayd: ids['Zayd Haddad'] };
}

/** Another parent's account, linked to these children. */
async function otherParent(childIds) {
  await pool().query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, 'omar.haddad@example.com', 'Omar Haddad', '!', 'Omar', 'Haddad', $2, 'PARENT', true, true) ON CONFLICT (user_id) DO NOTHING`,
    [OTHER_PARENT_ID, SCHOOL],
  );
  for (const id of childIds) {
    await pool().query(
      `INSERT INTO parent_students (student_id, parent_id, parent_email, relation, school) VALUES ($1, $2, 'omar.haddad@example.com', 'Father', $3)`,
      [id, OTHER_PARENT_ID, SCHOOL],
    );
  }
}

const lines = async (items, token = parentToken()) => (await expectStatus(quote(items, token), 200)).body.data;
const problems = (q) => q.lines.map((l) => l.problem && [l.problem.code, l.problem.message, l.problem.availableQuantity]);
/** A signed-in parent's order at the quote's total (pay at the office); answers the response. */
async function parentOrder(items, token = parentToken()) {
  const priced = await lines(items, token);
  return order(orderBody({
    items, expectedTotalCents: priced.totalCents, buyer: { name: 'Sara Khan', email: 'sara.khan@example.com' }, student: undefined,
  }), token);
}
const parentOrdered = async (items, token) => {
  const res = await expectStatus(parentOrder(items, token), 201);
  return (await pool().query('SELECT * FROM shop_orders WHERE public_token = $1', [res.body.data.token])).rows[0];
};
const orderLines = async (orderId) => (await pool().query(
  'SELECT variant_label, quantity, student_id, student_name FROM shop_order_lines WHERE order_id = $1 ORDER BY sort_order', [orderId],
)).rows;
const counterBody = (over = {}) => ({
  clientKey: crypto.randomUUID(), buyer: { name: 'Dana Walk-in' }, handover: 'pickup', payment: { method: 'later' }, ...over,
});
const counterQuote = async (items) => (await expectStatus(admin('post', '/api/shop/orders/quote').send({ items }), 200)).body.data;

beforeEach(async () => {
  Object.values(mockClient).forEach((fn) => typeof fn === 'function' && fn.mockReset && fn.mockReset());
  mockClient.listPaymentMethodDomains.mockResolvedValue({ data: [] });
  await seedSchool();
});

describe('who can buy it, as the office sets it', () => {
  it('grades from the school’s, a limit with both its parts, and the line families will see', async () => {
    const kit = await simpleProduct('Reading kit');
    const id = kit.product.productId;
    let p = await patchProduct(id, { grades: ['3', '1', '2', '2'] });
    expect([p.grades, p.limitQty, p.limitPer, p.limitLine]).toEqual([['1', '2', '3'], null, null, 'For Grades 1 to 3']);
    p = await patchProduct(id, { limitQty: 1, limitPer: 'student' });
    expect([p.grades, p.limitQty, p.limitPer, p.limitLine]).toEqual([['1', '2', '3'], 1, 'student', 'For Grades 1 to 3 · 1 per student']);
    // One part on its own changes that part, the other is kept.
    p = await patchProduct(id, { limitQty: 2 });
    expect([p.limitQty, p.limitPer]).toEqual([2, 'student']);
    p = await patchProduct(id, { grades: ['JK', 'SK'], limitPer: 'family' });
    expect(p.limitLine).toBe('For JK and SK · 2 per family');

    const refusals = [
      [{ grades: ['9'] }, "Choose from your school's grades."],
      [{ grades: 'JK' }, "Choose from your school's grades."],
      [{ limitQty: null }, 'Choose how many, and whether it is per student or per family.'],
      [{ limitPer: null }, 'Choose how many, and whether it is per student or per family.'],
      [{ limitQty: 0 }, 'Choose a limit from 1 to 99.'],
      [{ limitQty: 100 }, 'Choose a limit from 1 to 99.'],
      [{ limitPer: 'class' }, 'Choose per student or per family.'],
    ];
    for (const [body, message] of refusals) {
      const res = await admin('patch', `/api/shop/products/${id}`).send(body);
      expect([JSON.stringify(body), res.status, res.body.message]).toEqual([JSON.stringify(body), 400, message]);
    }
    p = await patchProduct(id, { grades: [], limitQty: null, limitPer: null });
    expect([p.grades, p.limitQty, p.limitPer, p.limitLine]).toEqual([[], null, null, null]);

    // The school's grades, for the picker; the list answers the line too.
    expect((await expectStatus(admin('get', '/api/shop/settings'), 200)).body.data.grades).toEqual(['JK', 'SK', '1', '2', '3', '4', '5', '6', '7', '8']);
    await patchProduct(id, { grades: ['5'] });
    const listed = (await expectStatus(admin('get', '/api/shop/products'), 200)).body.data.products.find((x) => x.productId === id);
    expect(listed.limitLine).toBe('For Grade 5');
  });
});

describe('the same combination for two children', () => {
  it('stays two lines; stock and most per order count its total; the order takes the stock once', async () => {
    const { noor, zayd } = await family();
    const polo = await productWithSizes('Polo', [{ label: 'S', stockQty: 3 }, { label: 'M' }], { maxPerOrder: 4 });
    await openShop();
    const S = polo.size.S;

    // 2 + 2 of a size with 3 left: both lines say so, each with what it could be.
    let q = await lines([{ variantId: S, quantity: 2, studentId: noor }, { variantId: S, quantity: 2, studentId: zayd }]);
    expect(problems(q)).toEqual([['LIMITED', 'Only 3 left.', 1], ['LIMITED', 'Only 3 left.', 1]]);
    // 3 + 2 of M (not counted, at most 4 an order).
    q = await lines([{ variantId: polo.size.M, quantity: 3, studentId: noor }, { variantId: polo.size.M, quantity: 2, studentId: zayd }]);
    expect(problems(q)).toEqual([['LIMITED', 'You can order up to 4 of these.', 2], ['LIMITED', 'You can order up to 4 of these.', 1]]);
    // The same size twice for the same child is one line.
    q = await lines([{ variantId: S, quantity: 1, studentId: noor }, { variantId: S, quantity: 1, studentId: noor }]);
    expect(q.lines.map((l) => [l.quantity, l.studentName])).toEqual([[2, 'Noor Haddad']]);

    q = await lines([{ variantId: S, quantity: 2, studentId: noor }, { variantId: S, quantity: 1, studentId: zayd }]);
    expect(q.lines.map((l) => [l.sizeLabel, l.quantity, l.studentId, l.studentName, l.maxQuantity, l.problem])).toEqual([
      ['S', 2, noor, 'Noor Haddad', 2, null], ['S', 1, zayd, 'Zayd Haddad', 1, null],
    ]);
    const o = await parentOrdered([{ variantId: S, quantity: 2, studentId: noor }, { variantId: S, quantity: 1, studentId: zayd }]);
    expect(await orderLines(o.order_id)).toEqual([
      { variant_label: 'S', quantity: 2, student_id: noor, student_name: 'Noor Haddad' },
      { variant_label: 'S', quantity: 1, student_id: zayd, student_name: 'Zayd Haddad' },
    ]);
    expect((await pool().query('SELECT delta, resulting_qty FROM shop_stock_movements WHERE order_id = $1', [o.order_id])).rows).toEqual([{ delta: -3, resulting_qty: 0 }]);
    // Two children: the charge is for no one child.
    expect((await pool().query('SELECT student_id FROM charges WHERE shop_order_id = $1', [o.order_id])).rows[0].student_id).toBeNull();
  });

  it('a parent with one child: a line without a child is hers, and joins her line', async () => {
    const ids = await seedFamily(['Mina Saleh']);
    const cap = await simpleProduct('Cap');
    await openShop();
    const q = await lines([{ variantId: cap.variantId, quantity: 1 }, { variantId: cap.variantId, quantity: 2, studentId: ids['Mina Saleh'] }]);
    expect(q.lines.map((l) => [l.quantity, l.studentId, l.studentName])).toEqual([[3, ids['Mina Saleh'], 'Mina Saleh']]);
  });

  it('a child who isn’t hers: the quote says to choose, the order refuses', async () => {
    await family();
    const stranger = await addStudent('Someone Else', '5');
    const cap = await simpleProduct('Cap');
    await openShop();
    const q = await lines([{ variantId: cap.variantId, quantity: 1, studentId: stranger }]);
    expect(problems(q)).toEqual([['CHOOSE_CHILD', 'Say who this is for.', undefined]]);
    expect(q.lines[0]).toMatchObject({ studentId: stranger, studentName: null });
    const res = await order(orderBody({ items: [{ variantId: cap.variantId, quantity: 1, studentId: stranger }], expectedTotalCents: 1500 }), parentToken());
    expect([res.status, res.body.message]).toEqual([403, "That child isn't linked to your account at this school."]);
  });
});

describe('a product for certain grades', () => {
  it('needs a signed-in parent and a child in one of its grades', async () => {
    const { noor, zayd } = await family();
    const kit = await simpleProduct('Reading kit', { grades: ['1', '2', '3'] });
    await openShop();
    const guestShop = (await expectStatus(shopGet(), 200)).body.data.products[0];
    expect([guestShop.blocked, guestShop.grades, guestShop.limitLine]).toEqual(['sign_in', ['1', '2', '3'], 'For Grades 1 to 3']);
    expect((await expectStatus(shopGet(parentToken()), 200)).body.data.products[0].blocked).toBeNull();
    const guest = (await expectStatus(quote([{ variantId: kit.variantId, quantity: 1 }]), 200)).body.data;
    expect(problems(guest)).toEqual([['SIGN_IN', 'Sign in to order this.', undefined]]);

    const q = await lines([
      { variantId: kit.variantId, quantity: 1, studentId: noor },
      { variantId: kit.variantId, quantity: 1, studentId: zayd },
      { variantId: kit.variantId, quantity: 1 },
    ]);
    expect(problems(q)).toEqual([
      ['NOT_FOR_GRADE', 'This is for Grades 1 to 3. Noor is in Grade 5.', undefined], null, ['CHOOSE_CHILD', 'Say who this is for.', undefined],
    ]);
    expect([q.canOrder, q.totalCents]).toEqual([false, 1500]);

    // Kindergarten grades said as they are.
    await patchProduct(kit.product.productId, { grades: ['JK', 'SK'] });
    expect(problems(await lines([{ variantId: kit.variantId, quantity: 1, studentId: zayd }]))).toEqual([
      ['NOT_FOR_GRADE', 'This is for JK and SK. Zayd is in Grade 2.', undefined],
    ]);
    await pool().query(`UPDATE students SET grade = 'JK' WHERE student_id = $1`, [noor]);
    await patchProduct(kit.product.productId, { grades: ['2'] });
    expect(problems(await lines([{ variantId: kit.variantId, quantity: 1, studentId: noor }]))).toEqual([
      ['NOT_FOR_GRADE', 'This is for Grade 2. Noor is in JK.', undefined],
    ]);

    // The order: Noor's refused with the fresh quote, Zayd's taken; a guest's refused.
    const wrong = await order(orderBody({ items: [{ variantId: kit.variantId, quantity: 1, studentId: noor }], expectedTotalCents: 1500 }), parentToken());
    expect([wrong.status, wrong.body.code, wrong.body.data.quote.lines[0].problem.code]).toEqual([409, 'CART_CHANGED', 'NOT_FOR_GRADE']);
    const right = await parentOrdered([{ variantId: kit.variantId, quantity: 1, studentId: zayd }]);
    expect((await orderLines(right.order_id)).map((l) => l.student_name)).toEqual(['Zayd Haddad']);
    const asGuest = await order(orderBody({ items: [{ variantId: kit.variantId, quantity: 1 }], expectedTotalCents: 1500 }));
    expect([asGuest.status, asGuest.body.code]).toEqual([409, 'CART_CHANGED']);
  });
});

describe('at most N per student', () => {
  it('counts what she already has of any of its combinations, says what is left, and forgets cancelled orders and last school year', async () => {
    const { noor, zayd } = await family();
    const polo = await productWithSizes('Polo', [{ label: 'S' }, { label: 'M' }], { limitQty: 2, limitPer: 'student' });
    await openShop();
    // Last school year ended 100 days ago; this one started the day after.
    await pool().query(`UPDATE school_years SET start_date = current_date - 100, end_date = current_date + 200 WHERE school = $1 AND is_active`, [SCHOOL]);
    await pool().query(
      `INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active)
       SELECT school_code, school_id, '2019-2020', current_date - 465, current_date - 101, false FROM schools WHERE school_code = $1`,
      [SCHOOL],
    );
    const { S, M } = polo.size;

    // Nothing yet: asking 3 says the limit.
    expect(problems(await lines([{ variantId: S, quantity: 3, studentId: noor }]))).toEqual([['LIMIT_REACHED', 'You can order 2 per student.', 2]]);
    const first = await parentOrdered([{ variantId: S, quantity: 1, studentId: noor }]);
    // One had: one more, of either combination.
    expect(problems(await lines([{ variantId: M, quantity: 2, studentId: noor }]))).toEqual([['LIMIT_REACHED', 'Only 1 more for Noor.', 1]]);
    let q = await lines([{ variantId: S, quantity: 1, studentId: noor }, { variantId: M, quantity: 1, studentId: noor }]);
    expect(problems(q)).toEqual([['LIMIT_REACHED', 'Only 1 more for Noor.', undefined], ['LIMIT_REACHED', 'Only 1 more for Noor.', undefined]]);
    expect(q.lines.map((l) => l.maxQuantity)).toEqual([0, 0]);
    // Zayd has his own.
    expect(problems(await lines([{ variantId: S, quantity: 2, studentId: zayd }]))).toEqual([null]);

    const second = await parentOrdered([{ variantId: M, quantity: 1, studentId: noor }]);
    q = await lines([{ variantId: S, quantity: 1, studentId: noor }]);
    expect(problems(q)).toEqual([['LIMIT_REACHED', 'You can order 2 per student. Noor already has 2.', undefined]]);
    const refused = await parentOrder([{ variantId: S, quantity: 1, studentId: noor }]);
    expect(refused.status).toBe(409); // the quote's total is 0, so the order is refused whatever it sends

    // A cancelled order doesn't count.
    await expectStatus(orderReq('post', second.order_id, '/cancel').send({}), 200);
    expect(problems(await lines([{ variantId: S, quantity: 1, studentId: noor }]))).toEqual([null]);
    // Nor one placed last school year.
    await pool().query(`UPDATE shop_orders SET created_at = now() - interval '120 days' WHERE order_id = $1`, [first.order_id]);
    expect(problems(await lines([{ variantId: S, quantity: 2, studentId: noor }]))).toEqual([null]);
    // One the office made for her at the counter does.
    const priced = await counterQuote([{ variantId: S, quantity: 2, studentId: noor }]);
    await expectStatus(admin('post', '/api/shop/orders').send(counterBody({ items: [{ variantId: S, quantity: 2, studentId: noor }], expectedTotalCents: priced.totalCents })), 201);
    expect(problems(await lines([{ variantId: M, quantity: 1, studentId: noor }]))).toEqual([['LIMIT_REACHED', 'You can order 2 per student. Noor already has 2.', undefined]]);
  });

  it('two orders at once for the same child: one is placed, the other told', async () => {
    const { noor } = await family();
    const cap = await simpleProduct('Cap', { limitQty: 1, limitPer: 'student' });
    await openShop();
    const items = [{ variantId: cap.variantId, quantity: 1, studentId: noor }];
    const priced = await lines(items);
    const body = () => orderBody({
      items, expectedTotalCents: priced.totalCents, buyer: { name: 'Sara Khan', email: 'sara.khan@example.com' }, student: undefined,
    });
    const all = await Promise.all([1, 2, 3].map(() => order(body(), parentToken())));
    const won = all.filter((r) => r.status === 201);
    const lost = all.filter((r) => r.status === 409);
    expect([won.length, lost.length]).toEqual([1, 2]);
    for (const r of lost) {
      expect([r.body.code, r.body.data.quote.lines[0].problem.code]).toEqual(['CART_CHANGED', 'LIMIT_REACHED']);
    }
    expect((await pool().query('SELECT count(*)::int AS n FROM shop_orders')).rows[0].n).toBe(1);
  });
});

describe('at most N per family', () => {
  it('counts across the children, and what another parent of theirs ordered', async () => {
    const { noor, zayd } = await family();
    const tickets = await simpleProduct('Gala ticket', { limitQty: 2, limitPer: 'family' });
    await openShop();
    const v = tickets.variantId;
    let q = await lines([{ variantId: v, quantity: 1, studentId: noor }, { variantId: v, quantity: 2, studentId: zayd }]);
    expect(problems(q)).toEqual([['LIMIT_REACHED', 'Your family can order 2 of these.', undefined], ['LIMIT_REACHED', 'Your family can order 2 of these.', 1]]);
    expect(problems(await lines([{ variantId: v, quantity: 1 }]))).toEqual([['CHOOSE_CHILD', 'Say who this is for.', undefined]]);

    await parentOrdered([{ variantId: v, quantity: 1, studentId: noor }]);
    q = await lines([{ variantId: v, quantity: 2, studentId: zayd }]);
    expect(problems(q)).toEqual([['LIMIT_REACHED', 'Only 1 more for your family.', 1]]);

    // Zayd's father orders one for him: the family has its 2.
    await otherParent([zayd]);
    await parentOrdered([{ variantId: v, quantity: 1, studentId: zayd }], otherParentToken());
    expect(problems(await lines([{ variantId: v, quantity: 1, studentId: noor }]))).toEqual([
      ['LIMIT_REACHED', 'Your family can order 2 of these. You already have 2.', undefined],
    ]);
  });

  it('two orders at once for the same family (one for each child): one is placed', async () => {
    const { noor, zayd } = await family();
    const tickets = await simpleProduct('Gala ticket', { limitQty: 1, limitPer: 'family' });
    await openShop();
    const make = (studentId) => order(orderBody({
      items: [{ variantId: tickets.variantId, quantity: 1, studentId }], expectedTotalCents: 1500, buyer: { name: 'Sara Khan', email: 'sara.khan@example.com' }, student: undefined,
    }), parentToken());
    const all = await Promise.all([make(noor), make(zayd), make(noor), make(zayd)]);
    expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(all.filter((r) => r.status === 409).every((r) => r.body.code === 'CART_CHANGED')).toBe(true);
  });
});

describe('the counter', () => {
  it('ignores grades and limits, and takes the same size for two students as two lines', async () => {
    const { noor, zayd } = await family();
    const kit = await simpleProduct('Reading kit', { grades: ['1'], limitQty: 1, limitPer: 'student' });
    const polo = await productWithSizes('Polo', [{ label: 'S', stockQty: 3 }]);
    const items = [
      { variantId: kit.variantId, quantity: 3, studentId: noor },
      { variantId: polo.size.S, quantity: 2, studentId: noor },
      { variantId: polo.size.S, quantity: 2, studentId: zayd },
    ];
    const q = await counterQuote(items);
    expect(q.lines.map((l) => [l.name, l.quantity, l.studentName, l.problem && [l.problem.code, l.problem.message, l.problem.availableQuantity]])).toEqual([
      ['Reading kit', 3, 'Noor Haddad', null], ['Polo', 2, 'Noor Haddad', ['LIMITED', 'Only 3 left.', 1]], ['Polo', 2, 'Zayd Haddad', ['LIMITED', 'Only 3 left.', 1]],
    ]);
    const fine = [items[0], { ...items[1], quantity: 1 }, items[2]];
    const priced = await counterQuote(fine);
    const d = (await expectStatus(admin('post', '/api/shop/orders').send(counterBody({ items: fine, expectedTotalCents: priced.totalCents })), 201)).body.data;
    expect(d.lines.map((l) => [l.name, l.quantity, l.studentName])).toEqual([['Reading kit', 3, 'Noor Haddad'], ['Polo', 1, 'Noor Haddad'], ['Polo', 2, 'Zayd Haddad']]);
    // It is shown the limits, to say no itself.
    const p = (await expectStatus(admin('get', `/api/shop/products/${kit.product.productId}`), 200)).body.data;
    expect(p.limitLine).toBe('For Grade 1 · 1 per student');
  });
});

describe('the order checks again in its own transaction', () => {
  it('an order placed between the family’s quote and theirs is counted', async () => {
    const { noor } = await family();
    const cap = await simpleProduct('Cap', { limitQty: 1, limitPer: 'student' });
    await openShop();
    const items = [{ variantId: cap.variantId, quantity: 1, studentId: noor }];
    const priced = await lines(items);
    await otherParent([noor]);
    await parentOrdered(items, otherParentToken());
    const res = await order(orderBody({
      items, expectedTotalCents: priced.totalCents, buyer: { name: 'Sara Khan', email: 'sara.khan@example.com' }, student: undefined,
    }), parentToken());
    expect([res.status, res.body.code, res.body.data.quote.lines[0].problem.message]).toEqual([409, 'CART_CHANGED', 'You can order 1 per student. Noor already has one.']);
    // Without a limit the same order goes through (nothing else stops it).
    await patchProduct(cap.product.productId, { limitQty: null, limitPer: null });
    await placed(items, { buyer: { name: 'Sara Khan', email: 'sara.khan@example.com' }, student: undefined }, parentToken());
  });
});
