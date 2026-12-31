// A stand-in for Stripe's REST API, for tests of schools paying SchoolMule: it
// takes the place of fetch, so the real client (services/billing/stripe.js)
// runs, and nothing leaves this machine. It keeps customers, cards,
// subscriptions, prices, forms and invoices, and answers the few calls the client
// makes the way Stripe's sandbox did when it was asked the same (version
// 2026-12-16.endive, 30 December 2026). Its amounts are simpler than Stripe's:
// they follow from the date they are worked out for, which is what matters here.
const { sign } = require('../../services/payments/webhookSignature');
const { STANDARD_PRICES } = require('../../services/billing/rules');

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);

/** a[0][b]=1&a[0][c]=2 -> { a: { 0: { b: '1', c: '2' } } } */
function decode(text) {
  const out = {};
  for (const [name, value] of new URLSearchParams(text)) {
    const path = name.split(/\[|\]\[|\]/).filter((p) => p !== '');
    path.slice(0, -1).reduce((at, key) => (at[key] ??= {}), out)[path.at(-1)] = value;
  }
  return out;
}

class Refusal extends Error {
  constructor(status, error) { super('refused'); this.answer = { status, body: { error } }; }
}
const missing = (param) => new Refusal(param === 'id' ? 404 : 400, { type: 'invalid_request_error', code: 'resource_missing', param, message: 'No such thing: secret-words' });

function fakeBillingStripe() {
  const state = { customers: new Map(), cards: new Map(), subscriptions: new Map(), prices: new Map(), products: new Map(), sessions: new Map(), schedules: new Map(), calls: [], idempotent: new Map() };
  let n = 0;
  const id = (prefix) => `${prefix}_test${(n += 1)}`;
  /** Set to change or delay answers: (method, path, params) => undefined, a promise, or a function to run once the answer is made. May throw: `refusal`, or anything else for no answer. */
  let before = null;
  const usable = (key) => state.customers.has(key) && !state.customers.get(key).deleted;
  /** Has somebody filled in the account's own tax settings? */
  let taxReady = true;
  let slowBank = false;
  const TAX = 0.13;

  const customerAs = (key) => {
    const c = state.customers.get(key);
    return c && { ...c, invoice_settings: { default_payment_method: state.cards.get(c.invoice_settings?.default_payment_method) ?? null } };
  };
  const cardOf = (s) => state.cards.get(s.default_payment_method) ?? state.cards.get(state.customers.get(s.customer)?.invoice_settings?.default_payment_method) ?? null;
  const priceIn = (item) => (item.price ? state.prices.get(item.price) : {
    id: id('price'), lookup_key: null, metadata: {}, currency: item.price_data.currency, unit_amount: Number(item.price_data.unit_amount),
    recurring: { interval: item.price_data.recurring.interval, interval_count: 1 },
  });
  const lengthOf = (price) => (price.recurring.interval === 'year' ? 365 : 30) * DAY;

  /** A subscription's invoices, the newest first, whole. */
  const invoicesOf = (s) => [s.latest_invoice, ...(s.older ?? [])].filter(Boolean).map((i) => {
    const free = s.trial_end && i.billing_reason === 'subscription_create';
    const total = i.total ?? (free ? 0 : s.items.data[0].price.unit_amount);
    const due = i.amount_due ?? Math.max(0, total);
    return {
      number: `TEST-${i.id}`, created: s.created, invoice_pdf: `https://pay.stripe.test/${i.id}/pdf`, hosted_invoice_url: `https://invoice.stripe.test/${i.id}`, due_date: null,
      payments: { data: i.status === 'paid' && due ? [{ status: 'paid', payment: { type: 'payment_intent', payment_intent: `pi_${i.id}` } }] : [] },
      ...i, total, amount_due: due, amount_paid: i.status === 'paid' ? due : 0, amount_remaining: i.status === 'paid' ? 0 : due, customer: s.customer, parent: { type: 'subscription_details', subscription_details: { subscription: s.id } },
    };
  });
  const allInvoices = () => [...state.subscriptions.values()].flatMap(invoicesOf);

  /** What moving a subscription's line to another price comes to at a second. */
  function quote(s, item, date, taxed) {
    const line = s.items.data[0];
    const price = item?.price || item?.price_data ? priceIn(item) : line.price;
    const tax = (amount) => (taxed ? Math.round(amount * TAX) : 0);
    const balance = state.customers.get(s.customer).balance ?? 0;
    if (s.status === 'trialing') return { price, lines: [[`Free trial for 1 x ${price.lookup_key}`, 0]], tax: 0, total: 0, due: 0, start: balance, ending: balance, end: line.current_period_end };
    const start = line.current_period_start;
    const newEnd = price.recurring.interval === line.price.recurring.interval ? line.current_period_end : start + lengthOf(price);
    const left = (end) => (end - date) / (end - start);
    const lines = [['Unused time', -Math.round(line.price.unit_amount * left(line.current_period_end))], ['Remaining time', Math.round(price.unit_amount * left(newEnd))]];
    // Each change made earlier in the period leaves its own lines, of nothing.
    if (s.changed) lines.push(['Unused time on the plan before', 0]);
    const sum = lines[0][1] + lines[1][1];
    const total = sum + tax(sum);
    return { price, lines, tax: tax(sum), total, due: Math.max(0, total + balance), start: balance, ending: Math.min(0, total + balance), end: newEnd };
  }
  // ── Schedules: a subscription and the prices it will have ──
  /** The same day and hour a month on. */
  const monthAfter = (at) => { const d = new Date(at * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours()) / 1000; };
  const badRequest = (message) => new Refusal(400, { type: 'invalid_request_error', message });
  function readPhases(list, start) {
    const phases = Object.values(list);
    if (phases.length > 10) throw badRequest('The maximum number of phases is 10.');
    let at = start;
    return phases.map((p) => {
      const item = p.items[0];
      const price = priceIn(item);
      state.prices.set(price.id, price);
      const phase = { start_date: at, end_date: p.end_date ? Number(p.end_date) : monthAfter(at), items: [{ price: price.id, quantity: 1 }], proration_behavior: p.proration_behavior ?? 'create_prorations', metadata: p.metadata ?? {}, default_payment_method: p.default_payment_method ?? null, discounts: [] };
      if (phase.end_date <= at) throw badRequest('A phase ends before it starts');
      at = phase.end_date;
      return phase;
    });
  }
  const scheduleAs = (s) => ({ ...s, phases: s.phases.map((p) => ({ ...p, items: p.items.map((i) => ({ ...i, price: state.prices.get(i.price) })) })) });
  /** An invoice for a month of a schedule's subscription. */
  function monthInvoice(s, start, fields) {
    const { price } = s.items.data[0];
    const total = price.unit_amount + (s.automatic_tax?.enabled ? Math.round(price.unit_amount * TAX) : 0);
    return { id: id('in'), created: now(), total, amount_due: total, lines: { data: [{ description: '1 x SchoolMule Custom plan', amount: price.unit_amount, period: { start, end: monthAfter(start) } }] }, ...fields, status: total === 0 ? 'paid' : fields.status };
  }

  // A bank that wants a payment approved is a 402 as well, with a code of its own and no decline code.
  const refusedCard = (card, what) => new Refusal(402, card.fails === 'wants_approval' ? { type: 'card_error', code: `${what}_payment_intent_requires_action`, message: 'secret-words' } : { type: 'card_error', code: 'card_declined', decline_code: card.fails === true ? 'generic_decline' : card.fails, message: 'Your card was declined. secret-words' });
  const badAddress = () => new Refusal(400, { type: 'invalid_request_error', code: 'customer_tax_location_invalid', message: 'secret-words' });

  const routes = [
    ['POST', /^\/v1\/customers$/, (_m, p) => {
      const c = { id: id('cus'), object: 'customer', name: p.name, email: p.email, metadata: p.metadata ?? {} };
      state.customers.set(c.id, c);
      return c;
    }],
    // A deleted customer is still answered; one of another account or mode is not known.
    ['GET', /^\/v1\/customers\/(\w+)$/, ([, key]) => { if (!state.customers.has(key)) throw missing('id'); return state.customers.get(key).deleted ? state.customers.get(key) : customerAs(key); }],
    ['POST', /^\/v1\/customers\/(\w+)$/, ([, key], { tax, ...p }) => {
      if (!usable(key)) throw missing('id');
      if (tax?.validate_location && p.address?.state === 'ZZ') throw badAddress();
      return Object.assign(state.customers.get(key), p);
    }],
    ['GET', /^\/v1\/subscriptions$/, (_m, p) => {
      if (!usable(p.customer)) throw missing('customer');
      return { data: [...state.subscriptions.values()].filter((s) => s.customer === p.customer && (p.status === 'all' || !['canceled', 'incomplete_expired'].includes(s.status))) };
    }],
    ['POST', /^\/v1\/subscription_schedules$/, (_m, p) => {
      if (p.from_subscription) {
        const s = state.subscriptions.get(p.from_subscription);
        if (!s) throw missing('from_subscription');
        if (s.schedule) throw badRequest('You cannot migrate a subscription that is already attached to a schedule');
        const { price, current_period_start: start, current_period_end: end } = s.items.data[0];
        state.prices.set(price.id, price);
        const taken = { id: id('sub_sched'), object: 'subscription_schedule', status: 'active', customer: s.customer, subscription: s.id, end_behavior: 'release', current_phase: { start_date: start, end_date: end }, phases: [{ start_date: start, end_date: end, items: [{ price: price.id, quantity: 1 }], proration_behavior: 'create_prorations' }] };
        state.schedules.set(taken.id, taken);
        s.schedule = taken.id;
        return scheduleAs(taken);
      }
      if (!usable(p.customer)) throw missing('customer');
      const taxed = p.default_settings?.automatic_tax?.enabled === 'true';
      if (taxed && !state.customers.get(p.customer).address) throw badAddress();
      const start = Number(p.start_date);
      if (start > now()) throw new Error('The stand-in starts a schedule at once');
      const phases = readPhases(p.phases, start);
      if (phases.some((x) => x.end_date <= now())) throw badRequest('You can not create a subscription schedule with `phases` that already ended.');
      const [first] = phases;
      const price = state.prices.get(first.items[0].price);
      const s = stripe.addSubscription(p.customer, { price, metadata: { ...first.metadata }, automatic_tax: { enabled: taxed }, default_payment_method: p.default_settings?.default_payment_method ?? null });
      Object.assign(s.items.data[0], { current_period_start: start, current_period_end: monthAfter(start) });
      // Begun in the past, the month is charged only when its phase asks for prorations.
      s.latest_invoice = first.proration_behavior === 'none' ? null : monthInvoice(s, start, { status: 'draft', billing_reason: 'subscription_create' });
      const made = { id: id('sub_sched'), object: 'subscription_schedule', status: 'active', customer: p.customer, subscription: s.id, metadata: p.metadata, end_behavior: p.end_behavior, current_phase: { start_date: first.start_date, end_date: first.end_date }, phases, default_settings: { default_payment_method: s.default_payment_method, automatic_tax: { enabled: taxed } } };
      state.schedules.set(made.id, made);
      s.schedule = made.id;
      return made;
    }],
    ['GET', /^\/v1\/subscription_schedules\/(\w+)$/, ([, key]) => { if (!state.schedules.has(key)) throw missing('id'); return scheduleAs(state.schedules.get(key)); }],
    ['POST', /^\/v1\/subscription_schedules\/(\w+)$/, ([, key], p) => {
      const schedule = state.schedules.get(key);
      if (schedule?.status !== 'active') throw missing('id');
      const s = state.subscriptions.get(schedule.subscription);
      if (p.default_settings?.default_payment_method) {
        schedule.default_settings.default_payment_method = p.default_settings.default_payment_method;
        s.default_payment_method = p.default_settings.default_payment_method;
      }
      if (!p.phases) return schedule;
      const phases = readPhases(p.phases, Number(p.phases[0].start_date));
      if (phases[0].start_date !== schedule.current_phase.start_date) throw badRequest('The current phase has to be there, from its own start');
      if (state.prices.get(phases[0].items[0].price).id !== s.items.data[0].price.id) throw new Error('The month that is going on was given another price');
      schedule.phases = [...schedule.phases.filter((x) => x.end_date <= phases[0].start_date), ...phases];
      schedule.current_phase.end_date = phases[0].end_date;
      // Its subscription is what the phase says, and nothing somebody added to it.
      s.items.data = [{ ...s.items.data[0], quantity: 1 }];
      s.discounts = [];
      return schedule;
    }],
    ['GET', /^\/v1\/subscriptions\/(\w+)$/, ([, key]) => {
      const s = state.subscriptions.get(key);
      if (!s) throw missing('id');
      const customer = state.customers.get(s.customer)?.deleted ? state.customers.get(s.customer) : customerAs(s.customer);
      return { ...s, customer, default_payment_method: state.cards.get(s.default_payment_method) ?? null };
    }],
    ['POST', /^\/v1\/subscriptions\/(\w+)$/, ([, key], p) => {
      const s = state.subscriptions.get(key);
      if (!s || s.status === 'canceled') throw missing('id');
      const taxed = p.automatic_tax?.enabled === 'true' || Boolean(s.automatic_tax?.enabled);
      if (p.automatic_tax && !state.customers.get(s.customer).address) throw badAddress();
      if (p.items) {
        if (p.items[0].id !== s.items.data[0].id) throw missing('items[0][id]');
        if (p.proration_behavior !== 'always_invoice') throw new Error('The stand-in only invoices a change at once');
        const q = quote(s, p.items[0], Number(p.proration_date), taxed);
        const card = cardOf(s);
        if (q.due > 0 && (!card || card.fails)) throw p.payment_behavior === 'error_if_incomplete' ? refusedCard(card ?? { fails: true }, 'subscription') : new Error('The stand-in takes error_if_incomplete only');
        [s.latest_invoice, ...(s.older ?? [])].forEach((i) => Object.assign(i, { total: invoicesOf(s).find((x) => x.id === i.id).total })); // of the plan it was for
        s.older = [s.latest_invoice, ...(s.older ?? [])];
        s.latest_invoice = { id: id('in'), status: 'paid', billing_reason: 'subscription_update', total: q.total, amount_due: q.due, amount_paid: q.due, created: now() };
        state.customers.get(s.customer).balance = q.ending;
        s.changed = true;
        Object.assign(s.items.data[0], { price: q.price, current_period_end: q.end });
      }
      if (p.automatic_tax) s.automatic_tax = { enabled: taxed };
      if (p.default_payment_method) s.default_payment_method = p.default_payment_method;
      // Setting it sets the day too, and clearing it clears any day.
      if (p.cancel_at_period_end) { s.cancel_at_period_end = p.cancel_at_period_end === 'true'; s.cancel_at = s.cancel_at_period_end ? s.items.data[0].current_period_end : null; }
      if (p.cancel_at === '') s.cancel_at = null;
      return s;
    }],
    ['DELETE', /^\/v1\/subscriptions\/(\w+)$/, ([, key], p) => {
      const s = state.subscriptions.get(key);
      if (!s || s.status === 'canceled') throw missing('id');
      if (s.schedule) state.schedules.get(s.schedule).status = 'canceled';
      return Object.assign(s, { status: 'canceled', ended_at: now(), cancellation_details: { reason: 'cancellation_requested', comment: p.cancellation_details?.comment ?? null } });
    }],
    ['POST', /^\/v1\/invoices\/create_preview$/, (_m, p) => {
      if (!p.subscription) {
        if (!usable(p.customer)) throw missing('customer');
        const cents = Number(p.subscription_details.items[0].price_data.unit_amount);
        const placed = Boolean(state.customers.get(p.customer).address);
        const tax = placed ? Math.round(cents * TAX) : 0;
        return {
          id: `upcoming_${id('in')}`, object: 'invoice', subtotal: cents, total: cents + tax, automatic_tax: { enabled: true, status: placed ? 'complete' : 'requires_location_inputs' },
          total_taxes: placed ? [{ amount: tax, taxability_reason: 'standard_rated', tax_rate_details: { tax_rate: { display_name: 'HST' } } }, { amount: 0, taxability_reason: 'not_collecting', tax_rate_details: { tax_rate: { display_name: 'QST' } } }] : [],
        };
      }
      const s = state.subscriptions.get(p.subscription);
      if (!s || s.customer !== p.customer) throw missing('subscription');
      const taxed = p.automatic_tax?.enabled === 'true' || Boolean(s.automatic_tax?.enabled);
      const { items, proration_behavior: how, proration_date: date, trial_end: trialEnd } = p.subscription_details;
      const q = quote(s, items[0], Number(date ?? now()), taxed);
      const made = (lines, total, tax, start, periodEnd) => ({
        id: `upcoming_${id('in')}`, object: 'invoice', status: 'draft', billing_reason: 'upcoming', total, amount_due: Math.max(0, total + start), starting_balance: start, ending_balance: Math.min(0, total + start),
        total_taxes: [{ amount: tax }], period_end: periodEnd, lines: { data: lines.map(([description, amount]) => ({ description, amount })) },
        automatic_tax: { enabled: taxed, status: !taxed ? null : state.customers.get(s.customer).address ? 'complete' : 'requires_location_inputs' },
      });
      if (how === 'always_invoice') return made(q.lines, q.total, q.tax, q.start, now());
      const off = Number(s.discounts[0]?.source?.coupon?.percent_off ?? 0);
      const amount = Math.round(q.price.unit_amount * (1 - off / 100));
      const tax = taxed ? Math.round(amount * TAX) : 0;
      return made([[`1 x ${q.price.lookup_key}`, q.price.unit_amount]], amount + tax, tax, q.start, trialEnd === 'now' ? now() : q.end);
    }],
    ['GET', /^\/v1\/invoices$/, (_m, p) => {
      if (!usable(p.customer)) throw missing('customer');
      return { data: allInvoices().filter((i) => i.customer === p.customer && (!p.status || i.status === p.status) && (!p.subscription || i.parent.subscription_details.subscription === p.subscription)) };
    }],
    ['POST', /^\/v1\/invoices\/(\w+)\/pay$/, ([, key], p) => {
      const s = [...state.subscriptions.values()].find((x) => invoicesOf(x).some((i) => i.id === key));
      if (!s) throw missing('id');
      const invoice = [s.latest_invoice, ...(s.older ?? [])].find((i) => i.id === key);
      if (invoice.status === 'paid') throw new Refusal(400, { type: 'invalid_request_error', message: 'Invoice is already paid' });
      const card = p.payment_method ? state.cards.get(p.payment_method) : cardOf(s);
      if (!card || card.fails) throw refusedCard(card ?? { fails: true }, 'invoice');
      if (slowBank) return { ...invoicesOf(s).find((i) => i.id === key), attempted: true };
      Object.assign(invoice, { status: 'paid', amount_paid: invoicesOf(s).find((i) => i.id === key).amount_due });
      if (['past_due', 'unpaid'].includes(s.status) && !invoicesOf(s).some((i) => i.status === 'open')) s.status = 'active';
      return invoicesOf(s).find((i) => i.id === key);
    }],
    ['GET', /^\/v1\/charges$/, (_m, p) => ({
      data: allInvoices().filter((i) => i.customer === p.customer && i.status === 'paid' && i.amount_due).flatMap((i) => [
        { status: 'succeeded', amount: i.amount_due, payment_intent: `pi_${i.id}`, receipt_url: `https://pay.stripe.test/receipts/${i.id}` },
        { status: 'failed', amount: i.amount_due, payment_intent: `pi_${i.id}`, receipt_url: null },
      ]),
    })],
    ['GET', /^\/v1\/prices$/, (_m, p) => ({ data: [...state.prices.values()].filter((x) => x.active && Object.values(p.lookup_keys).includes(x.lookup_key)) })],
    ['POST', /^\/v1\/prices$/, (_m, p) => {
      const price = {
        id: id('price'), object: 'price', active: true, currency: p.currency, unit_amount: Number(p.unit_amount), lookup_key: p.lookup_key ?? null, product: p.product,
        metadata: p.metadata ?? {}, tax_behavior: p.tax_behavior, recurring: { interval: p.recurring.interval, interval_count: 1 },
      };
      state.prices.set(price.id, price);
      return price;
    }],
    ['GET', /^\/v1\/products\/(\w+)$/, ([, key]) => { if (!state.products.has(key)) throw missing('id'); return state.products.get(key); }],
    ['POST', /^\/v1\/products$/, (_m, p) => { const product = { active: true, ...p }; state.products.set(p.id, product); return product; }],
    ['GET', /^\/v1\/checkout\/sessions$/, (_m, p) => ({ data: [...state.sessions.values()].filter((s) => s.customer === p.customer && s.status === p.status).reverse() })],
    ['POST', /^\/v1\/checkout\/sessions$/, (_m, p) => {
      if (!usable(p.customer)) throw missing('customer');
      const refuse = (message) => new Refusal(400, { type: 'invalid_request_error', message });
      if (p.ui_mode !== 'embedded_page') throw new Error('Nobody is sent to a page of Stripe any more');
      if (p.success_url || p.cancel_url) throw refuse('`success_url` is not supported with `ui_mode: embedded_page`.');
      if (!p.return_url) throw refuse('return_url is required');
      if (p.automatic_tax?.enabled === 'true' && !taxReady) throw refuse('You must have a valid head office address to enable automatic tax calculation in test mode.');
      const s = { id: id('cs'), object: 'checkout.session', status: 'open', subscription: null, setup_intent: null, url: null, created: now(), ...p, expires_at: Number(p.expires_at ?? now() + DAY) };
      s.client_secret = `${s.id}_secret_test`;
      state.sessions.set(s.id, s);
      return s;
    }],
    ['POST', /^\/v1\/checkout\/sessions\/(\w+)\/expire$/, ([, key]) => {
      const s = state.sessions.get(key);
      if (s?.status !== 'open') throw new Refusal(400, { type: 'invalid_request_error', message: 'Only open sessions can be expired' });
      return Object.assign(s, { status: 'expired', client_secret: null });
    }],
  ];

  async function fetch(url, init) {
    const { origin, pathname, search } = new URL(url);
    if (origin !== 'https://api.stripe.com') throw new Error(`Not a call to Stripe: ${origin}`);
    const params = decode(init.method === 'POST' ? init.body : search.slice(1));
    const key = init.headers['Idempotency-Key'];
    state.calls.push({ method: init.method, path: pathname, params, key });
    const answer = ({ status, body }) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    let once = null;
    try {
      once = before ? await before(init.method, pathname, params) : null;
    } catch (err) {
      if (err instanceof Refusal) return answer(err.answer); // anything else: nobody answers
      throw err;
    }
    if (key && state.idempotent.has(key)) return answer(state.idempotent.get(key));
    const route = routes.find(([method, re]) => method === init.method && re.test(pathname));
    if (!route) throw new Error(`The stand-in for Stripe has no ${init.method} ${pathname}`);
    let result;
    try {
      result = { status: 200, body: route[2](route[1].exec(pathname), params) };
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      result = err.answer;
    }
    result = structuredClone(result);
    if (key) state.idempotent.set(key, result);
    if (typeof once === 'function') await once();
    return answer(result);
  }

  const stripe = {
    ...state,
    fetch,
    /** Before every answer from now on; null to stop. */
    intercept: (fn) => { before = fn; },
    called: (method, path) => state.calls.filter((c) => c.method === method && c.path === path),

    /** The six prices, as the sync script makes them. */
    addPrices() {
      for (const { lookupKey, plan, interval, cents } of STANDARD_PRICES) {
        const price = { id: id('price'), object: 'price', active: true, currency: 'cad', unit_amount: cents, lookup_key: lookupKey, metadata: { plan }, recurring: { interval, interval_count: 1 } };
        state.prices.set(price.id, price);
      }
    },
    addCustomer(school, fields = {}) {
      const c = { id: id('cus'), object: 'customer', metadata: { school }, ...fields };
      state.customers.set(c.id, c);
      return c.id;
    },
    /** As in the Dashboard: gone for every use, its subscriptions ended, and still there to be read. */
    deleteCustomer(key) {
      state.customers.set(key, { id: key, object: 'customer', deleted: true });
      for (const s of state.subscriptions.values()) if (s.customer === key && s.status !== 'canceled') Object.assign(s, { status: 'canceled', ended_at: now() });
    },
    /** From now on the key is another account's: it has never heard of anything here. */
    taxReady(is) { taxReady = is; },
    /** Every payment is taken and not yet through. */
    slowBank(is) { slowBank = is; },
    /** An answer of Stripe's that is a refusal, for `intercept` to throw. */
    refusal: (status, error) => new Refusal(status, { type: 'invalid_request_error', message: 'secret-words', ...error }),
    /** A card of a customer's. `fails`: every charge is refused; a word of Stripe's says why. */
    addCard(customer, { brand = 'visa', last4 = '4242', fails = false } = {}) {
      const card = { id: id('pm'), object: 'payment_method', type: 'card', customer, fails, card: { brand, last4, exp_month: 12, exp_year: 2030 } };
      state.cards.set(card.id, card);
      return card.id;
    },
    wrongAccount() { state.customers.clear(); state.subscriptions.clear(); state.sessions.clear(); state.idempotent.clear(); },
    addSubscription(customer, { school, plan = 'small', interval = 'month', status = 'active', days = 30, invoice = 'paid', reason = 'subscription_create', price, ...fields } = {}) {
      const s = {
        id: id('sub'), object: 'subscription', status, customer, metadata: school ? { school } : {}, created: now(), cancel_at_period_end: false, cancel_at: null, ended_at: null, trial_end: null, pause_collection: null,
        latest_invoice: { id: id('in'), status: invoice, billing_reason: reason },
        discounts: [], default_payment_method: stripe.addCard(customer),
        items: { data: [{
          id: id('si'),
          current_period_start: now() - (30 - Math.min(days, 30)) * DAY, current_period_end: now() + days * DAY, quantity: 1,
          price: price ?? [...state.prices.values()].find((x) => x.lookup_key === `schoolmule_${plan}_${interval}`),
        }] },
        ...fields,
      };
      state.subscriptions.set(s.id, s);
      return s;
    },
    /** What a person does in the form on our page: types a card in and pays. `clientSecret`: what the page shows it with. -> the new subscription */
    pay(clientSecret) {
      const session = [...state.sessions.values()].find((s) => s.client_secret === clientSecret);
      if (session?.status !== 'open' || session.mode !== 'subscription') throw new Error('This payment form is closed');
      const price = priceIn(session.line_items[0]);
      const sub = stripe.addSubscription(session.customer, { price, days: price.recurring.interval === 'year' ? 365 : 30 });
      if (session.automatic_tax) {
        sub.automatic_tax = { enabled: true };
        state.customers.get(session.customer).address ??= { line1: '5 Sample Road', line2: null, city: 'Ottawa', state: 'ON', postal_code: 'K1A 0B1', country: 'CA' };
      }
      const trialEnd = Number(session.subscription_data.trial_end) || null;
      if (trialEnd) {
        // As the reference says: refused when it is less than 48 hours off.
        if (trialEnd < now() + 48 * 3600) throw new Error('trial_end has to be at least 48 hours in the future');
        Object.assign(sub, { status: 'trialing', trial_end: trialEnd });
        Object.assign(sub.items.data[0], { current_period_start: now(), current_period_end: trialEnd });
      }
      sub.metadata = { ...session.subscription_data.metadata };
      Object.assign(session, { status: 'complete', subscription: sub.id, client_secret: null });
      return sub;
    },
    /** Stripe takes the money for a draft invoice about an hour later, or tries to. */
    take(sub, paid = true) {
      if (sub.latest_invoice?.status === 'draft') Object.assign(sub.latest_invoice, { status: paid ? 'paid' : 'open' });
      sub.status = paid ? 'active' : 'past_due';
      return sub;
    },
    /** The 1st of the next month: the price its schedule has for it, an invoice, and the money taken or refused. */
    nextMonth(sub, { paid = true } = {}) {
      const item = sub.items.data[0];
      const start = item.current_period_end;
      const schedule = state.schedules.get(sub.schedule);
      const phase = schedule?.phases.find((p) => start >= p.start_date && start < p.end_date);
      if (phase) Object.assign(item, { price: state.prices.get(phase.items[0].price) });
      if (phase) schedule.current_phase = { start_date: phase.start_date, end_date: phase.end_date };
      // What a phase is entered with: its own card, or the schedule's.
      if (phase) sub.default_payment_method = phase.default_payment_method ?? schedule.default_settings.default_payment_method;
      if (schedule && !phase) { Object.assign(schedule, { status: 'released', subscription: null }); sub.schedule = null; }
      sub.older = [sub.latest_invoice, ...(sub.older ?? [])].filter(Boolean);
      Object.assign(item, { current_period_start: start, current_period_end: monthAfter(start) });
      sub.latest_invoice = monthInvoice(sub, start, { status: paid ? 'paid' : 'open', billing_reason: 'subscription_cycle', created: start, card: cardOf(sub)?.card.last4 });
      if (!paid && sub.latest_invoice.total) sub.status = 'past_due';
      return sub;
    },
    /** Stripe has tried often enough: it ends the subscription. */
    giveUp(sub) {
      if (sub.schedule) state.schedules.get(sub.schedule).status = 'canceled';
      return Object.assign(sub, { status: 'canceled', ended_at: now(), cancellation_details: { reason: 'payment_failed', comment: null } });
    },
    /** ... or types in another card. -> the finished form, as Stripe's event has it */
    saveCard(clientSecret, card) {
      const session = [...state.sessions.values()].find((s) => s.client_secret === clientSecret);
      if (session?.status !== 'open' || session.mode !== 'setup') throw new Error('This card form is closed');
      if (session.billing_address_collection === 'required' && session.customer_update?.address === 'auto') {
        state.customers.get(session.customer).address ??= { line1: '5 Sample Road', line2: null, city: 'Ottawa', state: 'ON', postal_code: 'K1A 0B1', country: 'CA' };
      }
      return Object.assign(session, {
        status: 'complete', client_secret: null,
        setup_intent: { id: id('seti'), status: 'succeeded', customer: session.customer, payment_method: stripe.addCard(session.customer, card), created: session.created },
      });
    },
  };
  return stripe;
}

/** A trial ends: Stripe makes the first invoice, and tries the card about an hour later (`charge`). */
function endTrial(sub) {
  Object.assign(sub, { status: 'active', latest_invoice: { id: `in_${sub.id}_1`, status: 'draft', billing_reason: 'subscription_cycle' } });
  const item = sub.items.data[0];
  Object.assign(item, { current_period_start: item.current_period_end, current_period_end: item.current_period_end + (item.price.recurring.interval === 'year' ? 365 : 30) * DAY });
}
function charge(sub, ok = true) {
  sub.latest_invoice.status = ok ? 'paid' : 'open';
  sub.status = ok ? 'active' : 'past_due';
}
/** Cancelled: at once, or by Stripe at the end of its period. */
const end = (sub, at = now()) => Object.assign(sub, { status: 'canceled', ended_at: at });

let seq = 0;
/** An event as Stripe would send it about `object`. */
const eventOf = (type, object, fields = {}) => ({
  id: `evt_test_${Date.now()}_${(seq += 1)}`, object: 'event', type, livemode: false, created: now(), data: { object: structuredClone(object) }, ...fields,
});
/** The bytes and the header Stripe would send. */
const signed = (event, secret, timestamp) => {
  const rawBody = typeof event === 'string' ? event : JSON.stringify(event);
  return { rawBody, header: sign({ rawBody, secret, ...(timestamp ? { timestamp } : {}) }) };
};

module.exports = { fakeBillingStripe, eventOf, signed, endTrial, charge, end };
