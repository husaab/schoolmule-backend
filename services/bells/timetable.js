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
  const times = new Map(); // timeMin -> { days:Set, labels: Map(label -> count) }
  const add = (timeMin, day, label = '') => {
    if (!Number.isInteger(timeMin) || timeMin < 0 || timeMin > 1439) return;
    const t = times.get(timeMin) || { days: new Set(), labels: new Map() };
    t.days.add(day);
    if (label) t.labels.set(label, (t.labels.get(label) || 0) + 1);
    times.set(timeMin, t);
  };
  for (const s of sessions) { add(s.start_min, s.day_of_week); add(s.end_min, s.day_of_week); }
  // A start outranks another break's end at the same minute ("Lunch", not "End of Recess").
  for (const b of blocks) {
    const name = String(b.label || '').trim();
    add(b.start_min, b.day_of_week, name);
    add(b.end_min, b.day_of_week);
  }
  for (const b of blocks) {
    const t = times.get(b.end_min);
    const name = String(b.label || '').trim();
    if (t && name && t.labels.size === 0) t.labels.set(`End of ${name}`, 1);
  }
  const all = [...sessions, ...blocks];
  if (all.length > 0) {
    const first = times.get(Math.min(...all.map((x) => x.start_min)));
    const last = times.get(Math.max(...all.map((x) => x.end_min)));
    if (first && first.labels.size === 0) first.labels.set('School starts', 1);
    if (last && (last.labels.size === 0 || [...last.labels.keys()].every((l) => l.startsWith('End of ')))) last.labels = new Map([['Dismissal', 1]]);
  }

  const taken = (timeMin, day) => bells.some((b) => b.timeMin === timeMin && b.days.includes(day));
  return [...times.entries()]
    .map(([timeMin, t]) => ({
      timeMin,
      days: [...t.days].filter((d) => !taken(timeMin, d)).sort((a, b) => a - b),
      label: ([...t.labels.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '').slice(0, 60),
    }))
    .filter((s) => s.days.length > 0)
    .sort((a, b) => a.timeMin - b.timeMin);
}

module.exports = { suggestBells };
