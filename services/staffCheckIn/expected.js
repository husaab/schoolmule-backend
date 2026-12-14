// services/staffCheckIn/expected.js
//
// When a person is expected in on a day, and which rule said so. In order:
//   1. their own time, if the office set one: a set time, or their first class
//   2. the school's rule: a set time, or each person's first class
//   3. the school start time (the pay schedule's work_day_start)
// A "first class" rule on a day they teach nothing falls through to the next
// rule. With none of these, nobody is expected at a time: no "late", and no
// morning reminder. Pure.

const { hhmm, label } = require('./clock');

const RULE_LABELS = Object.freeze({
  person_fixed: 'Their own time',
  person_first_class: 'Their first class',
  school_fixed: 'School check-in time',
  school_first_class: 'First class',
  school_start: 'School start time',
  none: 'No start time set',
});

/**
 * @param override       { rule: 'fixed'|'first_class', minute } | null (the person's own)
 * @param settings       { expectedRule: 'school_start'|'fixed'|'first_class', expectedMinute }
 * @param workDayStart   minute of the school start time, or null
 * @param firstClass     minute their first class starts that day, or null
 * @returns { minute, rule }
 */
function resolveExpected({ override = null, settings = null, workDayStart = null, firstClass = null }) {
  if (override?.rule === 'fixed' && override.minute !== null && override.minute !== undefined) {
    return { minute: override.minute, rule: 'person_fixed' };
  }
  if (override?.rule === 'first_class' && firstClass !== null) {
    return { minute: firstClass, rule: 'person_first_class' };
  }
  const rule = settings?.expectedRule ?? 'school_start';
  if (rule === 'fixed' && settings?.expectedMinute !== null && settings?.expectedMinute !== undefined) {
    return { minute: settings.expectedMinute, rule: 'school_fixed' };
  }
  if (rule === 'first_class' && firstClass !== null) {
    return { minute: firstClass, rule: 'school_first_class' };
  }
  if (workDayStart !== null && workDayStart !== undefined) return { minute: workDayStart, rule: 'school_start' };
  return { minute: null, rule: 'none' };
}

/** What the API says about an expected time. */
const describeExpected = ({ minute, rule }) => ({
  time: hhmm(minute),
  label: label(minute),
  rule,
  ruleLabel: RULE_LABELS[rule],
});

/** The earliest class start per person and weekday: Map userId -> Map isoDay -> minute. */
function firstClassIndex(rows) {
  const byUser = new Map();
  for (const row of rows) {
    if (!byUser.has(row.user_id)) byUser.set(row.user_id, new Map());
    const days = byUser.get(row.user_id);
    const day = Number(row.day_of_week);
    const min = Number(row.first_min);
    if (!days.has(day) || min < days.get(day)) days.set(day, min);
  }
  return byUser;
}

module.exports = { RULE_LABELS, resolveExpected, describeExpected, firstClassIndex };
