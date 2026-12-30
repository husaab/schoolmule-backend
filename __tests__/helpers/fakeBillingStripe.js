// A stand-in for Stripe's REST API, for tests of schools paying SchoolMule: it
// takes the place of fetch, so the real client (services/billing/stripe.js)
// runs, and nothing leaves this machine. It keeps customers, subscriptions,
// prices and payment pages, and answers the few calls the client makes the way
// the API reference says (version 2026-12-16.endive).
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
  const state = { customers: new Map(), subscriptions: new Map(), prices: new Map(), products: new Map(), sessions: new Map(), portals: [], calls: [], idempotent: new Map() };
  let n = 0;
  const id = (prefix) => `${prefix}_test${(n += 1)}`;
  /** Set to change or delay answers: (method, path, params) => undefined, a promise, or a function to run once the answer is made. May throw. */
  let before = null;
  const usable = (key) => state.customers.has(key) && !state.customers.get(key).deleted;

  const routes = [
    ['POST', /^\/v1\/customers$/, (_m, p) => {
      const c = { id: id('cus'), object: 'customer', name: p.name, email: p.email, metadata: p.metadata ?? {} };
      state.customers.set(c.id, c);
      return c;
    }],
    // A deleted customer is still answered; one of another account or mode is not known.
    ['GET', /^\/v1\/customers\/(\w+)$/, ([, key]) => { if (!state.customers.has(key)) throw missing('id'); return state.customers.get(key); }],
    ['GET', /^\/v1\/subscriptions$/, (_m, p) => {
      if (!usable(p.customer)) throw missing('customer');
      return { data: [...state.subscriptions.values()].filter((s) => s.customer === p.customer && !['canceled', 'incomplete_expired'].includes(s.status)) };
    }],
    ['GET', /^\/v1\/subscriptions\/(\w+)$/, ([, key]) => {
      const s = state.subscriptions.get(key);
      if (!s) throw missing('id');
      return { ...s, customer: state.customers.get(s.customer) };
    }],
    ['DELETE', /^\/v1\/subscriptions\/(\w+)$/, ([, key]) => {
      const s = state.subscriptions.get(key);
      if (!s || s.status === 'canceled') throw missing('id');
      return Object.assign(s, { status: 'canceled', ended_at: now(), cancellation_details: { reason: 'cancellation_requested' } });
    }],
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
      const s = { id: id('cs'), object: 'checkout.session', status: 'open', subscription: null, ...p, expires_at: Number(p.expires_at) };
      s.url = `https://checkout.stripe.test/${s.id}`;
      state.sessions.set(s.id, s);
      return s;
    }],
    ['POST', /^\/v1\/checkout\/sessions\/(\w+)\/expire$/, ([, key]) => {
      const s = state.sessions.get(key);
      if (s?.status !== 'open') throw new Refusal(400, { type: 'invalid_request_error', message: 'Only open sessions can be expired' });
      return Object.assign(s, { status: 'expired', url: null });
    }],
    ['POST', /^\/v1\/billing_portal\/sessions$/, (_m, p) => {
      if (!usable(p.customer)) throw missing('customer');
      const portal = { id: id('bps'), ...p, url: `https://billing.stripe.test/${p.customer}` };
      state.portals.push(portal);
      return portal;
    }],
  ];

  async function fetch(url, init) {
    const { origin, pathname, search } = new URL(url);
    if (origin !== 'https://api.stripe.com') throw new Error(`Not a call to Stripe: ${origin}`);
    const params = decode(init.method === 'POST' ? init.body : search.slice(1));
    const key = init.headers['Idempotency-Key'];
    state.calls.push({ method: init.method, path: pathname, params, key });
    const answer = ({ status, body }) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    const once = before ? await before(init.method, pathname, params) : null;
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
    wrongAccount() { state.customers.clear(); state.subscriptions.clear(); state.sessions.clear(); state.idempotent.clear(); },
    addSubscription(customer, { school, plan = 'small', interval = 'month', status = 'active', days = 30, invoice = 'paid', reason = 'subscription_create', price, ...fields } = {}) {
      const s = {
        id: id('sub'), object: 'subscription', status, customer, metadata: school ? { school } : {}, created: now(), cancel_at_period_end: false, cancel_at: null, ended_at: null, trial_end: null, pause_collection: null,
        latest_invoice: { id: id('in'), status: invoice, billing_reason: reason },
        discounts: [],
        items: { data: [{
          current_period_start: now() - (30 - Math.min(days, 30)) * DAY, current_period_end: now() + days * DAY, quantity: 1,
          price: price ?? [...state.prices.values()].find((x) => x.lookup_key === `schoolmule_${plan}_${interval}`),
        }] },
        ...fields,
      };
      state.subscriptions.set(s.id, s);
      return s;
    },
    /** What a person does on Stripe's page: pays. -> the new subscription */
    pay(url) {
      const session = [...state.sessions.values()].find((s) => s.url === url);
      if (session?.status !== 'open') throw new Error('This payment page is closed');
      const item = session.line_items[0];
      const price = item.price ? state.prices.get(item.price) : {
        id: id('price'), lookup_key: null, metadata: {}, currency: item.price_data.currency, unit_amount: Number(item.price_data.unit_amount),
        recurring: { interval: item.price_data.recurring.interval, interval_count: 1 },
      };
      const sub = stripe.addSubscription(session.customer, { price, days: price.recurring.interval === 'year' ? 365 : 30 });
      const trialEnd = Number(session.subscription_data.trial_end) || null;
      if (trialEnd) {
        // As the reference says: refused when it is less than 48 hours off.
        if (trialEnd < now() + 48 * 3600) throw new Error('trial_end has to be at least 48 hours in the future');
        Object.assign(sub, { status: 'trialing', trial_end: trialEnd });
        Object.assign(sub.items.data[0], { current_period_start: now(), current_period_end: trialEnd });
      }
      sub.metadata = { ...session.subscription_data.metadata };
      Object.assign(session, { status: 'complete', subscription: sub.id, url: null });
      return sub;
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
