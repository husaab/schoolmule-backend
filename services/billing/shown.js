// services/billing/shown.js
//
// What Stripe last said about a school's bill, kept for a few seconds: the page
// asks again and again while it waits for a payment. Forgotten when anything
// about the school's subscription is written, or changed from here.

const KEEP_MS = 5_000;
const kept = new Map(); // code, or code/tax (tax.js) -> { at, of, view }

/** @param {string} of what it was asked for: another customer, subscription or status is another question */
const recall = (code, of) => {
  const hit = kept.get(code);
  return hit && hit.of === of && Date.now() - hit.at < KEEP_MS ? hit.view : null;
};
const keep = (code, of, view) => { kept.set(code, { at: Date.now(), of, view }); return view; };
const forget = (code) => { if (code === undefined) kept.clear(); else [code, `${code}/tax`].forEach((key) => kept.delete(key)); };

module.exports = { recall, keep, forget };
