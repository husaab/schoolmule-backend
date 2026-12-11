// services/bells/timetable.js
//
// Bell suggestions from the published timetable: every time a class or a
// break starts or ends. Which of them deserve a bell is the office's call,
// so this only suggests; adding them copies them into the school's own
// bells, which a later timetable change never moves. Pure.

/**
 * @param {{ sessions: {day_of_week: number, start_min: number, end_min: number}[],
 *   blocks: {day_of_week: number, start_min: number, end_min: number, label: string}[],
 *   bells: {timeMin: number, days: number[]}[] }} input  bells: the ones already set up
 * @returns {{ timeMin: number, days: number[], label: string }[]}
 */
function suggestBells({ sessions, blocks, bells }) {
  const times = new Map(); // timeMin -> { days: Set, labels: Map(label -> Set of days) }
  const name = (timeMin, label, days) => {
    const t = times.get(timeMin);
    if (t && label) t.labels.set(label, new Set([...(t.labels.get(label) || []), ...days]));
  };
  const add = (timeMin, day, label = '') => {
    if (!Number.isInteger(timeMin) || timeMin < 0 || timeMin > 1439) return;
    if (!times.has(timeMin)) times.set(timeMin, { days: new Set(), labels: new Map() });
    times.get(timeMin).days.add(day);
    name(timeMin, label, [day]);
  };
  const nameOf = (block) => String(block.label || '').trim();
  for (const s of sessions) { add(s.start_min, s.day_of_week); add(s.end_min, s.day_of_week); }
  for (const b of blocks) { add(b.start_min, b.day_of_week, nameOf(b)); add(b.end_min, b.day_of_week); }
  // A time is named only when the name holds on all of its days: a prayer on
  // Fridays alone must not name the bell that rings then all week.
  const labelOf = (t) => [...t.labels.entries()]
    .filter(([, days]) => days.size === t.days.size)
    .map(([label]) => label)[0] || '';
  // Starts before ends: "Lunch", not "End of Recess".
  const unnamed = new Set([...times.entries()].filter(([, t]) => !labelOf(t)).map(([timeMin]) => timeMin));
  for (const b of blocks) if (nameOf(b) && unnamed.has(b.end_min)) name(b.end_min, `End of ${nameOf(b)}`, [b.day_of_week]);
  const all = [...sessions, ...blocks];
  if (all.length > 0) {
    const first = times.get(Math.min(...all.map((x) => x.start_min)));
    const last = times.get(Math.max(...all.map((x) => x.end_min)));
    if (first && !labelOf(first)) first.labels = new Map([['School starts', first.days]]);
    if (last && (!labelOf(last) || labelOf(last).startsWith('End of '))) last.labels = new Map([['Dismissal', last.days]]);
  }

  const taken = (timeMin, day) => bells.some((b) => b.timeMin === timeMin && b.days.includes(day));
  return [...times.entries()]
    .map(([timeMin, t]) => ({
      timeMin,
      days: [...t.days].filter((d) => !taken(timeMin, d)).sort((a, b) => a - b),
      label: labelOf(t).slice(0, 60),
    }))
    .filter((s) => s.days.length > 0)
    .sort((a, b) => a.timeMin - b.timeMin);
}

module.exports = { suggestBells };
