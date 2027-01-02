// services/listImport/planParents.js
//
// What a list of parents would do: who gets an account, and which children each
// of them is linked to. Pure; part of plan.js.
//
// A parent sees their child's marks, reports and messages, so a child is only
// ever one student: the name as the school has it (capitals, accents and the
// order of a "Last, First" aside), and the grade too when the list gives one.
// Anything less leaves the parent out and says why. An address is one person,
// however many rows it is in, and when it is somebody's with quite another name
// it was mistyped. Nobody's details are changed: someone who has an account
// already is only linked. A parent the office took off a child is never put back.

const { flat, clip } = require('./profile');
const { nameKey, readPersonName } = require('./values');
const { headingWords } = require('./headings');
const { readStaffName, splitHonorific } = require('./people');
const { listsBy } = require('./sameChild');
const { MAX_NAME, isEmail, readRows, said, emailOf, gradeOf } = require('./cells');
const { couldBeTheSame } = require('../guardians/sameName');

const PARENTS = ['parent', 'second'];
const MAX_PHONE = 100;

const MOTHER = /\b(?:mothers?|moms?|mums?|mere|maman)\b/;
const FATHER = /\b(?:fathers?|dads?|pere|papa)\b/;
const inWords = (text) => (/\bgrand/.test(text) ? 'Grandparent' : MOTHER.test(text) ? 'Mother' : FATHER.test(text) ? 'Father' : /\bguardian\b/.test(text) ? 'Guardian' : null);
/** "mom" -> Mother, "Step-father" as it is written, and nothing for an empty cell. */
function relationOf(raw) {
  const text = flat(said(raw));
  const words = headingWords(text);
  return (/\b(?:step|foster|in law)\b/.test(words) ? null : inWords(words)) || clip(text, 60) || null;
}

/** One child's cell as the ways it may be read: one child, several with something between them, and several with commas. */
const BETWEEN = /\s*(?:[;\n/&+]|\b(?:and|et)\b)\s*/i;
const OR_COMMAS = /\s*(?:[;,\n/&+]|\b(?:and|et)\b)\s*/i;
const partsOf = (text, between) => {
  const parts = text.split(between).map(flat).filter(Boolean);
  // "Test, Omar Sample" is one child, last name first. Never two, of whom the second is somebody else's.
  if (between === OR_COMMAS && parts.length === 2 && parts.some((part) => !/\s/.test(part))) return [];
  const { lastName } = readPersonName(parts.at(-1) ?? '');
  return parts.map((part) => (/\s/.test(part) || !lastName ? part : `${part} ${lastName}`)); // "Amina & Omar Test"
};

/** Finds the one student a list means. `children`: { name, grade, studentId } or { name, grade, made: place in the plan } */
function childFinder(children) {
  const byName = listsBy(children, (c) => nameKey(c.name));
  const one = (text, grade, order) => {
    const named = byName.get(nameKey(readPersonName(text, order).name)) || [];
    const fits = grade === undefined ? named : named.filter((c) => c.grade === grade);
    if (fits.length === 1) return { child: fits[0] };
    return { problem: [named.length === 0 ? 'CHILD_NOT_FOUND' : fits.length ? 'CHILD_SEVERAL' : 'CHILD_OTHER_GRADE', text] };
  };
  /** -> [{ child } | { problem: [code, what was written] }], one for each child in the cell */
  return (cell, grade, order) => {
    const whole = [one(flat(cell), grade, order)];
    // A name the school has, if not for certain, is never taken apart into others.
    if (whole[0].child || whole[0].problem[0] !== 'CHILD_NOT_FOUND') return whole;
    const read = (between) => { const parts = partsOf(cell, between); return parts.length < 2 ? [] : parts.map((part) => one(part, undefined, order)); }; // one grade says nothing of two children
    const several = read(BETWEEN);
    if (several.some((found) => found.child)) return several;
    // A comma is in one child's name as often as between two, so then it takes all of them.
    const listed = read(OR_COMMAS);
    return listed.length && listed.every((found) => found.child) ? listed : whole;
  };
}

/** What a heading says a parent of this sheet is: "Mother's email" -> Mother. */
const relationInHeadings = (sheet, who) => {
  const said = sheet.columns.filter((c) => c.heading && new RegExp(`^${who}(?:Name|FirstName|Email)$`).test(sheet.mapping[c.index] ?? '')).map((c) => inWords(headingWords(c.heading)));
  return said.find(Boolean) ?? null;
};

/** One parent of a row: { email, first, last, phone, relation, wrong } or null when the row says nothing of them. */
function parentFrom(get, who, sheet) {
  const field = (name) => said(flat(get(`${who}${name}`)));
  const [whole, beside = ''] = (/^([^()]+)\(([^()]*)\)$/.exec(field('Name')) ?? [null, field('Name')]).slice(1).map(flat); // "Layla Test (mom)"
  const { first, last } = whole ? readStaffName(whole, sheet.nameOrder) : { first: splitHonorific(field('FirstName')).rest, last: field('LastName') };
  const typed = field('Email');
  const phone = field('Phone');
  if (!typed && !first && !last && !phone) return null;
  const isPhone = phone.replace(/\D/g, '').length >= 7;
  return {
    who, typed, email: emailOf(typed), first: clip(first, MAX_NAME), last: clip(last, MAX_NAME),
    phone: isPhone ? clip(phone, MAX_PHONE) : null, relation: relationOf(get(`${who}Relation`)) ?? inWords(headingWords(beside)),
    wrong: phone && !isPhone ? [[`${who}Phone`, 'BAD_PHONE', phone]] : [],
  };
}

const CLOSED = (v) => `“${v}” has an account at your school that is archived or waiting for approval. Put that right on the Users page first.`;
const NEW_STAFF = (v) => `“${v}” is a staff account that hasn't been set up yet. Link them to their child once it has.`;
const quoted = (v) => `“${v}”`;
const OTHERS_ACCOUNT = (name) => `This email is on ${quoted(name)}'s account at your school. If that is who you mean, link them in Parent Relations.`;
const OTHERS_ROW = (name) => `This email is beside ${quoted(name)} in your lists too, with other children. Everyone needs their own email.`;
/** Why no parent can have this address, as [code, message], or null. */
function refusalOf(email, { holder, staffEmails, studentEmails }) {
  if (holder?.owner) return ['EMAIL_NOT_ALLOWED', `“${email}” can't be used for a parent's account.`];
  if (holder?.student || studentEmails.has(email)) return ['EMAIL_IS_STUDENTS'];
  if (holder?.closed) return ['PARENT_ACCOUNT_CLOSED', CLOSED(email)];
  if (holder?.newStaff || staffEmails.has(email)) return ['PARENT_ACCOUNT_CLOSED', NEW_STAFF(email)];
  return holder && !holder.userId ? ['EMAIL_OTHER_SCHOOL'] : null;
}

/**
 * @param {object} p
 * @param {Array} p.sheets    the lists of parents
 * @param {Array} p.children  every student they may name: those at the school, and the new ones of the same drop
 * @param {Map}   p.holders   who holds each address: { owner } the platform owner's, { elsewhere } another school's, { student },
 *                            { closed } archived or waiting, { newStaff } not set up yet, { userId, name } one that can be linked. Not in it: free.
 * @param {Set}   p.links     `${studentId}|${userId}` of everyone who is linked already
 * @param {Set}   p.removed  `${studentId}|${email}` of everyone the office took off a child: a list never puts them back
 * @param {Map}   p.onFile    `${email}` -> the name a student's file has beside it
 * @param {Set}   p.staffEmails, p.studentEmails  addresses the same drop gives new staff, and students' own
 * @param {{ isAbout, report, leaveOut }} p.tell  plan.js's
 * @returns {{ people: Array<{ sheetId, row, email, first, last, phone, userId: string|null, accountName: string|null, children: Array<{ studentId?, made?, name, relation }> }>, already: number }}
 */
function planParents({ sheets, children, holders, links, removed, onFile, staffEmails, studentEmails, tell: { isAbout, report, leaveOut } }) {
  const find = childFinder(children);
  const byEmail = new Map();
  const nameOf = ({ first, last }) => `${first} ${last}`.trim();
  /** Whose this address is, when that is somebody else with these children not already on them: [code, message], or null. */
  const strangerOf = (parent, theirs) => {
    const { userId, name } = holders.get(parent.email) ?? {};
    if (userId) return couldBeTheSame(nameOf(parent), name) || theirs.every((c) => links.has(`${c.studentId}|${userId}`)) ? null : ['EMAIL_HELD_BY_OTHER', OTHERS_ACCOUNT(name)];
    const person = byEmail.get(parent.email);
    return !person || couldBeTheSame(nameOf(parent), nameOf(person)) || theirs.every((c) => person.children.has(c)) ? null : ['EMAIL_HELD_BY_OTHER', OTHERS_ROW(nameOf(person))];
  };
  for (const sheet of sheets) {
    const inHeading = Object.fromEntries(PARENTS.map((who) => [who, relationInHeadings(sheet, who)]));
    for (const { row, get } of readRows(sheet)) {
      const childCell = said(get('childName')) || flat(`${get('childFirstName')} ${get('childLastName')}`);
      const grade = gradeOf(get('grade'), sheet);
      const found = childCell ? find(childCell, grade.code === 'GRADE_OUTSIDE_RANGE' ? null : grade.grade, sheet.nameOrder) : [{ problem: ['CHILD_MISSING'] }];
      const theirs = found.flatMap((f) => (f.child ? [f.child] : []));
      const childProblems = found.flatMap((f) => (f.problem ? [['childName', ...f.problem]] : []));
      const parents = PARENTS.map((who) => parentFrom(get, who, sheet)).filter(Boolean);
      isAbout(sheet, row, `${parents[0]?.first ?? ''} ${parents[0]?.last ?? ''}`.trim() || childCell);

      const usable = [];
      const refused = [];
      for (const parent of parents) {
        const { who, email } = parent;
        const named = parent.first || parent.last ? parent : { ...parent, ...readStaffName(onFile.get(email) ?? '') };
        const refusal = isEmail(email) ? refusalOf(email, { holder: holders.get(email), staffEmails, studentEmails }) : null;
        if (!email) refused.push([`${who}Email`, 'MISSING_PARENT_EMAIL']);
        else if (!isEmail(email)) refused.push([`${who}Email`, 'BAD_EMAIL', parent.typed]);
        else if (refusal) refused.push([`${who}Email`, refusal[0], email, refusal[1]]);
        else if (!named.first && !named.last && !holders.get(email)?.userId && !byEmail.has(email)) refused.push([`${who}Name`, 'MISSING_NAME']);
        else {
          const stranger = strangerOf(named, theirs);
          const back = theirs.filter((c) => !removed.has(`${c.studentId}|${email}`));
          if (stranger) refused.push([`${who}Email`, stranger[0], email, stranger[1]]);
          else {
            if (back.length < theirs.length) refused.push([`${who}Email`, 'PARENT_TAKEN_OFF', nameOf(named) || email]);
            if (back.length || !theirs.length) usable.push({ ...named, theirs: back });
          }
        }
      }
      if (!parents.length) refused.push(['parentEmail', 'MISSING_PARENT_EMAIL']);
      if (!theirs.length || !usable.length) { leaveOut(sheet, row, [...(theirs.length ? [] : childProblems), ...(usable.length ? [] : refused)]); continue; }

      for (const [field, code, value, message] of [...childProblems, ...refused, ...usable.flatMap((p) => p.wrong)]) report(sheet, row, field, code, value, 2, message);
      for (const parent of usable) {
        const { email, first, last, phone } = parent;
        const person = byEmail.get(email) ?? { sheetId: sheet.sheetId, row, email, first, last, phone, userId: holders.get(email)?.userId ?? null, accountName: holders.get(email)?.name || null, children: new Map() };
        if (byEmail.has(email) && first && person.first && nameKey(`${first} ${last}`) !== nameKey(`${person.first} ${person.last}`)) {
          report(sheet, row, `${parent.who}Email`, 'ONE_EMAIL_TWO_PARENTS', email, 2);
        }
        person.phone ??= phone;
        byEmail.set(email, person);
        const relation = parent.relation ?? inHeading[parent.who] ?? 'Guardian';
        for (const child of parent.theirs) if (!person.children.has(child)) person.children.set(child, relation);
      }
    }
  }

  const people = [];
  let already = 0;
  for (const person of byEmail.values()) {
    const fresh = [...person.children].filter(([child]) => !(person.userId && child.studentId && links.has(`${child.studentId}|${person.userId}`)));
    if (fresh.length) people.push({ ...person, children: fresh.map(([{ studentId, made, name }, relation]) => ({ ...(studentId ? { studentId } : { made }), name, relation })) });
    else already += 1;
  }
  return { people, already };
}

module.exports = { planParents, relationOf };
