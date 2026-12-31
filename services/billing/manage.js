// services/billing/manage.js
//
// What a school's administrator does about the plan it has, on our own page:
// the card, paying what is due, changing the plan, cancelling and keeping it, the
// invoices and who they are addressed to. Stripe does all of it; we ask.
//
// Whose it is never comes from the request. Each action starts from the school's
// row, asks Stripe for that subscription as it is now, and goes on only when it
// is still that customer's. One at a time for a school (locks.js). What came of
// it is written the way everything is: Stripe is asked again (events.js lookAt).
// Nothing here says that a school has paid.

const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const { siteUrl } = require('../../utils/siteQr');
const { getSchoolBilling } = require('./billing');
const { billingOf, hasLiveSubscription, isAgreed } = require('./state');
const { dueAtOnce, nextCharge } = require('./agreed');
const { withTax, UNKNOWN: TAX_UNKNOWN } = require('./tax');
const { settle, billedMonths } = require('./agreedPlan');
const { PLANS, planOf, priceCents, billingTax, INTERVALS, BILLING_PAGE_PATH } = require('./rules');
const { namedDay } = require('./namedDay');
const { planOfPrice, hasBeenPaid, chargePending, BY_THE_SCHOOL } = require('./subscriptions');
const { StripeError, WrongAccountError, isMissing, publishableKey } = require('./stripe');
const { lookAt, reportWrongAccount, reportProblem } = require('./events');
const { withSchoolLock } = require('./locks');
const { lineItem } = require('./checkout');
const { refuse, badInput } = require('./refusals');
const { ONE_ADDRESS_RE } = require('../../utils/emailUtils');
const cards = require('./cards');
const shown = require('./shown');

const busy = () => refuse('CHECKOUT_BUSY');
const seconds = () => Math.floor(Date.now() / 1000);
const iso = (at) => (at ? new Date(at * 1000).toISOString() : null);

/**
 * The school's row, when there is a bill to manage.
 * @param {{ itsOwn?: boolean }} [options] `itsOwn`: for what only a school that chose its plan itself may do
 */
async function schoolRow(code, { itsOwn = false } = {}) {
  const row = await getSchoolBilling(code);
  if (!row) throw refuse('SCHOOL_NOT_FOUND');
  if (billingOf(row).state === 'exempt') throw refuse('BILLING_NOT_NEEDED');
  if (itsOwn && isAgreed(row)) throw refuse('SET_BY_SCHOOLMULE');
  return row;
}

/** Do something that finds out when the key is another account's: then nobody can pay, and the owner is told. */
async function withRightAccount(stripe, code, work) {
  try {
    return await work();
  } catch (err) {
    if (!(err instanceof WrongAccountError)) throw err;
    reportWrongAccount(stripe, code);
    throw refuse('BILLING_NOT_READY');
  }
}

/** Write down what Stripe says of the subscription now. */
const sync = (stripe, code, id) => withRightAccount(stripe, code, () => lookAt(stripe, id));

/** The school's subscription as Stripe has it, ended or not; null when it isn't there or isn't this school's. */
async function asItIsNow(stripe, row) {
  let sub;
  try {
    sub = await stripe.retrieveSubscription(row.stripe_subscription_id);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  return sub.customer?.id === row.stripe_customer_id && sub.metadata?.school === row.code ? sub : null;
}

/**
 * The same after something was done. It was done, whether or not Stripe answers
 * now, so nothing here may end in an error: its event, or the next daily look,
 * writes it down.
 */
async function syncAfter(stripe, code, id) {
  try {
    await sync(stripe, code, id);
  } catch (err) {
    logger.warn({ err: bareError(err), school: code }, "Billing: a change was made in Stripe and couldn't be written down yet");
  }
  shown.forget(code);
}

const isOver = (sub) => !sub || sub.status === 'canceled';

/**
 * Do something to the school's own subscription.
 * @template T
 * @param {{ school: string, stripe: object|null }} who
 * @param {(on: { row: object, sub: object, stillMine: () => Promise<void> }) => Promise<T>} work
 * @param {{ none?: string, overIsFine?: boolean }} [options] `none`: the refusal when there is no such
 *   subscription (any more); `overIsFine`: one that has ended already is no refusal, and answers null;
 *   `itsOwn`: see schoolRow; `waitMs`: how long to wait for somebody else who is at it
 * @returns {Promise<T>}
 */
async function onSubscription({ school: code, stripe }, work, { none = null, overIsFine = false, itsOwn = false, waitMs = 0 } = {}) {
  await schoolRow(code, { itsOwn }); // one that pays nothing hears that first, whatever this server lacks
  if (!stripe) throw refuse('BILLING_NOT_READY');
  const { id, gone, result } = await withSchoolLock(code, busy, async (stillMine) => {
    const row = await schoolRow(code, { itsOwn });
    if (!hasLiveSubscription(row)) {
      if (overIsFine && row.stripe_subscription_id) return { result: null };
      throw refuse(none ?? 'NO_SUBSCRIPTION');
    }
    const sub = await asItIsNow(stripe, row);
    const over = isOver(sub);
    return { id: row.stripe_subscription_id, gone: over && !(sub && overIsFine), result: over ? null : await work({ row, sub, stillMine }) };
  }, { waitMs });
  if (gone) {
    await sync(stripe, code, id);
    throw refuse(none ?? 'CHANGED');
  }
  if (id) await syncAfter(stripe, code, id);
  return result;
}

// ── The card ────────────────────────────────────────────────────────────────

/** Stripe's form for a new card, to show in our page. -> { clientSecret } */
const cardSession = (who) => onSubscription(who, async ({ row }) => {
  if (!publishableKey()) throw refuse('BILLING_NOT_READY');
  const session = await who.stripe.createCheckoutSession({
    mode: 'setup',
    customer: row.stripe_customer_id,
    metadata: cards.labelFor(row.code),
    setup_intent_data: { metadata: { school: row.code } },
    ...cards.inOurPage(`${siteUrl()}${BILLING_PAGE_PATH}?card=1`),
  });
  return { clientSecret: session.client_secret };
});

// Stripe's event about the same form often comes first, and does what is to be
// done: the page waits for that rather than hear that somebody is at it.
const WAIT_MS = 8_000;

const changeCard = (who) => onSubscription(who, async ({ row, sub }) => {
  const came = await cards.useNewestCard(who.stripe, row, sub);
  if (came === 'none') throw refuse('NO_NEW_CARD');
  return came === 'new' ? 'changed' : null;
}, { waitMs: WAIT_MS });

/** Start the plan agreed with the school, now that its card is there. -> 'started', or null when it had been */
async function startAgreed({ school: code, stripe }) {
  if (!stripe) throw refuse('BILLING_NOT_READY');
  const { id, did, problem, customer } = await withRightAccount(stripe, code, () => withSchoolLock(code, busy, async (stillMine) => {
    const row = await schoolRow(code);
    return { ...await settle(stripe, row, stillMine), customer: row.stripe_customer_id };
  }, { waitMs: WAIT_MS }));
  if (problem) reportProblem(problem, { school: code, subscriptionId: id, customer });
  if (!id) throw refuse('NO_NEW_CARD');
  await syncAfter(stripe, code, id);
  return did === 'started' ? 'started' : null;
}

const waitsForCard = (row) => isAgreed(row) && !hasLiveSubscription(row);

/**
 * The form is done: charge the card that was typed in from now on.
 * @returns {Promise<'changed'|'started'|null>} null: it was the one already. `started`: an agreed plan was waiting for it
 */
async function useNewCard(who) {
  return waitsForCard(await schoolRow(who.school)) ? startAgreed(who) : changeCard(who);
}

// ── What is due ─────────────────────────────────────────────────────────────

/**
 * What the school owes, the oldest first. Only this customer's, and of the
 * subscription it has. With an agreed plan also what an earlier one left unpaid:
 * those months were agreed to, and the plan that goes on now doesn't charge them.
 */
async function openInvoices(stripe, row, sub) {
  const customer = row.stripe_customer_id;
  const all = isAgreed(row);
  return (await stripe.listInvoices({ customer, subscription: all ? undefined : sub.id, status: 'open' }))
    .filter((i) => i.customer === customer && (all || i.parent?.subscription_details?.subscription === sub.id) && i.amount_remaining > 0)
    .sort((a, b) => a.created - b.created);
}

/** Charge the card for one of them. -> the cents that were paid by this */
async function payOne(stripe, row, sub, invoice) {
  let after;
  try {
    // One of an earlier subscription's would be tried on that one's card.
    after = await stripe.payInvoice(invoice.id, isAgreed(row) ? { card: cards.inUse(sub).id } : {});
  } catch (err) {
    // Stripe's own next try may have come first: then it isn't due any more.
    if (!(err instanceof StripeError && err.status === 400) || (await openInvoices(stripe, row, sub)).some((i) => i.id === invoice.id)) throw err;
    return 0;
  }
  // An answer isn't a payment: with some banks it takes a while.
  if (after.status !== 'paid') throw refuse('PAYMENT_PROCESSING');
  return invoice.amount_remaining;
}

/**
 * Try the card on file for everything that is due.
 * @returns {Promise<{ paidCents: number, failed: Error|null }>} 0 when nothing was due. `failed`: something was
 *   paid, and then this went wrong: the first is to be written down before the second is said
 */
const payNow = (who) => onSubscription(who, async ({ row, sub, stillMine }) => {
  const due = await openInvoices(who.stripe, row, sub);
  if (due.length && !cards.inUse(sub)) throw refuse('NO_CARD');
  let paidCents = 0;
  try {
    for (const invoice of due) {
      await stillMine();
      paidCents += await payOne(who.stripe, row, sub, invoice);
    }
  } catch (err) {
    if (!paidCents) throw err;
    return { paidCents, failed: err };
  }
  return { paidCents, failed: null };
});

// ── Another plan ────────────────────────────────────────────────────────────

// How long an amount that was shown can be agreed to.
const PREVIEW_SECONDS = 15 * 60;

/** The plan and price asked for, when the subscription can be moved to it now. */
function wanted({ plan, interval }, row, sub) {
  if (typeof plan !== 'string' || !planOf(plan) || !INTERVALS.includes(interval)) throw refuse('BAD_INPUT');
  // Not on top of a charge that hasn't gone through: Stripe would give back time that was never paid for.
  const good = ['active', 'trialing'].includes(sub.status) && !sub.pause_collection;
  // A renewal's invoice is a draft for an hour before the card is charged.
  if (good && sub.latest_invoice?.status === 'draft') throw refuse('PAYMENT_DUE', 'PAYMENT_UNDER_WAY');
  if (!good || sub.latest_invoice?.status === 'open') throw refuse('PAYMENT_DUE');
  if (sub.cancel_at_period_end || sub.cancel_at) throw refuse('PLAN_ENDING');
  // A custom plan costs what SchoolMule's owner has set, and nothing else.
  const cents = priceCents(plan, interval, row.custom_monthly_cents);
  if (cents === null) throw refuse('CUSTOM_PRICE_NEEDED');
  const { price } = sub.items.data[0];
  const now = planOfPrice(price);
  if (now.plan === plan && now.billing_interval === interval && price.unit_amount === cents) throw refuse('SAME_PLAN');
  return { plan, interval, cents };
}

const taxed = () => (billingTax() ? { automatic_tax: { enabled: true } } : {});

/**
 * What changing the plan costs, all of it Stripe's own figures: today, for the
 * rest of the period (nothing in the free trial), and the next time. `date`: the
 * second it is worked out for; the change is made for the same one, so that it
 * comes to the same amount.
 * To a cheaper plan, Stripe's invoice for today is below nothing (`leavesCredit`):
 * its tax is too, as tax given back, and all of it is kept as credit.
 */
async function priced(stripe, sub, choice, item, date) {
  const preview = (details) => stripe.previewInvoice({ customer: sub.customer.id, subscription: sub.id, ...taxed(), subscription_details: { items: [item], ...details } });
  const today = await preview({ proration_behavior: 'always_invoice', proration_date: date });
  if (today.automatic_tax?.status === 'requires_location_inputs') throw refuse('ADDRESS_NEEDED');
  const trialing = sub.status === 'trialing';
  // In the trial: the first charge as it would be now, with a discount that is for it alone.
  const next = await preview(trialing ? { trial_end: 'now' } : { proration_behavior: 'none' });
  // Money left over from a dearer plan stays with Stripe and comes off what is charged next.
  const creditCents = Math.max(0, -(today.ending_balance ?? 0));
  return {
    plan: choice.plan,
    interval: choice.interval,
    dueTodayCents: today.amount_due,
    taxTodayCents: (today.total_taxes ?? []).reduce((sum, tax) => sum + tax.amount, 0),
    // A change made earlier in the period leaves lines of $0 behind.
    lines: trialing ? [] : today.lines.data.filter((line) => line.amount !== 0).map((line) => ({ description: line.description, amountCents: line.amount })),
    // The lines and the tax, less this, are what is due today (or go to the credit, when that is below nothing).
    creditUsedCents: Math.max(0, today.total - today.amount_due),
    leavesCredit: today.total < 0,
    creditCents,
    nextChargeCents: Math.max(0, next.total - creditCents),
    nextChargeOn: iso(trialing ? sub.trial_end : next.period_end),
    prorationDate: date,
  };
}

/** The subscription's one line, moved to another price: never a second line, or a second subscription. */
async function movedItem(stripe, sub, choice) {
  const { quantity, ...price } = await lineItem(stripe, choice);
  return { id: sub.items.data[0].id, quantity, ...price };
}

/** What changing to a plan would cost. Changes nothing. */
async function previewChange({ school: code, stripe, plan, interval }) {
  const row = await schoolRow(code, { itsOwn: true });
  if (!stripe) throw refuse('BILLING_NOT_READY');
  if (!hasLiveSubscription(row)) throw refuse('NO_SUBSCRIPTION');
  const sub = await asItIsNow(stripe, row);
  if (isOver(sub)) {
    await sync(stripe, code, row.stripe_subscription_id);
    throw refuse('CHANGED');
  }
  const choice = wanted({ plan, interval }, row, sub);
  return priced(stripe, sub, choice, await movedItem(stripe, sub, choice), seconds());
}

/**
 * Change the plan, for the amount the person saw and agreed to. Anything else is
 * PRICE_CHANGED, with the new amounts to agree to. A card that is refused changes
 * nothing at all.
 * @returns {Promise<{ before: string, after: string }>}
 */
const changePlan = ({ prorationDate, dueTodayCents, nextChargeCents, plan, interval, ...who }) => {
  if (![prorationDate, dueTodayCents, nextChargeCents].every(Number.isInteger)) throw badInput('Look at what the change costs first, then confirm it.');
  return onSubscription(who, async ({ row, sub, stillMine }) => {
    const { stripe } = who;
    const choice = wanted({ plan, interval }, row, sub);
    const item = await movedItem(stripe, sub, choice);
    const now = seconds();
    // An earlier or later second than the one that was shown would be a way to pay less. One before this period is none of its.
    const fresh = prorationDate <= now && prorationDate > now - PREVIEW_SECONDS && prorationDate >= sub.items.data[0].current_period_start;
    const cost = await priced(stripe, sub, choice, item, fresh ? prorationDate : now);
    if (!fresh || cost.dueTodayCents !== dueTodayCents || cost.nextChargeCents !== nextChargeCents) throw refuse('PRICE_CHANGED', 'PRICE_CHANGED', { preview: cost });
    if (cost.dueTodayCents > 0 && !cards.inUse(sub)) throw refuse('NO_CARD');

    await stillMine();
    await stripe.updateSubscription(sub.id, {
      items: [item], proration_behavior: 'always_invoice', proration_date: prorationDate, payment_behavior: 'error_if_incomplete', ...taxed(),
    });
    const was = planOfPrice(sub.items.data[0].price);
    return { before: `${was.plan}, ${was.billing_interval ?? 'other'}`, after: `${plan}, ${interval}` };
  }, { itsOwn: true });
};

// ── Cancelling, and keeping it after all ────────────────────────────────────

// Said to Stripe, and read by subscriptions.js: a school that owes and cancels
// still has the days it was told it had.
const endNow = async (stripe, sub, stillMine) => {
  await stillMine();
  await stripe.cancelSubscription(sub.id, { comment: BY_THE_SCHOOL });
};

/**
 * Is there a time that was paid for, at whose end a cancelled plan can end? Not
 * when nothing was ever paid, or the last payment didn't go through. Stripe's
 * word counts and not only the row's, which may not have heard of a payment made
 * a minute ago.
 */
const isPaidFor = (row, sub) => (Boolean(row.subscription_first_paid_at) || hasBeenPaid(sub))
  && ['active', 'trialing'].includes(sub.status) && sub.latest_invoice?.status !== 'open';

/**
 * Cancel the plan: at the end of what was paid for. When there is no such end,
 * Stripe would go on trying the card: it ends now.
 * @returns {Promise<'now'|'period_end'|null>} null: it was cancelled already
 */
const cancel = (who) => onSubscription(who, async ({ row, sub, stillMine }) => {
  if (!isPaidFor(row, sub)) {
    await endNow(who.stripe, sub, stillMine);
    return 'now';
  }
  if (sub.cancel_at_period_end || sub.cancel_at) return null;
  await who.stripe.updateSubscription(sub.id, { cancel_at_period_end: true });
  return 'period_end';
}, { overIsFine: true, itsOwn: true });

/** Keep a plan that was to end. @returns {Promise<boolean>} false: it wasn't going to */
const resume = (who) => onSubscription(who, async ({ sub }) => {
  if (!sub.cancel_at_period_end && !sub.cancel_at) return false;
  // One set for a day of its own, as Stripe's dashboard can, is cleared by its own name.
  await who.stripe.updateSubscription(sub.id, sub.cancel_at_period_end ? { cancel_at_period_end: false } : { cancel_at: '' });
  return true;
}, { itsOwn: true });

/** End now a plan that was cancelled before its first charge and that Stripe still has: another can't be chosen next to it. */
const startOver = (who) => onSubscription(who, async ({ row, sub, stillMine }) => {
  const cancelled = sub.status === 'trialing' && (sub.cancel_at_period_end || sub.cancel_at) && !row.subscription_first_paid_at;
  if (cancelled) await endNow(who.stripe, sub, stillMine);
  return Boolean(cancelled);
}, { none: 'NOT_CANCELLED', itsOwn: true }).then((ended) => { if (!ended) throw refuse('NOT_CANCELLED'); });

// ── Invoices, and who they are addressed to ─────────────────────────────────

const STATUS = { paid: 'paid', open: 'unpaid', uncollectible: 'unpaid', void: 'void' };

/** The school's invoices, the newest first, with Stripe's own files. The one of $0 that a free trial begins with says nothing. */
async function invoices({ school: code, stripe }) {
  const row = await schoolRow(code);
  const customer = row.stripe_customer_id;
  if (!customer) return [];
  if (!stripe) throw refuse('BILLING_NOT_READY');
  try {
    const [all, charges] = await Promise.all([stripe.listInvoices({ customer }, ['data.payments']), stripe.listCharges(customer)]);
    const receipts = new Map(charges.filter((c) => c.status === 'succeeded' && c.receipt_url).map((c) => [c.payment_intent, c.receipt_url]));
    return all.filter((i) => i.customer === customer && STATUS[i.status] && i.total !== 0).map((i) => ({
      number: i.number,
      date: iso(i.created),
      amountCents: i.total, // below nothing: left over from a dearer plan, and kept as credit
      chargedCents: i.amount_paid ?? 0, // to the card, so without what credit paid for
      status: STATUS[i.status],
      pdfUrl: i.invoice_pdf ?? null,
      receiptUrl: (i.payments?.data ?? []).map((p) => receipts.get(p.payment?.payment_intent)).find(Boolean) ?? null,
    }));
  } catch (err) {
    if (isMissing(err)) return []; // a customer that was deleted, or that this key doesn't know
    throw err;
  }
}

const COUNTRY = /^[A-Z]{2}$/;
const text = (value, max) => (typeof value === 'string' && value.trim().length <= max ? value.trim() : null);

/** The details as they were typed, checked. */
function readDetails({ name: rawName, email: rawEmail, address: raw = null }) {
  const name = text(rawName, 120);
  if (!name) throw badInput('Enter the name for the receipts, up to 120 characters.');
  const email = text(rawEmail, 254);
  if (!email || !ONE_ADDRESS_RE.test(email)) throw badInput('Enter one email address for the receipts.');
  if (raw === null) {
    if (billingTax()) throw badInput("Enter your school's billing address. It is needed to work out the tax.");
    return { name, email };
  }
  const part = (key, max = 120) => text(raw?.[key] ?? '', max);
  const address = { line1: part('line1'), line2: part('line2'), city: part('city', 80), state: part('province', 40), postal_code: part('postalCode', 20), country: part('country', 2)?.toUpperCase() };
  if (!address.line1 || !address.city || !address.state || !address.postal_code || address.line2 === null || !COUNTRY.test(address.country)) {
    throw badInput('Enter the street, city, province, postal code and country.');
  }
  return { name, email, address };
}

/** Who the receipts go to, and the address the tax goes by. -> 'started' when that let an agreed plan start */
async function saveDetails({ school: code, stripe, ...typed }) {
  if (!stripe) throw refuse('BILLING_NOT_READY');
  const details = readDetails(typed);
  const row = await schoolRow(code);
  if (!row.stripe_customer_id) throw refuse('NO_CUSTOMER');
  const known = await stripe.findCustomer(row.stripe_customer_id);
  if (!known) {
    reportWrongAccount(stripe, code);
    throw refuse('BILLING_NOT_READY');
  }
  if (known.deleted) throw refuse('NO_CUSTOMER');
  try {
    // An address Stripe can't place would stop the next invoice: it says so now.
    await stripe.updateCustomer(known.id, { ...details, ...(details.address && billingTax() ? { tax: { validate_location: 'immediately' } } : {}) });
  } catch (err) {
    if (err instanceof StripeError && err.code === 'customer_tax_location_invalid') throw refuse('ADDRESS_NOT_FOUND');
    throw err;
  }
  shown.forget(code);
  if (!waitsForCard(row)) return null;
  // An address may be what the agreed plan was waiting for.
  try {
    return await startAgreed({ school: code, stripe });
  } catch (err) {
    if (err.code !== 'NO_NEW_CARD') logger.warn({ err: bareError(err), school: code }, 'Billing: an agreed plan could not start after its details were saved');
    return null;
  }
}

// ── What the page shows ─────────────────────────────────────────────────────

const shownAddress = (a) => (a?.line1
  ? { line1: a.line1, line2: a.line2 || null, city: a.city, province: a.state, postalCode: a.postal_code, country: a.country } : null);

const NOTHING = Object.freeze({ paymentMethod: null, openInvoice: null, details: null, creditCents: 0, chargePending: false, dueAtSetupCents: null, dueAtSetup: null, taxLabel: null, stripeAnswered: true });

async function askWhatToShow(row, stripe) {
  const mine = hasLiveSubscription(row) ? await asItIsNow(stripe, row) : null;
  const sub = isOver(mine) ? null : mine;
  const customer = mine?.customer ?? await stripe.findCustomer(row.stripe_customer_id);
  if (!customer || customer.deleted) return { has: { ...NOTHING, stripeAnswered: Boolean(customer) }, sub: null };
  const agreed = isAgreed(row);
  const owes = agreed || (sub && (['past_due', 'unpaid'].includes(sub.status) || sub.latest_invoice?.status === 'open'));
  const [due, setup, next] = await Promise.all([owes ? openInvoices(stripe, row, sub) : [], agreed && !sub ? atSetup(row, stripe, customer) : null, comesTo(row, stripe, customer)]);
  const has = {
    paymentMethod: sub ? cards.shown(cards.inUse(sub)) : null,
    openInvoice: due.length ? {
      amountCents: due.reduce((sum, i) => sum + i.amount_remaining, 0),
      dueOn: iso(due[0].due_date ?? due[0].created),
      hostedPayable: due.every((i) => Boolean(i.hosted_invoice_url)),
    } : null,
    details: { name: customer.name ?? null, email: customer.email ?? null, address: shownAddress(customer.address) },
    creditCents: Math.max(0, -(customer.balance ?? 0)),
    chargePending: Boolean(sub) && chargePending(sub),
    dueAtSetupCents: setup?.amountCents ?? null,
    dueAtSetup: setup,
    taxLabel: next.taxLabel ?? setup?.taxLabel ?? null,
    stripeAnswered: true,
  };
  return { has, sub, next };
}

/** What the card for an agreed plan is charged as soon as it is added; null while no price is written down. */
async function atSetup(row, stripe, customer) {
  if (!row.billing_terms?.length) return null;
  const amountCents = dueAtOnce(row.billing_terms, new Date(), customer ? await billedMonths(stripe, customer.id) : undefined);
  return { amountCents, ...(customer?.address ? await withTax(stripe, customer.id, amountCents) : TAX_UNKNOWN) };
}

/** The next charge of an agreed plan with its tax. For a plan the school chose, only what the tax is called there is used. */
async function comesTo(row, stripe, customer) {
  if (!customer.address) return TAX_UNKNOWN;
  const cents = isAgreed(row) ? row.billing_terms?.length && nextCharge(row.billing_terms)?.monthlyCents : row.subscription_amount_cents || PLANS[0].monthlyCents;
  return withTax(stripe, customer.id, cents);
}

const UNANSWERED = Object.freeze({ has: { ...NOTHING, stripeAnswered: false }, sub: null, next: TAX_UNKNOWN });

/**
 * What Stripe knows of a school's bill, for GET /api/billing. Never throws.
 * @returns {Promise<{ has: object, sub: object|null, next: object }>} `has`: for the page; `stripeAnswered` false is
 *   "it couldn't be read". `sub`: the subscription it was read from, for this server alone. `next`: tax.js of the next charge
 */
async function whatStripeHas(row, stripe) {
  if (billingOf(row).state === 'exempt') return { has: NOTHING, sub: null, next: TAX_UNKNOWN };
  if (!row.stripe_customer_id) {
    const setup = isAgreed(row) ? await atSetup(row) : null;
    return { has: { ...NOTHING, dueAtSetupCents: setup?.amountCents ?? null, dueAtSetup: setup }, sub: null, next: TAX_UNKNOWN };
  }
  if (!stripe) return UNANSWERED;
  const of = [row.stripe_customer_id, row.stripe_subscription_id, row.subscription_status, row.cancel_at_period_end, row.subscription_amount_cents, JSON.stringify(row.billing_terms)].join();
  try {
    return shown.recall(row.code, of) ?? shown.keep(row.code, of, await askWhatToShow(row, stripe));
  } catch (err) {
    logger.warn({ err: bareError(err), school: row.code }, "Billing: Stripe couldn't be asked what to show");
    return UNANSWERED;
  }
}

/** Which of the page's buttons do something now. `setUpPayment`: the first card of a founder school's agreed plan, with checkout's form. */
function can(row, { openInvoice, chargePending: charging, stripeAnswered }) {
  const { state } = billingOf(row);
  const live = state !== 'exempt' && hasLiveSubscription(row);
  const going = live && ['active', 'trialing'].includes(row.subscription_status);
  const ending = Boolean(row.cancel_at_period_end);
  const itsOwn = !isAgreed(row);
  return {
    setUpPayment: state !== 'exempt' && !itsOwn && !live && Boolean(row.billing_terms?.length),
    choosePlan: state !== 'exempt' && itsOwn && !live,
    changePlan: itsOwn && going && !ending && !openInvoice && !charging,
    // What it would do can't be said while Stripe doesn't answer, and it couldn't be done.
    cancel: itsOwn && live && !ending && stripeAnswered,
    resume: itsOwn && live && ending,
    updateCard: live,
    payNow: live && Boolean(openInvoice),
    editDetails: state !== 'exempt' && Boolean(row.stripe_customer_id),
  };
}

/**
 * What cancelling now would do, to say so before it is confirmed: `cancelEnds`,
 * null when there is nothing to cancel, and `cancelWouldEndOn`, the last day
 * (Toronto) it would leave, null for one that ends at once. By the same rule as
 * `cancel`, from the same subscription.
 */
function cancelling(row, { has, sub }) {
  if (!sub || !can(row, has).cancel) return { cancelEnds: null, cancelWouldEndOn: null };
  if (!isPaidFor(row, sub)) return { cancelEnds: 'now', cancelWouldEndOn: null };
  return { cancelEnds: 'period_end', cancelWouldEndOn: namedDay(sub.items.data[0].current_period_end * 1000).day };
}

module.exports = { cardSession, useNewCard, payNow, previewChange, changePlan, cancel, resume, startOver, invoices, saveDetails, whatStripeHas, can, cancelling };
