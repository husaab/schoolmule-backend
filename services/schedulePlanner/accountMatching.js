// Which SchoolMule account a planner teacher's name belongs to. The backend's
// copy of the web's suggestAccount (schoolmule
// src/components/schedulePlanner/accountMatching.ts): keep the two in step.
// Planner names are informal ("Sr. Afsheen", "Sayed Ali") while accounts carry
// legal names ("Afsheen Khan"), so this matches on name tokens after dropping
// titles. Pure.
//
//   suggestAccount(displayName, accounts) -> the one best account, or null
//       accounts: [{ fullName, ... }]; null when nothing matches or two
//       match equally well (an ambiguous guess is worse than no guess).
//       A suggestion only: the web shows it for an admin to confirm.
//
//   surelySame(names, candidates) -> Map(name index -> candidate)
//       For a save that carries a staff account over with no one to confirm
//       it (plannerBridge): a name is surely a candidate's when every word
//       of it (titles and initials aside) is a word of that candidate's
//       names, and nothing is ambiguous: that candidate is the only one the
//       name fits, and the name is the only one that fits that candidate.
//       candidates: [{ names: [string] }] (the account's and the planner's).

const TITLES = new Set([
  'sr', 'sis', 'sister', 'br', 'bro', 'brother', 'mr', 'mrs', 'ms', 'miss', 'mx', 'dr',
  'sir', 'madam', 'teacher', 'sayed', 'sayyed', 'syed', 'sayyid', 'sheikh', 'shaykh',
  'imam', 'ustadh', 'ustadha', 'ustaz', 'ustaza', 'moulana', 'maulana',
]);

/** Lowercased, accent-free name tokens with titles removed. */
const nameTokens = (name) =>
  String(name == null ? '' : name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((t) => t.length >= 3 && !TITLES.has(t));

function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = above;
    }
  }
  return prev[b.length];
}

/** 2 for an exact token, 1 for a near miss ("Jannatte" ~ "Jannat"), else 0. */
function tokenScore(a, b) {
  if (a === b) return 2;
  if (Math.min(a.length, b.length) >= 5 && (a.startsWith(b) || b.startsWith(a))) return 1;
  if (Math.min(a.length, b.length) >= 5 && editDistance(a, b) <= 1) return 1;
  return 0;
}

function suggestAccount(displayName, accounts) {
  const wanted = nameTokens(displayName);
  if (wanted.length === 0) return null;

  let best = null;
  let bestScore = 0;
  let tied = false;
  for (const account of accounts || []) {
    const have = nameTokens(account.fullName);
    const score = wanted.reduce((sum, w) => sum + Math.max(0, ...have.map((h) => tokenScore(w, h))), 0);
    if (score > bestScore) {
      best = account;
      bestScore = score;
      tied = false;
    } else if (score > 0 && score === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}

// Honorifics a name may carry or not. Words like "Sayed" or "Teacher" are not
// here: a name that has them must find them in the candidate's names too.
const HONORIFICS = new Set([
  'mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'sr', 'sis', 'sister', 'br', 'bro', 'brother', 'sir', 'madam',
  'ustadh', 'ustadha', 'ustaz', 'ustaza', 'sheikh', 'shaykh', 'imam', 'moulana', 'maulana',
]);

/** A name's words for surelySame: accent-free, lowercased, without honorifics or initials. */
const fullTokens = (name) =>
  String(name == null ? '' : name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((t) => t.length >= 2 && !HONORIFICS.has(t));

function surelySame(names, candidates) {
  const have = (candidates || []).map((c) => new Set((c.names || []).flatMap(fullTokens)));
  const fits = (names || []).map((name) => {
    const wanted = fullTokens(name);
    if (wanted.length === 0) return [];
    return have.flatMap((words, j) => (wanted.every((w) => words.has(w)) ? [j] : []));
  });
  const fitsCandidate = new Map();
  fits.forEach((js) => js.forEach((j) => fitsCandidate.set(j, (fitsCandidate.get(j) || 0) + 1)));
  const out = new Map();
  fits.forEach((js, i) => {
    if (js.length === 1 && fitsCandidate.get(js[0]) === 1) out.set(i, candidates[js[0]]);
  });
  return out;
}

module.exports = { suggestAccount, nameTokens, surelySame };
