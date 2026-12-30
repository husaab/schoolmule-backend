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
 * Make the newest card this school's administrator typed in the one that is
 * charged: for the customer, and for the subscription it has.
 * @param {object} stripe services/billing/stripe.js
 * @param {{ code: string, stripe_customer_id: string }} row
 * @param {object} sub the school's subscription as Stripe has it now
 * @returns {Promise<'none'|'same'|'new'>}
 */
async function useNewestCard(stripe, row, sub) {
  const customer = row.stripe_customer_id;
  const [done] = (await stripe.listFinishedSetups(customer))
    .filter((s) => s.mode === 'setup' && s.metadata?.purpose === PURPOSE && s.metadata?.school === row.code
      && s.setup_intent?.status === 'succeeded' && idOf(s.setup_intent.customer) === customer
      // One typed in for an earlier plan is older news than the card this one was chosen with.
      && s.setup_intent.created >= sub.created)
    .sort((a, b) => b.setup_intent.created - a.setup_intent.created);
  const card = idOf(done?.setup_intent.payment_method);
  if (!card) return 'none';
  if (idOf(sub.default_payment_method) === card && idOf(sub.customer?.invoice_settings?.default_payment_method) === card) return 'same';
  await stripe.updateCustomer(customer, { invoice_settings: { default_payment_method: card } });
  await stripe.updateSubscription(sub.id, { default_payment_method: card });
  return 'new';
}

module.exports = { labelFor, inOurPage, shown, inUse, useNewestCard };
