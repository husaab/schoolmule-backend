// services/schoolSignup/ticket.js
//
// The proof a founder carries between "this email is mine" and "make my
// school": a signed note naming one sign-up and its address. It opens nothing
// else. Like the parent email links (utils/emailLoginLink.js) it is a JWT
// signed with a key of its own, derived from JWT_SECRET, so it can never pass
// as a session, nor a session as a ticket. It dies after an hour, or as soon
// as its sign-up has a school (signups.signupFor).
//
// It travels in request and response bodies only: never in an address, a
// header or a log line.

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { TICKET_TTL_MINUTES } = require('./rules');

/** A signing key for one purpose. Throws without JWT_SECRET: a key made from nothing could be made by anyone. */
function keyFor(purpose) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not set');
  return crypto.createHmac('sha256', secret).update(purpose).digest('base64url');
}

const ticketKey = () => keyFor('school-signup');

/** @param {{ sid: string, email: string }} claims the sign-up's id and its proved address */
const signTicket = ({ sid, email }) => jwt.sign({ sid, email }, ticketKey(), { algorithm: 'HS256', expiresIn: `${TICKET_TTL_MINUTES}m` });

/** { sid, email } from a ticket, or null when it is forged, expired or something else. */
function readTicket(token) {
  if (typeof token !== 'string' || !token) return null;
  const key = ticketKey();
  try {
    const { sid, email } = jwt.verify(token, key, { algorithms: ['HS256'] });
    return sid && email ? { sid, email } : null;
  } catch {
    return null;
  }
}

module.exports = { keyFor, signTicket, readTicket };
