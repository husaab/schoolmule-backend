// Rotating cycles ("Day 1 to Day 6", "a 6-day cycle", "A and B weeks") aren't
// supported yet: the reader sets up a regular week and says so once. Found in
// the person's own words by pattern, or on the model's word (its `cycle`
// flag). Only schools: elsewhere "Day 1" is just a day's name. Pure.
//
//   findCycle(text) -> the sentence that names a cycle, or null

const CYCLE_REASON = "Rotating cycles aren't supported yet. We set up a regular week; you can rename the days.";

const PATTERNS = [
  /\bday\s*1\s*(?:-|to|through|thru|until|\u2013|\u2014)\s*day\s*\d+\b/i,
  /\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten)[\s-]*days?[\s-]*(?:rotation|rotating|cycle)\b/i,
  /\b(?:rotating|rotation|rotational)\s+(?:schedule|timetable|cycle|days?)\b/i,
  /\bday\s+cycle\b/i,
  /\bA\s*\/\s*B\s+(?:weeks?|days?|schedule|cycle|rotation)\b/i,
  /\bweek\s+A\b[\s\S]{0,40}\bweek\s+B\b/i,
  /\bA\s+(?:and|or)\s+B\s+(?:weeks?|days?)\b/i,
  /\bA[\s-]day\b[\s\S]{0,40}\bB[\s-]day\b/i,
];

/** The sentences of a text, keeping their own punctuation. */
const sentences = (text) =>
  String(text || '')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
    .map((s) => s.trim())
    .filter(Boolean);

function findCycle(text) {
  for (const sentence of sentences(text)) {
    if (PATTERNS.some((p) => p.test(sentence))) return sentence.slice(0, 500);
  }
  // A pattern that runs across sentences ("Week A ... Week B").
  const whole = String(text || '').replace(/\s+/g, ' ');
  return PATTERNS.some((p) => p.test(whole)) ? '' : null;
}

module.exports = { findCycle, CYCLE_REASON };
