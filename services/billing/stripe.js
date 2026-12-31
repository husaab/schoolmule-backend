// services/billing/stripe.js
//
// The few calls to Stripe that schools paying SchoolMule need, over its REST
// API. Its key is its own (BILLING_STRIPE_SECRET_KEY): services/payments, where
// families pay schools, uses another account's key and its own client.
//
// Read before changing it (December 2026, version 2026-12-16.endive):
//   https://docs.stripe.com/api/checkout/sessions/create
//   https://docs.stripe.com/api/subscriptions/object
//   https://docs.stripe.com/api/invoices/create_preview
//   https://docs.stripe.com/api/invoices/pay
//   https://docs.stripe.com/api/prices/list
//   https://docs.stripe.com/api/idempotent_requests

const { randomUUID } = require('crypto');

const BASE = 'https://api.stripe.com';
const API_VERSION = '2026-12-16.endive';
const TIMEOUT_MS = 15_000;

/**
 * What Stripe refused or didn't answer: its status and codes. Never its words or
 * body, which can quote what was sent.
 * `unsure`: a school's plan, card or money may have changed all the same. The
 * request that would change it got no proper answer, or another one of the same
 * client had gone through before.
 */
class StripeError extends Error {
  constructor(method, path, { status = null, code = null, type = null, param = null, declineCode = null, unsure = false } = {}) {
    super(`Stripe: ${method} ${path} failed (${[status, code ?? type].filter(Boolean).join(' ') || 'no answer'})`);
    this.name = 'StripeError';
    Object.assign(this, { status, code, type, param, declineCode, unsure });
  }
}

/** What should be an id of Stripe's isn't: no use asking again. */
class StripeIdError extends Error {
  constructor(prefix) {
    super(`Not a Stripe ${prefix} id`);
    this.name = 'StripeIdError';
  }
}

/**
 * Does Stripe say there is no such thing? It says the same when the key belongs
 * to another account, so on its own this never means that something is gone:
 * see findCustomer.
 */
const isMissing = (err) => err instanceof StripeError && ['resource_missing', 'livemode_mismatch'].includes(err.code);

const TAX_NOT_SET_UP = 'account_tax_not_set_up';
/**
 * Is it the account, or the key, that isn't set up for what was asked? No price or
 * product of ours in it, no address of our own office for the tax, or a key without
 * the right: nothing a school can do, and trying again changes nothing.
 */
const isNotSetUp = (err) => err instanceof StripeError && (
  [401, 403].includes(err.status) || err.code === TAX_NOT_SET_UP || (isMissing(err) && /price|product/.test(err.param ?? '')));

/** Stripe's code; or ours for the one refusal that has none and is told apart only by its words. */
const codeOf = (error) => error?.code ?? (/head office/i.test(error?.message ?? '') ? TAX_NOT_SET_UP : undefined);

/**
 * Stripe has never had the customer a school is recorded with: the key isn't for
 * the account, or the mode, the school pays in. Nothing may be concluded from
 * what it says about that school.
 */
class WrongAccountError extends Error {
  constructor(school) {
    super("Stripe doesn't know this school's customer");
    this.name = 'WrongAccountError';
    this.code = 'wrong_account';
    this.school = school;
  }
}

const isSecretKey = (key) => /^(sk|rk)_(test|live)_./.test(key ?? '');

/** { a: [{ b: 1 }] } -> a[0][b]=1. Nothing is written for null or undefined. */
function encode(value, name = '') {
  if (value === null || value === undefined) return [];
  if (typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => encode(v, name ? `${name}[${k}]` : k));
  return [`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`];
}

/** An id that goes in an address. Some come from an event's body. */
function idOf(prefix, id) {
  if (typeof id !== 'string' || !new RegExp(`^${prefix}_[A-Za-z0-9_]+$`).test(id)) throw new StripeIdError(prefix);
  return id;
}

/** @param {{ secretKey: string, fetchImpl?: typeof fetch, base?: string, timeoutMs?: number }} options */
function createClient({ secretKey, fetchImpl = (...args) => globalThis.fetch(...args), base = BASE, timeoutMs = TIMEOUT_MS }) {
  const livemode = secretKey.includes('_live_');
  let changed = false;
  /** @param {{ changes?: boolean }} options `changes`: it changes a school's plan, card or money */
  async function request(method, path, { params = {}, idempotencyKey, changes = false } = {}) {
    const encoded = encode(params).join('&');
    const headers = { Authorization: `Bearer ${secretKey}`, 'Stripe-Version': API_VERSION };
    const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
    let url = `${base}${path}`;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      // Test and live never share one, whatever they are for.
      headers['Idempotency-Key'] = `${livemode ? 'live' : 'test'}-${idempotencyKey ?? randomUUID()}`;
      init.body = encoded;
    } else if (encoded) url += `?${encoded}`;

    let res;
    let text;
    try {
      res = await fetchImpl(url, init);
      text = await res.text();
    } catch (err) {
      throw new StripeError(method, path, { code: err.name, unsure: changes || changed });
    }
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON: refused below */ }
    if (!res.ok) {
      const { type, param, decline_code: declineCode } = json?.error ?? {};
      throw new StripeError(method, path, { status: res.status, code: codeOf(json?.error), type, param, declineCode, unsure: changed || (changes && res.status >= 500) });
    }
    if (json === null) throw new StripeError(method, path, { status: res.status, unsure: changes || changed });
    if (changes) changed = true;
    return json;
  }
  const get = (path, params) => request('GET', path, { params });
  const post = (path, params, idempotencyKey) => request('POST', path, { params, idempotencyKey });
  const change = (path, params, idempotencyKey) => request('POST', path, { params, idempotencyKey, changes: true });

  return {
    livemode,

    createCustomer: ({ name, email, school }, key) => post('/v1/customers', { name, email, metadata: { school } }, key),

    /**
     * A customer, also one that was deleted (`deleted`: Stripe keeps those to be
     * read); null when this account never had it. So what comes back, of either
     * kind, proves that the key is for the account the customer was made in.
     */
    findCustomer: async (id) => {
      try {
        return await get(`/v1/customers/${idOf('cus', id)}`);
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },

    updateCustomer: async (id, params) => change(`/v1/customers/${idOf('cus', id)}`, params),

    /** With its customer, card, last invoice and coupons: whose it is, whether it is paid and what is taken off are read from them. */
    retrieveSubscription: async (id) => get(`/v1/subscriptions/${idOf('sub', id)}`, {
      expand: ['customer.invoice_settings.default_payment_method', 'default_payment_method', 'latest_invoice', 'discounts.source.coupon'],
    }),
    updateSubscription: async (id, params) => change(`/v1/subscriptions/${idOf('sub', id)}`, params),
    /** End it now: no last invoice, nothing given back. */
    cancelSubscription: async (id, { comment } = {}) => request('DELETE', `/v1/subscriptions/${idOf('sub', id)}`, { params: { cancellation_details: { comment } }, changes: true }),
    /** A customer's subscriptions, without the canceled ones unless they are asked for. */
    listSubscriptions: async (customer, { ended = false } = {}) => (await get('/v1/subscriptions', { customer, status: ended ? 'all' : undefined, limit: 100 })).data,

    // A subscription and every price it will have (agreedPlan.js).
    createSchedule: async (params, key) => change('/v1/subscription_schedules', params, key),
    /** A new one for a subscription that has none. Alone it changes nothing. */
    scheduleOf: async (subscription) => post('/v1/subscription_schedules', { from_subscription: idOf('sub', subscription), expand: ['phases.items.price'] }),
    retrieveSchedule: async (id) => get(`/v1/subscription_schedules/${idOf('sub_sched', id)}`, { expand: ['phases.items.price'] }),
    updateSchedule: async (id, params) => change(`/v1/subscription_schedules/${idOf('sub_sched', id)}`, params),

    /** The active price with this lookup key, or null. */
    findPrice: async (lookupKey) => (await get('/v1/prices', { lookup_keys: [lookupKey], active: true, limit: 1 })).data[0] ?? null,
    createPrice: (params, key) => post('/v1/prices', params, key),
    retrieveProduct: async (id) => get(`/v1/products/${encodeURIComponent(id)}`),
    createProduct: (params, key) => post('/v1/products', params, key),

    createCheckoutSession: (params, key) => post('/v1/checkout/sessions', params, key),
    listOpenCheckoutSessions: async (customer) => (await get('/v1/checkout/sessions', { customer, status: 'open', limit: 100 })).data,
    /** Closes a payment page nobody has paid on. Refused once somebody did. */
    expireCheckoutSession: async (id) => post(`/v1/checkout/sessions/${idOf('cs', id)}/expire`),

    /** The customer's finished forms, with what each one saved. */
    listFinishedSetups: async (customer) => (await get('/v1/checkout/sessions', { customer, status: 'complete', limit: 100, expand: ['data.setup_intent'] })).data,

    /** What an invoice would be after a change to a subscription. Changes nothing. */
    previewInvoice: (params) => post('/v1/invoices/create_preview', params),
    listInvoices: async (params, expand) => (await get('/v1/invoices', { ...params, limit: 100, expand })).data,
    /** Charge the card on file for it now, or another of the customer's. A refusal is a 402. */
    payInvoice: async (id, { card } = {}) => change(`/v1/invoices/${idOf('in', id)}/pay`, { payment_method: card }),
    /** For their receipts. */
    listCharges: async (customer) => (await get('/v1/charges', { customer, limit: 100 })).data,
  };
}

/**
 * A test key: schools would "pay" with cards that charge nothing, and become
 * customers the live key doesn't know. It is refused unless
 * BILLING_ALLOW_TEST_KEY=on says that this is meant, whatever else the server
 * says about itself.
 */
const testKeyRefused = () => {
  const key = process.env.BILLING_STRIPE_SECRET_KEY;
  return isSecretKey(key) && key.includes('_test_') && process.env.BILLING_ALLOW_TEST_KEY !== 'on';
};

/**
 * The key our page shows Stripe's forms with, the only one that ever leaves this
 * server: null when it isn't a publishable one, or is for another mode than the
 * secret key.
 */
function publishableKey() {
  const [key, secretKey] = [process.env.BILLING_STRIPE_PUBLISHABLE_KEY, process.env.BILLING_STRIPE_SECRET_KEY];
  const mode = /^pk_(live|test)_[A-Za-z0-9]+$/.exec(key ?? '')?.[1];
  return mode && isSecretKey(secretKey) && secretKey.includes(`_${mode}_`) && !testKeyRefused() ? key : null;
}

/**
 * The client this server is set up for; null without a secret key it may use.
 * BILLING_STRIPE_API_BASE points it at a stand-in for end-to-end runs, and is
 * ignored with a live key.
 * @param {{ timeoutMs?: number }} [options]
 */
function clientFromEnv({ timeoutMs } = {}) {
  const secretKey = process.env.BILLING_STRIPE_SECRET_KEY;
  if (!isSecretKey(secretKey) || testKeyRefused()) return null;
  const standIn = secretKey.includes('_test_') && process.env.BILLING_STRIPE_API_BASE;
  return createClient({ secretKey, timeoutMs, ...(standIn ? { base: standIn.replace(/\/+$/, '') } : {}) });
}

module.exports = { createClient, clientFromEnv, publishableKey, testKeyRefused, isMissing, isNotSetUp, StripeError, StripeIdError, WrongAccountError, API_VERSION };
