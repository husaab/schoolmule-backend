// controllers/billingWebhook.controller.js
//
// Stripe telling us about schools paying SchoolMule. Public: what proves an
// event is Stripe's signature over the exact bytes, made with this endpoint's
// own secret (BILLING_STRIPE_WEBHOOK_SECRET; two, comma-separated, while one is
// being replaced). Families paying schools have an endpoint of their own.
//
// 200: handled, handled before, impossible to handle, or none of our business.
// 400: not Stripe's. 5xx: not handled, so that Stripe sends it again. Nothing
// of an event but its id and type is ever logged.

const logger = require('../logger');
const { bareError } = require('../utils/bareError');
const signature = require('../services/payments/webhookSignature'); // the check alone: it holds no secret
const { billingOn } = require('../services/billing/rules');
const { columnsMissing } = require('../services/billing/columns');
const { clientFromEnv } = require('../services/billing/stripe');
const events = require('../services/billing/events');

const TOLERANCE_SECONDS = 5 * 60;
// Stripe waits for the answer, and asks again when there is none.
const STRIPE_TIMEOUT_MS = 6_000;
const secretsFromEnv = () => String(process.env.BILLING_STRIPE_WEBHOOK_SECRET || '').split(',').map((s) => s.trim()).filter(Boolean);

const received = (res) => res.status(200).json({ received: true });
const refuse = (res, status, message) => res.status(status).json({ status: 'failed', message });

function readEvent(rawBody) {
  let event;
  try { event = JSON.parse(rawBody.toString('utf8')); } catch { return null; }
  const ok = /^evt_[A-Za-z0-9_]+$/.test(String(event?.id)) && typeof event.type === 'string' && typeof event.livemode === 'boolean';
  return ok ? event : null;
}

// POST /api/billing/stripe/webhook
const receive = async (req, res) => {
  // Switched on, and its migration forgotten: these events will be wanted.
  if (process.env.BILLING === 'on' && columnsMissing()) return refuse(res, 503, 'Billing is not set up on this server');
  if (!billingOn()) return received(res);
  const secrets = secretsFromEnv();
  const stripe = clientFromEnv({ timeoutMs: STRIPE_TIMEOUT_MS });
  if (!stripe || !secrets.length) {
    logger.error({ hasKey: Boolean(stripe), hasSecret: secrets.length > 0 }, 'Billing: a Stripe event arrived but this server is not set up for it');
    return refuse(res, 503, 'Billing is not set up on this server');
  }

  try {
    signature.verify({ rawBody: req.body, header: req.get('stripe-signature'), secrets, toleranceSeconds: TOLERANCE_SECONDS });
  } catch (err) {
    logger.warn({ reason: err.message }, 'Billing: an event with a bad signature was refused');
    return refuse(res, 400, 'Invalid signature');
  }
  const event = readEvent(req.body);
  if (!event) return refuse(res, 400, 'Invalid event');

  // Not ours: test events at a live server (and the reverse), a type we don't
  // use, or something on a school's own Stripe account, where anybody could
  // name any school.
  if (event.livemode !== stripe.livemode || event.account || !events.handles(event.type)) return received(res);

  try {
    await events.handleEvent(event, stripe);
    return received(res);
  } catch (err) {
    logger.error({ err: bareError(err), eventId: event.id, type: event.type }, 'Billing: an event could not be handled; Stripe will send it again');
    return refuse(res, 500, 'Could not handle the event');
  }
};

module.exports = { receive };
