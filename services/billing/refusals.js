// services/billing/refusals.js
//
// Why a school's administrator can't do something about their plan, as the API
// answers it: a status, a code for the page, and words for the person.

const { isNotSetUp } = require('./stripe');

class BillingError extends Error {
  /** @param {object} [data] more for the page, beside code and message */
  constructor(status, code, message, data = null) {
    super(message);
    this.name = 'BillingError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

const REFUSALS = {
  BAD_INPUT: [400, 'Choose a plan, paid monthly or yearly.'],
  SCHOOL_NOT_FOUND: [404, "That school doesn't exist."],
  BILLING_NOT_NEEDED: [409, "Your school doesn't need a plan."],
  ALREADY_SUBSCRIBED: [409, 'Your school already has a plan. You can change it on this page.'],
  NO_SUBSCRIPTION: [409, 'Your school has no plan yet. Choose one first.'],
  CUSTOM_PRICE_NEEDED: [400, 'Contact SchoolMule for a price for your school.'],
  CHECKOUT_BUSY: [409, 'Someone at your school is doing this right now. Wait a minute and try again.'],
  PAYMENT_PENDING: [409, 'A payment for your school is still going through. Try again later today, or contact SchoolMule.'],
  NOT_CANCELLED: [409, 'Your school has no cancelled plan to clear. Reload the page to see where it stands.'],
  CHANGED: [409, 'Something about your plan has just changed. Reload the page and try again.'],
  SET_BY_SCHOOLMULE: [409, 'Your plan was agreed with SchoolMule. To change or stop it, talk to us.'],
  SAME_PLAN: [409, 'Your school is on that plan already.'],
  PLAN_ENDING: [409, 'Your plan is set to end. Keep your plan first, then change it.'],
  PAYMENT_DUE: [409, "There is a payment to settle first. Then you can change your plan."],
  PAYMENT_UNDER_WAY: [409, 'Your payment is being taken right now. Try again in an hour or two.'],
  PRICE_CHANGED: [409, 'The amount has changed since you saw it. Look at the new amount and confirm again.'],
  NO_CARD: [409, 'There is no card on file. Add a card first.'],
  NO_NEW_CARD: [409, "We didn't get a new card. Try again."],
  NO_CUSTOMER: [409, 'There are no billing details yet. Choose a plan first.'],
  ADDRESS_NEEDED: [409, "Add your school's billing address first. It is needed to work out the tax."],
  ADDRESS_NOT_FOUND: [400, "That address isn't recognized. Check the province and the postal code."],
  PAYMENT_PROCESSING: [409, 'Your payment is still going through. Look again in a few minutes before you try again.'],
  // Said only when it is known.
  STRIPE_UNAVAILABLE: [502, "We couldn't reach the payment service, and nothing was changed. Try again in a minute."],
  SERVER_ERROR: [500, 'Something went wrong on our side, and nothing was changed. Try again, or contact SchoolMule.'],
  OUTCOME_UNKNOWN: [502, "We're not sure that went through. Reload this page before trying again."],
  DONE_RELOAD: [500, 'That went through. Reload this page to see it.'],
  BILLING_NOT_READY: [503, "Paying online isn't ready yet. Contact SchoolMule."],
};

/** @param {string} code what the page is told @param {string} [why] whose words, when they differ */
const refuse = (code, why = code, data = null) => new BillingError(REFUSALS[why][0], code, REFUSALS[why][1], data);
const badInput = (message) => new BillingError(400, 'BAD_INPUT', message);

// The form for a card asks the bank there and then.
const APPROVE = 'Your bank wants you to approve this card first. Add the card again and approve it when you are asked, or use another card.';
// Stripe's reasons that a person can do something about; the rest are the bank's.
const DECLINES = {
  insufficient_funds: "The card was declined: there isn't enough money available on it. Use another card.",
  expired_card: 'The card has expired. Use another card.',
  authentication_required: APPROVE,
  invoice_payment_intent_requires_action: APPROVE,
  subscription_payment_intent_requires_action: APPROVE,
};
/** The card was refused. Nothing was charged. */
const declined = (err) => new BillingError(402, 'CARD_DECLINED', DECLINES[err.declineCode] ?? DECLINES[err.code] ?? 'The card was declined. Use another card, or ask your bank.');

/** What a refusal of Stripe's, or no answer, means to the person who pressed the button. @param {StripeError} err */
function ofStripe(err) {
  if (err.status === 402) return declined(err);
  if (err.unsure) return refuse('OUTCOME_UNKNOWN');
  if (err.code === 'customer_tax_location_invalid') return refuse('ADDRESS_NEEDED');
  if (err.param === 'proration_date') return refuse('CHANGED'); // the period moved on between two questions
  if (isNotSetUp(err)) return refuse('BILLING_NOT_READY');
  return refuse(err.status === null || err.status >= 500 || [409, 429].includes(err.status) ? 'STRIPE_UNAVAILABLE' : 'SERVER_ERROR');
}

module.exports = { BillingError, refuse, badInput, ofStripe };
