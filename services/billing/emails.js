// services/billing/emails.js
//
// The emails about paying for SchoolMule, in SchoolMule's own voice and sent at
// once: a school's administrators about its trial, its payment and its plan,
// and SchoolMule's owner about who subscribed, cancelled or stopped paying.
// When each one goes, and that it goes once, is notices.js's business. Every
// function answers whether it was sent, and none throws.

const { createHash } = require('crypto');
const { getResend, sendSafely } = require('../../utils/emailUtils');
const { siteUrl } = require('../../utils/siteQr');
const { platformSender } = require('../email/senderIdentity');
const { tellOwner } = require('../email/ownerNotice');
const { SCHOOLMULE_BRAND, renderEmail, paragraph, finePrint, button, facts, escapeHtml } = require('../../templates/emailLayout');
const { GRACE_DAYS, PLANS, planOf, BILLING_PAGE_PATH } = require('./rules');
const { inWords, monthName, dollars } = require('./agreed');

/** "January 6, 2027", of an instant or of a day as state.js names it (2027-01-06). */
const day = (value) => new Date(typeof value === 'string' && value.length === 10 ? `${value}T17:00:00Z` : value)
  .toLocaleDateString('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: 'long', day: 'numeric' });
const inDays = (n) => (n <= 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`);
const HOW_OFTEN = { month: 'monthly', year: 'yearly' };

// Not "print everything": a new report card, and a sheet of QR cards, would be made and saved, and are refused.
const NOTHING_IS_DELETED = 'Nothing is deleted: you can still see everything, and print or export the records you already have.';
const FROM_PRICE = `Plans start at $${PLANS[0].monthlyCents / 100} a month, plus applicable taxes, and every plan has every feature.`;

const toSchool = (to, school, { subject, heading, preheader, content, action }) => sendSafely(getResend(), {
  ...platformSender('notification'),
  to,
  subject,
  html: renderEmail({
    brand: SCHOOLMULE_BRAND,
    heading,
    preheader,
    content: [
      ...content.map((text) => paragraph(text)),
      button(action, `${siteUrl()}${BILLING_PAGE_PATH}`),
      finePrint(`You get this email because you are an administrator of ${escapeHtml(school.name)} on SchoolMule.`),
    ].join(''),
  }),
}, 'A billing email failed to send', { school: school.code, subject });

const nameOf = (school) => `<strong>${escapeHtml(school.name)}</strong>`;

const planWords = (school) => ({ name: planOf(school.plan)?.name ?? 'Custom', how: HOW_OFTEN[school.billing_interval] });
/** What Stripe charges each time: "$179", "$179 (20% off)". */
const chargedWords = ({ subscription_amount_cents: cents, subscription_discount_note: note }) => (
  `$${(cents / 100).toLocaleString('en-CA', { minimumFractionDigits: cents % 100 ? 2 : 0 })}${note ? ` (${escapeHtml(note)})` : ''}`);

// While Stripe still has a plan that was cancelled before its first charge, no
// other can be chosen: "choose a plan" would lead nowhere.
const CANCELLED = 'Your plan was cancelled before it started.';
const chooseAgain = (from) => `${CANCELLED} You can choose one again from ${day(from)}, or choose Keep my plan on Plan and billing.`;

// Each takes the addresses, the school's row (billing.js) and billingOf's answer.
// A day is always `lastDay`: the school works all of it.
const SCHOOL_EMAILS = {
  trial_ending: (to, school, { lastDay, daysLeft, cancelledBeforeStart, chooseAgainFrom }) => toSchool(to, school, {
    subject: `Your free trial ends ${inDays(daysLeft)}`,
    heading: `Your free trial ends ${inDays(daysLeft)}`,
    preheader: cancelledBeforeStart ? CANCELLED : `Choose a plan to keep ${school.name} going.`,
    content: [
      `The free trial of ${nameOf(school)} ends on ${day(lastDay)}. ${cancelledBeforeStart ? chooseAgain(chooseAgainFrom) : `Choose a plan to carry on. ${FROM_PRICE}`}`,
      `Everything goes on working for ${GRACE_DAYS} days after that. Then SchoolMule becomes read-only until your school has a plan. ${NOTHING_IS_DELETED}`,
    ],
    action: cancelledBeforeStart ? 'Plan and billing' : 'Choose a plan',
  }),

  trial_ended: (to, school, { lastDay, cancelledBeforeStart, chooseAgainFrom }) => toSchool(to, school, {
    subject: 'Your free trial has ended',
    heading: 'Your free trial has ended',
    preheader: cancelledBeforeStart ? CANCELLED : `Choose a plan by ${day(lastDay)} to keep working.`,
    content: [
      `The free trial of ${nameOf(school)} has ended. ${cancelledBeforeStart
        ? `${chooseAgain(chooseAgainFrom)} Everything goes on working until the end of ${day(lastDay)}.`
        : `Choose a plan by ${day(lastDay)} to keep working. ${FROM_PRICE}`}`,
      `After that SchoolMule becomes read-only until your school has a plan. ${NOTHING_IS_DELETED}`,
    ],
    action: cancelledBeforeStart ? 'Plan and billing' : 'Choose a plan',
  }),

  read_only: (to, school) => {
    // A school whose card failed still has its subscription: a new card is what it needs.
    const hasPlan = school.hasPlan;
    return toSchool(to, school, {
      subject: `${school.name} is now read-only`,
      heading: `${school.name} is now read-only`,
      preheader: hasPlan ? 'Update your card to carry on.' : 'Choose a plan to carry on.',
      content: [
        hasPlan
          ? `We still couldn't take the payment for ${nameOf(school)}, so nothing can be added or changed for now. Update your card and everything works again.`
          : `${nameOf(school)} has no plan${school.everPaid ? ' any more' : ''}, so nothing can be added or changed for now. Choose a plan and everything works again. ${FROM_PRICE}`,
        NOTHING_IS_DELETED,
      ],
      action: hasPlan ? 'Update your card' : 'Choose a plan',
    });
  },

  payment_failed: (to, school, { lastDay }) => toSchool(to, school, {
    subject: "We couldn't take your payment",
    heading: "We couldn't take your payment",
    preheader: `Update your card by ${day(lastDay)}.`,
    content: [
      `The payment for ${nameOf(school)} didn't go through. Update your card by ${day(lastDay)} to keep working.`,
      `After that SchoolMule becomes read-only until the payment goes through. ${NOTHING_IS_DELETED}`,
    ],
    action: 'Update your card',
  }),

  plan_chosen: (to, school, { firstChargeOn }) => {
    const { name, how } = planWords(school);
    const amount = school.subscription_amount_cents === null ? '' : ` ${chargedWords(school)}, plus applicable taxes,`;
    return toSchool(to, school, {
      subject: 'Your plan is chosen',
      heading: 'Thanks. Your plan is chosen',
      preheader: `Your card will be charged on ${day(firstChargeOn)}.`,
      content: [
        `${nameOf(school)} is on the ${name} plan${how ? `, paid ${how}` : ''}. Your free trial goes on until it ends: your card will be charged${amount} on ${day(firstChargeOn)}, and nothing before then.`,
        'You can change your card or cancel before that day on the same page.',
      ],
      action: 'Plan and billing',
    });
  },

  plan_started: (to, school) => {
    const { name, how } = planWords(school);
    return toSchool(to, school, {
      subject: 'Your plan is active',
      heading: 'Thanks. Your plan is active',
      preheader: `${school.name} is on the ${name} plan.`,
      content: [
        `${nameOf(school)} is on the ${name} plan${how ? `, paid ${how}` : ''}.${school.current_period_end ? ` It renews on ${day(school.current_period_end)}.` : ''}`,
        'Your invoices and your card are on the same page. You can change or cancel your plan there too.',
      ],
      action: 'Plan and billing',
    });
  },
};

// To a founder school whose price was agreed on (agreed.js). No trial, no plans
// and no list price, and no word of read-only unless the owner holds it to paying.
const AFTER_THAT = (lastDay) => `Do it by ${day(lastDay)}. After that SchoolMule becomes read-only until it is done. ${NOTHING_IS_DELETED}`;
const agreedTerms = (school) => (school.billing_terms?.length ? `${inWords(school.billing_terms)} Applicable taxes are added.` : 'No price is written down.');
const nextWords = ({ nextCharge }) => (nextCharge ? `${dollars(nextCharge.monthlyCents)}, plus applicable taxes, on ${day(nextCharge.on)}` : null);

const AGREED_EMAILS = {
  set_up_payment: (to, school, { lastDay }) => toSchool(to, school, {
    subject: "Set up payment for your school's plan",
    heading: "Set up payment for your school's plan",
    preheader: `Add a card for ${school.name}.`,
    content: [
      `This is what was agreed for ${nameOf(school)}: ${agreedTerms(school)}`,
      `Add a card on Plan and billing. It is charged on the 1st of each month that is billed. A month that is already under way is charged in full as soon as the card is added. Months before that are not charged.`,
      lastDay ? AFTER_THAT(lastDay) : 'Everything goes on working as it does now.',
    ],
    action: 'Set up payment',
  }),

  set_up_by: (to, school, { lastDay }) => toSchool(to, school, {
    subject: `Set up payment by ${day(lastDay)}`,
    heading: `Set up payment by ${day(lastDay)}`,
    preheader: `Add a card for ${school.name}.`,
    content: [`There is no card on file for ${nameOf(school)} yet. Add one on Plan and billing. ${AFTER_THAT(lastDay)}`, agreedTerms(school)],
    action: 'Set up payment',
  }),

  card_saved: (to, school, billing) => toSchool(to, school, {
    subject: 'Payment is set up',
    heading: 'Thanks. Payment is set up',
    preheader: `The card for ${school.name} is saved.`,
    content: [
      `The card for ${nameOf(school)} is saved, and nothing was charged. ${nextWords(billing) ? `The first charge is ${nextWords(billing)}.` : ''}`,
      `${agreedTerms(school)} You can change the card on Plan and billing.`,
    ],
    action: 'Plan and billing',
  }),

  first_payment: (to, school, billing) => toSchool(to, school, {
    subject: 'Your first payment went through',
    heading: 'Thanks. Your first payment went through',
    preheader: `${school.name} has paid.`,
    content: [
      `The first payment for ${nameOf(school)} went through.${nextWords(billing) ? ` The next one is ${nextWords(billing)}.` : ''}`,
      'Your invoices, your receipts and your card are on Plan and billing.',
    ],
    action: 'Plan and billing',
  }),

  payment_failed: (to, school, { lastDay }) => toSchool(to, school, {
    subject: "We couldn't take your payment",
    heading: "We couldn't take your payment",
    preheader: 'Update your card on Plan and billing.',
    content: [
      `The payment for ${nameOf(school)} didn't go through. ${school.hasPlan ? 'On Plan and billing, choose Update card, and then Pay now.' : 'Add a card on Plan and billing, and then choose Pay now.'}`,
      lastDay ? AFTER_THAT(lastDay) : 'Everything goes on working meanwhile.',
    ],
    action: school.hasPlan ? 'Update your card' : 'Set up payment',
  }),

  read_only: (to, school) => toSchool(to, school, {
    subject: `${school.name} is now read-only`,
    heading: `${school.name} is now read-only`,
    preheader: 'Everything works again once payment is set up.',
    content: [
      `${school.hasPlan || school.past_due_since ? `We still couldn't take the payment for ${nameOf(school)}` : `There is still no card on file for ${nameOf(school)}`}, so nothing can be added or changed for now. Put it right on Plan and billing and everything works again.`,
      NOTHING_IS_DELETED,
    ],
    action: 'Plan and billing',
  }),
};

const schoolFacts = (school, extra = []) => facts([
  ['School', escapeHtml(school.name)],
  ['Link name', escapeHtml(school.code.toLowerCase())],
  ['Plan', school.plan ? escapeHtml(`${planOf(school.plan).name}${HOW_OFTEN[school.billing_interval] ? `, ${HOW_OFTEN[school.billing_interval]}` : ''}`) : null],
  ['Students', String(school.billing_students)],
  ...extra,
]);
const news = (school, kind, title, text, extra) => tellOwner({
  kind: `billing-${kind}:${school.code}`, pushKind: 'school_billing', title, preheader: text, content: paragraph(escapeHtml(text)) + schoolFacts(school, extra), push: text,
});

// Where a school that cancelled stands, by billingOf's state: at the end of what
// it paid for or at once, with days of its own trial left or not.
const WHAT_NOW = {
  active: () => 'It keeps working until the end of what it paid for.',
  trial: ({ lastDay }) => `It is back on its free trial, which ends on ${day(lastDay)}.`,
  grace: ({ readOnlyFrom }) => `Its free trial is over, and it becomes read-only on ${day(readOnlyFrom)} unless it chooses a plan.`,
  past_due: () => "It asked to stop at the end of this period, and its last payment didn't go through.",
  read_only: () => 'Its plan is over and it is read-only now.',
};

const OWNER_NEWS = {
  chose: (school, { firstChargeOn }) => news(school, 'chose', `${school.name} chose a plan (first charge on ${day(firstChargeOn)})`, 'Its free trial goes on until then, with the limits of a trial.'),
  paid: (school) => news(school, 'paid', `${school.name} paid`, 'Its first payment went through.'),
  canceled: (school, billing) => {
    const paid = Boolean(school.subscription_first_paid_at);
    return news(school, 'canceled', `${school.name} cancelled its plan`, `${paid ? '' : 'It had not been charged yet. '}${WHAT_NOW[billing.state](billing)}`,
      paid && billing.state === 'active' && billing.lastDay ? [['Works until the end of', day(billing.lastDay)]] : []);
  },
  read_only: (school) => news(school, 'read-only', `${school.name} is now read-only`, school.hasPlan ? "Its payment didn't go through." : 'It has no plan. You can extend its trial.'),
  over_plan: (school) => news(school, 'over-plan', `${school.name} outgrew its plan`, `It has ${school.billing_students} students. Nothing is blocked, and its administrators are asked to move up.`),
};

// About a founder school whose price was agreed on.
const agreedNews = (school, kind, title, text, extra = []) => tellOwner({
  kind: `billing-${kind}:${school.code}`, pushKind: 'school_billing', title, preheader: text, push: text,
  content: paragraph(escapeHtml(text)) + facts([['School', escapeHtml(school.name)], ['Link name', escapeHtml(school.code.toLowerCase())], ['Agreed', escapeHtml(agreedTerms(school))], ...extra]),
});
const NOT_CHARGED = 'Nothing is charged for a month that began before the card was added, except the one it was added in.';
const HELD = (school) => (school.billing_enforced ? '' : ' Nothing is blocked.');
const AGREED_NEWS = {
  card_saved: (school, { nextCharge, missed }) => agreedNews(school, 'set-up', `${school.name} set up payment`, `${nextCharge ? `Its next charge is on ${day(nextCharge.on)}.` : 'Nothing more is to be charged.'}`,
    missed.length ? [['Not charged', escapeHtml(`${missed.map(monthName).join(', ')}: there was no card yet`)]] : []),
  first_payment: (school) => agreedNews(school, 'paid', `${school.name} paid`, 'Its first payment went through.'),
  no_card: (school) => agreedNews(school, 'no-card', `${school.name} hasn't set up payment`, `Its first billed month has begun and there is no card on file. Its administrators are reminded in SchoolMule.${HELD(school)} ${NOT_CHARGED}`),
  no_terms: (school) => agreedNews(school, 'no-terms', `${school.name} has no agreed price`, 'Billing is started for it, and its prices are gone from SchoolMule. Stripe goes on with the ones it has, and a school without a card can\'t add one. Write them down again under Billing.'),
  payment_failed: (school) => agreedNews(school, 'late', `${school.name}'s payment failed`, `Its administrators are asked to update the card.${HELD(school)}`),
  plan_ended: (school) => agreedNews(school, 'ended', `${school.name}'s plan ended in Stripe`, `Nothing more is charged until the school adds a card again.${HELD(school)} To end it for good, choose Stop billing.`),
  read_only: (school) => agreedNews(school, 'read-only', `${school.name} is now read-only`, 'You chose that for when it doesn\'t pay. You can turn that off.'),
};

const PROBLEMS = {
  second_subscription: {
    title: 'A school is paying twice',
    text: 'It started a second subscription while the first is still running. Only the first one counts in SchoolMule. Cancel and refund the second one in Stripe.',
  },
  not_needed: {
    title: 'A school that pays nothing has a subscription',
    text: 'It is exempt, or one of your own schools, and Stripe is charging it. Cancel the subscription in Stripe if that is not meant.',
  },
  subscription_gone: {
    title: "A school's subscription is gone from Stripe",
    text: 'Stripe no longer has it, so nothing is charged. SchoolMule has written it down as ended today, and the school can choose a plan again.',
  },
  plan_by_hand: {
    title: "A school's subscription was made by hand",
    text: "It isn't billed on the 1st, so the prices agreed with the school can't be put on it, and nothing was changed. Cancel it in Stripe: the school can then add its card in SchoolMule.",
  },
  plan_changed_by_hand: {
    title: 'An agreed plan was changed by hand in Stripe',
    text: 'It had more than one line, or a quantity. It is as agreed again, and a discount on it went with that. Look at its next invoice in Stripe: what was added there may still be on it.',
  },
  discount_by_hand: {
    title: 'An agreed plan has a discount in Stripe',
    text: "The school is charged less than what was agreed. If you meant that, leave it. It goes the next time you change the school's prices.",
  },
  customer_deleted: {
    title: "A school's customer was deleted in Stripe",
    text: "Its card and its plan went with it, and nothing is charged. SchoolMule doesn't make a new one by itself, because a month the school has paid for could be charged again. In Observe, choose Forget Stripe customer and check the first month of its prices. Then the school can add its card.",
  },
  invoice_stuck: {
    title: "A school's invoice can't be sent",
    text: 'Stripe could not finish it, so the card is not charged. With tax on, that is usually an address Stripe can\'t place. Ask the school to check its billing address on Plan and billing, then finish the invoice in Stripe.',
  },
  event_failed: {
    title: 'A Stripe event could not be handled',
    text: 'It would fail every time, so it was put aside and Stripe will not send it again. Look it up in Stripe by its id and check that the school it is about looks right in SchoolMule.',
  },
  customer_mismatch: {
    title: "A subscription doesn't match its school",
    text: 'The subscription, its customer and the school in SchoolMule do not agree on whose it is, so no school was changed. Check the "school" label on both in Stripe.',
  },
  unknown_school: {
    title: 'A subscription for no school',
    text: 'Stripe has a subscription that names no school on SchoolMule, so no school was changed. It needs a "school" label (metadata) with the school\'s code.',
  },
};

/** Something about money the owner has to look at: not held back by the hour's limit. */
const noticeProblem = (problem, { subscriptionId = null, eventId = null, school = null }) => {
  const { title, text } = PROBLEMS[problem];
  return tellOwner({
    kind: `billing-problem:${problem}:${subscriptionId ?? eventId ?? school}`,
    pushKind: 'school_billing',
    title,
    preheader: text,
    content: paragraph(escapeHtml(text)) + facts([
      ['School', school && escapeHtml(school.toLowerCase())], ['Subscription', subscriptionId && escapeHtml(subscriptionId)],
      ['Event', eventId && escapeHtml(eventId)],
    ]),
    push: text,
    urgent: true,
  });
};

const NAMED = 20;

/**
 * Stripe has never had these schools' customers (unknownCustomers.js).
 * @param {{ schools: string[], news: string[], of: number }} what all of them, those not told of yet, and
 *   how many schools have a customer
 */
const noticeUnknownCustomers = ({ schools, news: added, of }) => {
  const one = schools.length === 1;
  const text = `Nothing was changed at ${one ? 'the school' : 'these schools'}. Check that the Stripe key is for the right account and mode. Until then nobody's payments are noticed.`;
  const names = schools.slice(0, NAMED).map((code) => code.toLowerCase()).join(', ');
  return tellOwner({
    // Other schools are other news, also on the same day.
    kind: `billing-problem:unknown_customers:${createHash('sha256').update(added.join()).digest('hex').slice(0, 16)}`,
    pushKind: 'school_billing',
    title: one ? "Stripe doesn't know a school's customer" : `Stripe doesn't know the customers of ${schools.length} schools`,
    preheader: text,
    content: paragraph(escapeHtml(text)) + facts([
      ['Affected', `${schools.length} of the ${of} ${of === 1 ? 'school' : 'schools'} with a customer in Stripe`],
      ['Link names', escapeHtml(schools.length > NAMED ? `${names} and ${schools.length - NAMED} more` : names)],
    ]),
    push: text,
    urgent: true,
  });
};

module.exports = { SCHOOL_EMAILS, OWNER_NEWS, AGREED_EMAILS, AGREED_NEWS, PROBLEMS, noticeProblem, noticeUnknownCustomers };
