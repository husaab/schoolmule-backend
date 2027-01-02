// services/listImport/invites.js
//
// Emails the staff and parents an import made, when the admin asks: the ordinary
// invitation (services/invites/sendInvite.js), counted against a trial school's
// daily limit like any other. A staff account made today was counted when it was
// made; a parent's is counted here, so a long list goes out over a few days. Each
// account is claimed before its email goes out, and the import is held until the
// last one has: a second press, or an undo, is refused meanwhile.

const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const adminUserQueries = require('../../queries/adminUser.queries');
const { sendInvite, inviterName } = require('../invites/sendInvite');
const { takeInvite } = require('../invites/inviteCap');
const { inTransaction } = require('../../utils/transaction');
const { ImportError } = require('./readFiles');
const { batchRow, uninvitedPeople } = require('./batches');

const GAP_MS = 600; // between two emails: the provider's limit (as services/messageNotifier.js)
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Held anew before each email, and let go at the end. A server that stops in between holds it no longer than this.
const HELD = "NOW() + INTERVAL '2 minutes'";
const hold = `UPDATE import_batches SET busy_until = ${HELD} WHERE batch_id = $1
  RETURNING (applied_at AT TIME ZONE 'America/Toronto')::date = (NOW() AT TIME ZONE 'America/Toronto')::date AS "madeToday"`;
const release = 'UPDATE import_batches SET busy_until = NULL WHERE batch_id = $1';
const busy = () => new ImportError(409, 'BUSY_WITH_BATCH', 'This import is being undone, or its invitations are on their way. Try again in a minute.');

/** Takes the import for as long as its invitations go out. -> whether its accounts were made today */
async function take(school, batchId) {
  try {
    return await inTransaction(async (client) => {
      const batch = await batchRow(client, school, batchId, { lock: 'NOWAIT' });
      if (batch.status !== 'applied') throw new ImportError(409, 'NOT_APPLIED', batch.status === 'draft' ? 'Bring these lists in first.' : 'This import was undone.');
      if (batch.busy) throw busy();
      return (await client.query(hold, [batchId])).rows[0].madeToday;
    });
  } catch (err) {
    throw err.code === '55P03' ? busy() : err; // somebody has the row: an undo
  }
}

const claim = `
  UPDATE import_records r SET invited_at = NOW() FROM import_batches b
   WHERE r.batch_id = $1 AND r.entity = 'user' AND r.entity_id = $2 AND r.invited_at IS NULL
     AND b.batch_id = r.batch_id AND b.status = 'applied'`;
const letGo = "UPDATE import_records SET invited_at = NULL WHERE batch_id = $1 AND entity = 'user' AND entity_id = $2";

/**
 * POST /batches/:id/invites
 * @param {number} [p.most]  how many people this call gets to; without it, all of them
 * @returns {Promise<{ sent: number, refused: number, left: number, full: boolean }>}  refused: today's limit is reached (full), or the email couldn't be sent;
 *   they can be tried again. left: who this call didn't get to
 * @throws {ImportError} 409 BUSY_WITH_BATCH while it is being undone or its invitations are going out
 */
async function sendBatchInvites({ school, batchId, userId, most, gapMs = GAP_MS }) {
  const madeToday = await take(school, batchId);
  try {
    return await sendAll({ school, batchId, userId, gapMs, madeToday, most: Number.isInteger(most) && most > 0 ? most : Infinity });
  } finally {
    await db.query(release, [batchId]);
  }
}

async function sendAll({ school, batchId, userId, gapMs, madeToday, most }) {
  const everyone = await uninvitedPeople(school, batchId);
  const people = everyone.slice(0, most);
  const invitedBy = people.length ? await inviterName(userId) : null;
  let sent = 0;
  let refused = 0;
  let full = false;
  for (const [i, user] of people.entries()) {
    await db.query(hold, [batchId]);
    const { rowCount: mine } = await db.query(claim, [batchId, user.user_id]);
    if (!mine) continue;
    const counted = madeToday && user.role !== 'PARENT';
    if (!counted && !(await takeInvite(school))) {
      full = true;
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
  return { sent, refused, left: everyone.length - people.length, full };
}

module.exports = { sendBatchInvites };
