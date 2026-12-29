// services/listImport/invites.js
//
// Emails the staff an import made, when the admin asks: the ordinary invitation
// (services/invites/sendInvite.js), counted against a trial school's daily
// limit like any other. Each account is claimed before its email goes out, so
// pressing twice, or two people pressing, sends each person one.

const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const adminUserQueries = require('../../queries/adminUser.queries');
const { sendInvite, inviterName } = require('../invites/sendInvite');
const { takeInvite } = require('../invites/inviteCap');
const { ImportError } = require('./readFiles');
const { batchRow, uninvitedStaff } = require('./batches');

const GAP_MS = 600; // between two emails: the provider's limit (as services/messageNotifier.js)
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const claim = `
  UPDATE import_records r SET invited_at = NOW() FROM import_batches b
   WHERE r.batch_id = $1 AND r.entity = 'user' AND r.entity_id = $2 AND r.invited_at IS NULL
     AND b.batch_id = r.batch_id AND b.status = 'applied'`;
const letGo = "UPDATE import_records SET invited_at = NULL WHERE batch_id = $1 AND entity = 'user' AND entity_id = $2";

/**
 * POST /batches/:id/invites
 * @returns {Promise<{ sent: number, refused: number }>}  refused: today's limit is reached, or the email couldn't be sent; they can be tried again
 */
async function sendBatchInvites({ school, batchId, userId, gapMs = GAP_MS }) {
  const batch = await batchRow(db, school, batchId);
  if (batch.status !== 'applied') throw new ImportError(409, 'NOT_APPLIED', batch.status === 'draft' ? 'Bring these lists in first.' : 'This import was undone.');

  const people = await uninvitedStaff(school, batchId);
  const invitedBy = people.length ? await inviterName(userId) : null;
  let sent = 0;
  let refused = 0;
  for (const [i, user] of people.entries()) {
    const { rowCount: mine } = await db.query(claim, [batchId, user.user_id]);
    if (!mine) continue; // another press has them
    if (!(await takeInvite(school))) {
      await db.query(letGo, [batchId, user.user_id]);
      refused += people.length - i;
      break;
    }
    if (sent) await sleep(gapMs);
    try {
      await sendInvite({ user, invitedBy });
      sent += 1;
    } catch (err) {
      refused += 1;
      logger.error({ err: bareError(err), userId: user.user_id }, 'List import: an invitation could not be sent');
      // Its link never arrived: without these two the account would look invited.
      await db.query(adminUserQueries.deleteTokensForUser, [user.user_id]);
      await db.query(letGo, [batchId, user.user_id]);
    }
  }
  return { sent, refused };
}

module.exports = { sendBatchInvites };
