// services/billing/cards.js
//
// The card a school pays with. It is typed into Stripe's own form, embedded in
// our page (a Checkout Session in setup mode), and never reaches SchoolMule:
// all we ever have is its brand, last four digits and expiry.
//
// What a finished form left behind is asked of Stripe, by the school's own
// customer. The page only says "I am done", and Stripe's event may say it too:
// neither names a card, a customer or a form.

const PURPOSE = 'card';

/** What a setup session is made with, so that it is recognized as this school's when it is done. */
const labelFor = (code) => ({ school: code, purpose: PURPOSE });

/**
 * How every form of Stripe's is shown: in our page, which it never leaves for a
 * card, and for cards only. Stripe would add its own Link otherwise, which opens
 * a window of Stripe's and pays with something that has no last four digits.
 * @param {string} returnUrl where Stripe goes back to if a bank ever makes it leave
 */
const inOurPage = (returnUrl) => ({
  ui_mode: 'embedded_page', redirect_on_completion: 'if_required', return_url: returnUrl,
  allowed_payment_method_types: ['card'], wallet_options: { link: { display: 'never' } },
});

const idOf = (value) => (typeof value === 'string' ? value : value?.id ?? null);

/** What the page shows of a payment method; null for none. */
const shown = (method) => (method?.card
  ? { brand: method.card.brand, last4: method.card.last4, expMonth: method.card.exp_month, expYear: method.card.exp_year } : null);

/** The payment method the next charge goes to. `sub`: with it and its customer's expanded. */
const inUse = (sub) => sub.default_payment_method ?? sub.customer?.invoice_settings?.default_payment_method ?? null;

/**
 * The newest card this school's administrator typed in, by its finished forms.
 * @param {number} [since] in Stripe's seconds: only one typed in from then on
 * @returns {Promise<{ id: string, created: number }|null>}
 */
async function newestCard(stripe, row, since = 0) {
  const customer = row.stripe_customer_id;
  const [done] = (await stripe.listFinishedSetups(customer))
    .filter((s) => s.mode === 'setup' && s.metadata?.purpose === PURPOSE && s.metadata?.school === row.code
      && s.setup_intent?.status === 'succeeded' && idOf(s.setup_intent.customer) === customer && s.setup_intent.created >= since)
    .sort((a, b) => b.setup_intent.created - a.setup_intent.created);
  const id = idOf(done?.setup_intent.payment_method);
  return id ? { id, created: done.setup_intent.created } : null;
}

/**
 * Make the newest card this school's administrator typed in the one that is
 * charged: for the customer, and for the subscription it has.
 * @param {object} stripe services/billing/stripe.js
 * @param {{ code: string, stripe_customer_id: string }} row
 * @param {object} sub the school's subscription as Stripe has it now
 * @returns {Promise<'none'|'same'|'new'>}
 */
async function useNewestCard(stripe, row, sub) {
  const card = await newestCard(stripe, row);
  if (!card) return 'none';
  // An agreed plan (agreedPlan.js) carries its first card itself, and its customer has none.
  if (idOf(inUse(sub)) === card.id && [card.id, null].includes(idOf(sub.customer?.invoice_settings?.default_payment_method))) return 'same';
  // One typed in for an earlier plan is older news than the card this one was chosen with.
  if (card.created < sub.created) return 'none';
  await stripe.updateCustomer(row.stripe_customer_id, { invoice_settings: { default_payment_method: card.id } });
  await stripe.updateSubscription(sub.id, { default_payment_method: card.id });
  return 'new';
}

module.exports = { labelFor, inOurPage, shown, inUse, newestCard, useNewestCard };
