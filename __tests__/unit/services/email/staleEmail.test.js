// services/email/staleEmail.js: which email is a receipt, and that every queue
// is asked. The seven days themselves are tested on the real queues
// (__tests__/integration/services/sendingGate.test.js).
const { RECEIPT_KINDS, skipStale } = require('../../../../services/email/staleEmail');
const payments = require('../../../../services/payments/emails');
const shop = require('../../../../services/shop/orderEmails');

it('receipts are the kinds the payments and the shop send under those names', () => {
  expect([...RECEIPT_KINDS].sort()).toEqual([payments.KINDS.receipt, payments.KINDS.refund, shop.KINDS.received].sort());
});

it("asks each of the four queues, for that school's email alone, and says how many", async () => {
  const query = jest.fn().mockResolvedValue({ rowCount: 2 });
  expect(await skipStale({ query }, 'MAPLEGROVE')).toBe(8);
  expect(query.mock.calls.map(([sql]) => /UPDATE (\w+)/.exec(sql)[1])).toEqual(['email_outbox', 'message_email_jobs', 'announcement_email_jobs', 'classroom_email_jobs']);
  for (const [, params] of query.mock.calls) expect(params.slice(0, 2)).toEqual(['MAPLEGROVE', 7]);
});
