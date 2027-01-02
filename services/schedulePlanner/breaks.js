// A planner fixed block's id as a break in a timetable setup. Pure.
//
// In a setup one break may happen on several days under one id ("Lunch",
// Monday to Thursday), and a rule such as "not right after lunch" names that
// id. The planner keeps one row per day, so a block carries the id in
// break_key (timetable_bridge_migration.sql). A block without one (made in
// the planner) shares the id of the blocks with the same name at the same
// place in their day (the first lunch of Monday and of Tuesday are one
// break): the first such block's break_key, else the first one's own id.
//
//   setupBreakIds(blocks) -> Map fixed_block_id -> the break's setup id

const { nameKey } = require('../timetable/names');

const byTime = (a, b) =>
  a.day_of_week - b.day_of_week ||
  a.start_min - b.start_min ||
  a.end_min - b.end_min ||
  String(a.fixed_block_id).localeCompare(String(b.fixed_block_id));

function setupBreakIds(blocks) {
  const sorted = [...(blocks || [])].sort(byTime);
  // "lunch#0": the first block named Lunch on its day.
  const seen = new Map();
  const place = new Map();
  for (const b of sorted) {
    const key = `${b.day_of_week}|${nameKey(b.label)}`;
    const n = seen.get(key) || 0;
    seen.set(key, n + 1);
    place.set(b.fixed_block_id, `${nameKey(b.label)}#${n}`);
  }
  const lead = new Map();
  for (const b of sorted) {
    const p = place.get(b.fixed_block_id);
    if (b.break_key && !lead.has(p)) lead.set(p, b.break_key);
  }
  for (const b of sorted) {
    const p = place.get(b.fixed_block_id);
    if (!lead.has(p)) lead.set(p, b.fixed_block_id);
  }
  const out = new Map();
  for (const b of sorted) out.set(b.fixed_block_id, b.break_key || lead.get(place.get(b.fixed_block_id)));
  return out;
}

module.exports = { setupBreakIds };
