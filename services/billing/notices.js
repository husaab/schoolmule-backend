// services/billing/notices.js
//
// Which billing emails a school, and SchoolMule's owner about it, should have
// had by now, and sending the ones they haven't. What is due follows from the
// school's row alone, so the webhook (a payment just went through or failed)
// and the daily worker (time went by) ask the same question, and either can
// send what the other missed.
//
// billing_notices makes each go once: a trial's by the day it ends, so they go
// again after the owner extends it; a plan's by its subscription; a failed
// payment's and read-only's until the school is out of trouble.

const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const { torontoDay } = require('../schools/defaults');
const { billingOf, hasLiveSubscription, everPaid, isAgreed } = require('./state');
const { nextCharge, missedMonths, monthOf, centsIn, anchorOf } = require('./agreed');
const { billingOn, isOverPlan, BANNER_FROM_DAYS_LEFT } = require('./rules');
const { getSchoolBilling } = require('./billing');
const { SCHOOL_EMAILS, OWNER_NEWS, AGREED_EMAILS, AGREED_NEWS } = require('./emails');

const NO_CARD_DAYS = 7;
const TROUBLE = ['payment_failed', 'read_only', 'owner:read_only', 'owner:payment_failed'];
const inTrouble = (state) => ['past_due', 'read_only', 'payment_failed'].includes(state);

/** @returns {{ kind: string, email?: string, news?: string }[]} `email` for the school, `news` for the owner. Pure. */
function due(school, now) {
  const { state, daysLeft, trialEndsAt, until, firstChargeOn } = billingOf(school, now);
  // A suspended school is the owner's doing, and hears nothing about its bill.
  if (school.status !== 'active' || state === 'exempt') return [];
  if (isAgreed(school)) return dueOfAgreed(school, now);
  const list = [];
  const trialDay = () => torontoDay(trialEndsAt);
  if (state === 'trial' && daysLeft <= BANNER_FROM_DAYS_LEFT) list.push({ kind: `trial_ending:${trialDay()}`, email: 'trial_ending' });
  if (state === 'grace') list.push({ kind: `trial_ended:${trialDay()}`, email: 'trial_ended' });
  if (state === 'past_due' && until) list.push({ kind: 'payment_failed', email: 'payment_failed' });
  if (state === 'read_only') list.push({ kind: 'read_only', email: 'read_only' }, { kind: 'owner:read_only', news: 'read_only' });

  const id = school.stripe_subscription_id;
  // Chosen in the free trial, and the card not charged yet; then its first payment.
  if (firstChargeOn) list.push({ kind: `plan_chosen:${id}`, email: 'plan_chosen' }, { kind: `owner:chose:${id}`, news: 'chose' });
  if (school.subscription_status === 'active' && school.subscription_first_paid_at) {
    list.push({ kind: `plan_started:${id}`, email: 'plan_started' }, { kind: `owner:paid:${id}`, news: 'paid' });
  }
  if (id && (school.subscription_status === 'canceled' || school.cancel_at_period_end)) list.push({ kind: `owner:canceled:${id}`, news: 'canceled' });
  if (hasLiveSubscription(school) && isOverPlan(school.plan, school.billing_students)) list.push({ kind: `owner:over_plan:${school.plan}`, news: 'over_plan' });
  return list;
}

/** The same for a founder school whose price was agreed on: from the day the owner started billing. Pure. */
function dueOfAgreed(school, now) {
  const { state, lastDay } = billingOf(school, now);
  const list = [];
  const both = (kind, name) => list.push({ kind, email: name }, { kind: `owner:${kind}`, news: name });
  const id = school.stripe_subscription_id;
  const start = new Date(school.billing_started_at).getTime();

  // Started again after it was stopped, it is asked again.
  if (state === 'invited') list.push({ kind: `set_up_payment:${start}`, email: 'set_up_payment' });
  if (state === 'invited' && lastDay) list.push({ kind: `set_up_by:${lastDay}`, email: 'set_up_by' });
  // The owner, who has just started it or knows when it begins: once a week of it has gone by.
  const since = Math.max(start, school.billing_first_month ? anchorOf(school.billing_first_month) * 1000 : 0);
  if (state === 'invited' && now - since >= NO_CARD_DAYS * 86_400_000 && centsIn(school.billing_terms ?? [], monthOf(now))) {
    list.push({ kind: `owner:no_card:${start}`, news: 'no_card' });
  }
  if (state === 'payment_failed' || state === 'past_due') both('payment_failed', 'payment_failed');
  if (state === 'read_only') both('read_only', 'read_only');

  if (hasLiveSubscription(school)) {
    if (school.subscription_first_paid_at) both(`first_payment:${id}`, 'first_payment');
    // Nothing is charged yet and nothing is on its way: the card alone.
    else if (state === 'active' && !school.subscription_amount_cents) list.push({ kind: `card_saved:${id}`, email: 'card_saved' });
    list.push({ kind: `owner:card_saved:${id}`, news: 'card_saved' });
  } else if (id && school.subscription_status === 'canceled' && [school.past_due_since, school.current_period_end].some((at) => at && new Date(at) > start)) {
    list.push({ kind: `owner:plan_ended:${id}`, news: 'plan_ended' });
  }
  return list;
}

/** What the emails to and about such a school name besides billingOf's days. */
function agreedFacts(school, now) {
  const terms = school.billing_terms ?? [];
  if (!terms.length) return { nextCharge: null, missed: [] };
  // The month its card was there for first: this one, when it is only being told of now.
  return { nextCharge: nextCharge(terms, now), missed: hasLiveSubscription(school) ? missedMonths(terms, monthOf(now)) : [] };
}

// Its full administrators: they are who can choose a plan.
const selectAdmins = `
  SELECT DISTINCT lower(trim(email)) AS email FROM users
  WHERE school::text = $1 AND role::text = 'ADMIN' AND staff_role_id IS NULL AND is_archived IS NOT TRUE
    AND is_verified IS TRUE AND is_verified_school IS TRUE AND trim(COALESCE(email, '')) <> ''
  ORDER BY 1 LIMIT 50`;

const claim = `
  INSERT INTO billing_notices (school, kind, sent_on) VALUES ($1, $2, (NOW() AT TIME ZONE 'America/Toronto')::date)
  ON CONFLICT (school, kind) DO NOTHING RETURNING kind`;
const release = 'DELETE FROM billing_notices WHERE school = $1 AND kind = ANY($2::text[])';

/** Send a school's due notices that haven't gone. Never throws. */
async function sendDueNotices(code, now = new Date()) {
  if (!billingOn()) return;
  try {
    const row = await getSchoolBilling(code);
    if (!row) return;
    const agreed = isAgreed(row);
    const billing = agreed ? { ...billingOf(row, now), ...agreedFacts(row, now) } : billingOf(row, now);
    const [emails, toOwner] = agreed ? [AGREED_EMAILS, AGREED_NEWS] : [SCHOOL_EMAILS, OWNER_NEWS];
    const school = { ...row, hasPlan: hasLiveSubscription(row), everPaid: everPaid(row) };
    if (!inTrouble(billing.state)) await db.query(release, [code, TROUBLE]);

    let admins = null;
    for (const { kind, email, news } of due(school, now)) {
      if (email) {
        admins ??= (await db.query(selectAdmins, [code])).rows.map((r) => r.email);
        if (!admins.length) continue; // nobody to tell yet
      }
      const { rows } = await db.query(claim, [code, kind]);
      if (!rows.length) continue;
      const sent = email ? await emails[email](admins, school, billing) : await toOwner[news](school, billing);
      // Not sent: the next look tries again.
      if (!sent) await db.query(release, [code, [kind]]);
    }
  } catch (err) {
    logger.error({ err: bareError(err), school: code }, "Billing: a school's notices failed");
  }
}

module.exports = { due, sendDueNotices };
