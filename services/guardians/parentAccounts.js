// services/guardians/parentAccounts.js
//
// Makes parents' accounts and links people to their children, for everything in
// the office that does it: a list of parents (services/listImport/apply.js), the
// parents on the student files (onFile.js) and Add a parent on the Users page.
// Always inside the caller's transaction. Nobody is emailed here.
//
// Once a child has one guardian row, the rows decide who gets the emails, and no
// longer the mother and father on the student's file. So the file's parents
// become rows first (as a teacher's message and parent-teacher meetings do), and
// only then is anybody linked.

const q = require('../../queries/guardians.queries');
const { addressHolders } = require('../account/addressTaken');

const asText = (rows) => JSON.stringify(rows);

/**
 * Who has each of these addresses, as far as a parent's account goes. Staff who
 * have joined may have a child at the school; a student is nobody's parent, with
 * an account or only an address of their own on their file.
 * @returns {Promise<Map<string, { userId: string, name: string } | { owner: true } | { elsewhere: true } | { student: true } | { closed: true } | { newStaff: true }>>}
 *   by address in lower case. userId: an account of this school that can be linked, and whose it is (sameName.js). closed: archived, or waiting for approval.
 *   newStaff: a staff account nobody has set up yet. A free address isn't in it.
 */
async function whoHolds(emails, school, client) {
  if (!emails.length) return new Map();
  const as = ({ owner, accounts = [] }) => {
    if (owner) return { owner: true };
    const mine = accounts.find((a) => a.school === school);
    if (!mine) return { elsewhere: true };
    if (mine.role === 'STUDENT') return { student: true };
    if (mine.closed) return { closed: true };
    return mine.role !== 'PARENT' && mine.invitePending ? { newStaff: true } : { userId: mine.userId, name: mine.name };
  };
  const held = new Map([...await addressHolders(emails, client)].map(([email, holder]) => [email, as(holder)]));
  const { rows } = await client.query(q.selectStudentsOwnAddresses, [school, emails.map((e) => e.trim().toLowerCase()).filter((e) => !held.has(e))]);
  return new Map([...rows.map((r) => [r.email, { student: true }]), ...held]);
}

/**
 * Accounts nobody has signed in to yet, as Invite on the Users page makes them.
 * @param {Array<{ email: string, first: string, last: string, phone?: string|null }>} people  each address once, and free (services/account/addressTaken.js)
 * @returns {Promise<Map<string, string>>} email -> user_id
 */
async function makeParentAccounts(client, school, people) {
  if (!people.length) return new Map();
  const { rows } = await client.query(q.insertParentAccounts, [asText(people.map(({ email, first, last, phone }) => ({ email, first, last, phone: phone ?? null }))), school]);
  return new Map(rows.map((r) => [r.email, r.user_id]));
}

/**
 * Links accounts to children. A row that is there for that address gets the
 * account and keeps its name and relation; otherwise one is made.
 * @param {string} school
 * @param {Array<{ studentId: string, userId: string, email: string, name?: string, phone?: string|null, relation: string }>} links
 *   email: the account's own address. One the office took off a child is theirs again: only for somebody who was put
 *   back on purpose. Lists leave such a child out before they get here (listImport/planParents.js, onFile.js).
 * @returns {Promise<{ added: Array<{ linkId, userId }>, linked: Array<{ linkId, userId }> }>}  not in either: who was linked already
 */
async function linkParents(client, school, links) {
  if (!links.length) return { added: [], linked: [] };
  // One at a time in a school: two at once would each make the file's rows, and the same link twice.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`guardian-links:${school}`]);
  const studentIds = [...new Set(links.map((l) => l.studentId))];
  await client.query(q.deleteStaleFileGuardiansOf, [studentIds]);
  await client.query(q.insertGuardianRowsFromFileOf, [studentIds]);
  const wanted = asText(links.map(({ studentId, userId, email, name, phone, relation }) => ({ student_id: studentId, user_id: userId, email, name: name || null, phone: phone ?? null, relation })));
  const toLinks = ({ rows }) => rows.map((r) => ({ linkId: r.parent_student_link_id, userId: r.parent_id }));
  const linked = toLinks(await client.query(q.linkRowsByAddress, [wanted]));
  const added = toLinks(await client.query(q.insertMissingLinks, [wanted, school]));
  await client.query(q.forgetRemovals, [wanted]);
  return { added, linked };
}

module.exports = { whoHolds, makeParentAccounts, linkParents };
