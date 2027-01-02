// services/guardians/onFile.js
//
// "Invite the parents on your student files": everyone whose address is on a
// child's file, or on a guardian row, with no account on that child yet. The
// office looks at the list and presses once; the page sends them a few at a
// time. The children are always worked out here, never taken from the page, and
// somebody who was invited is not on the list any more, so a second press does
// nothing twice. An address the office took off a child is not on it either.

const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const { inTransaction } = require('../../utils/transaction');
const { cleanPhone } = require('../../utils/phone');
const q = require('../../queries/guardians.queries');
const adminUserQueries = require('../../queries/adminUser.queries');
const schoolYearQueries = require('../../queries/schoolYear.queries');
const { takeInvite, invitesLeft } = require('../invites/inviteCap');
const { sendInvite, inviterName } = require('../invites/sendInvite');
const { whoHolds, makeParentAccounts, linkParents } = require('./parentAccounts');
const { couldBeTheSame } = require('./sameName');

const MAX_AT_ONCE = 10; // people in one request: about ten seconds
const GAP_MS = 600; // between two emails: the provider's limit (as services/messageNotifier.js)
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const activeYear = async (school) => (await db.query(schoolYearQueries.selectActiveYearBySchool, [school])).rows[0]?.school_year_id ?? null;

/** Why nobody can be invited with this address, in a word for the page, or null. */
const blockedBy = (holder, name) => (!holder ? null : holder.userId ? (couldBeTheSame(name, holder.name) ? null : 'OTHER_NAME') : holder.student ? 'STUDENT' : holder.closed ? 'CLOSED' : holder.newStaff ? 'NEW_STAFF' : 'TAKEN');

/** -> [{ email, name, phone, userId: string|null, blocked: string|null, children: [{ studentId, name, grade, relation }] }] by name */
async function readFiles(school, yearId, client = db) {
  const { rows } = await client.query(q.selectAddressesOnFile, [school, yearId]);
  const people = new Map();
  for (const r of rows) {
    const person = people.get(r.email) ?? { email: r.email, name: null, phone: null, children: [] };
    person.name ??= r.name;
    person.phone ??= r.phone;
    person.children.push({ studentId: r.student_id, name: r.student_name, grade: r.grade, relation: r.relation || 'Guardian' });
    people.set(r.email, person);
  }
  const holders = await whoHolds([...people.keys()], school, client);
  return [...people.values()]
    .map((p) => { const holder = holders.get(p.email); return { ...p, name: p.name || p.email.split('@')[0], userId: holder?.userId ?? null, blocked: blockedBy(holder, p.name) }; })
    .sort((a, b) => a.name.localeCompare(b.name) || (a.email < b.email ? -1 : 1));
}

/**
 * GET /api/admin/users/parents-on-file, for the school's current year whatever year is selected.
 * @returns {Promise<{ parents: Array<{ email, name, hasAccount: boolean, blocked: 'TAKEN'|'STUDENT'|'CLOSED'|'NEW_STAFF'|'OTHER_NAME'|null, children: Array<{ name, grade }> }>, studentsWithoutEmail: number, invitesLeft: number|null }>}
 */
async function parentsOnFile(school) {
  const yearId = await activeYear(school);
  if (!yearId) return { parents: [], studentsWithoutEmail: 0, invitesLeft: null };
  const [people, { rows: [{ n }] }, left] = await Promise.all([readFiles(school, yearId), db.query(q.countWithoutAddress, [school, yearId]), invitesLeft(school)]);
  return {
    parents: people.map(({ email, name, userId, blocked, children }) => ({ email, name, hasAccount: userId !== null, blocked, children: children.map((c) => ({ name: c.name, grade: c.grade })) })),
    studentsWithoutEmail: n, invitesLeft: left,
  };
}

const splitName = (name) => { const [first, ...rest] = name.trim().split(/\s+/); return { first, last: rest.join(' ') }; };
const FULL = new Error('INVITES_FULL');

/** One person's account and links, all or none. -> the new account's id, or null for somebody who had one */
const bringIn = (school, person) => inTransaction(async (client) => {
  let { userId } = person;
  if (!userId) {
    if (!(await takeInvite(school, client))) throw FULL;
    const { email, name, phone } = person;
    userId = (await makeParentAccounts(client, school, [{ email, ...splitName(name), phone: phone && cleanPhone(phone) }])).get(email);
  }
  await linkParents(client, school, person.children.map(({ studentId, relation }) => ({ studentId, userId, email: person.email, name: person.name, phone: person.phone, relation })));
  return person.userId ? null : userId;
});

/**
 * POST /api/admin/users/invite-parents { emails }
 * @returns {Promise<Array<{ email: string, status: 'invited'|'linked'|'not_sent'|'skipped'|'full'|'failed' }>>}
 *   linked: had an account, and has the children now. not_sent: the account is there, its email couldn't be sent (Resend invite).
 *   skipped: not on the list any more, or an address nobody can be invited with. full: a trial school's invites for today are used up.
 */
async function inviteParentsOnFile({ school, emails, userId, gapMs = GAP_MS }) {
  const yearId = await activeYear(school);
  const onFile = new Map((yearId ? await readFiles(school, yearId) : []).map((p) => [p.email, p]));
  const invitedBy = await inviterName(userId);
  const results = [];
  let sent = 0;
  for (const email of new Set(emails.map((e) => String(e).trim().toLowerCase()))) {
    const person = onFile.get(email);
    const say = (status) => results.push({ email, status });
    if (!person || person.blocked) { say('skipped'); continue; }
    let made;
    try {
      made = await bringIn(school, person);
    } catch (err) {
      if (err === FULL) { say('full'); continue; }
      if (err.code === '23505') { say('skipped'); continue; } // the same press twice, or somebody took the address just now
      logger.error({ err: bareError(err), school }, 'Parents on file: no account could be made');
      say('failed');
      continue;
    }
    if (!made) { say('linked'); continue; }
    try {
      if (sent) await sleep(gapMs);
      sent += 1;
      await sendInvite({ user: { user_id: made, email, first_name: splitName(person.name).first, school, role: 'PARENT' }, invitedBy });
      say('invited');
    } catch (err) {
      logger.error({ err: bareError(err), userId: made }, 'Parents on file: an invitation could not be sent');
      await db.query(adminUserQueries.deleteTokensForUser, [made]);
      say('not_sent');
    }
  }
  return results;
}

module.exports = { MAX_AT_ONCE, parentsOnFile, inviteParentsOnFile };
