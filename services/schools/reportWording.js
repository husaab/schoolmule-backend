// services/schools/reportWording.js
//
// How a school's built-in reports are worded (schools.report_wording, set in
// School Settings):
//
//   neutral   every new school: the progress reports and the student agenda
//             name no faith, and curriculum expectations stand in for the
//             "Common Core Standards" a teacher's pick is stored as
//   islamic   Islamic conduct on the grades 1–8 progress report, and Quran,
//             Arabic and Islamic Studies on the SK one and in the agenda. The
//             schools that were here before the choice existed print this.
//
// A design or a wording a school made itself is never touched by either.

const WORDINGS = ['neutral', 'islamic'];
const DEFAULT_WORDING = 'neutral';

const isWording = (value) => WORDINGS.includes(value);

/** A row's report_wording, or the default where there is no school row. */
const wordingOf = (row) => (isWording(row?.report_wording) ? row.report_wording : DEFAULT_WORDING);

/** One school's wording. `client` is a pool or a client. */
async function loadWording(client, school) {
  const { rows } = await client.query('SELECT report_wording FROM schools WHERE school_code::text = $1', [school]);
  return wordingOf(rows[0]);
}

// What the progress comment screens store for a level (web and app
// lib/commentBank.ts, CORE_STANDARDS_LEVELS), and what a neutral school's
// report and families read instead. The stored value never changes: the
// screens find the teacher's pick by it.
const NEUTRAL_STANDARDS = new Map([
  ['Exceeding Common Core Standards', 'Exceeding grade-level expectations'],
  ['Meeting Common Core Standards', 'Meeting grade-level expectations'],
  ['Working towards Common Core Standards', 'Working towards grade-level expectations'],
  ['Not Meeting Common Core Standards', 'Not yet meeting grade-level expectations'],
]);

/** A stored Core Standards level as this school's families read it. */
const standardsText = (stored, wording) => (wording === 'islamic' ? stored : NEUTRAL_STANDARDS.get(stored) ?? stored);

module.exports = { WORDINGS, DEFAULT_WORDING, isWording, wordingOf, loadWording, standardsText };
