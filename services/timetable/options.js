// Names for a build's options, each by what it is best at. Pure.
//
//   nameOptions(candidates, idMap, { input, setup }) -> [{ index, title, meta }]
//   preferencesFor(input, idMap, setup, sessions)    -> { kept, total, missed: [{ ruleId, text, count }] }
//
// Each option is measured on its own lessons:
//   preferences  Prefer rules kept, by the setup's rules (a rule the compiler
//                split, avoid_after's "<id>-2", counts once)
//   gaps         minutes people wait between their own lessons in a day,
//                breaks for everyone left out (a stand-in, "No one", has none)
//   evenness     how far each class's busiest day is from its quietest
// A title goes to the one option that is strictly best at it: "Keeps every
// preference" (or "Keeps the most preferences"), "Fewest teacher gaps",
// "Most even days". An option best at nothing, or tied, is "Option N". So
// titles never repeat, and each one is true.
// meta is { text, ...numbers }: "Keeps 3 of 4 preferences. 40 minutes of
// teacher gaps a week. Classes have 6 to 8 lessons a day."

const { evaluatePreferences, sessionGroupIds } = require('../scheduleSolver/rules');
const { wordsFor } = require('./templates');

const list = (v) => (Array.isArray(v) ? v : []);
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** 45 -> "45 minutes", 80 -> "1 hour 20 minutes", 600 -> "10 hours". */
function minutesText(m) {
  if (m < 60) return `${m} ${m === 1 ? 'minute' : 'minutes'}`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  const hours = `${h} ${h === 1 ? 'hour' : 'hours'}`;
  return r && h < 10 ? `${hours} ${r} ${r === 1 ? 'minute' : 'minutes'}` : hours;
}

/** Prefer rules kept and missed on these lessons, by the setup's own rule ids. */
function preferencesFor(input, idMap, setup, sessions) {
  const raw = evaluatePreferences(input, sessions);
  const solverPrefer = list(input.rules).filter((r) => r.strength === 'prefer');
  const setupIdOf = (ruleId) => (idMap && idMap.rules && idMap.rules[ruleId] && idMap.rules[ruleId].id) || ruleId;
  const all = [...new Set(solverPrefer.map((r) => setupIdOf(r.ruleId)))];
  const counts = new Map();
  for (const m of raw.missed) {
    const id = setupIdOf(m.ruleId);
    counts.set(id, (counts.get(id) || 0) + m.count);
  }
  const textOf = (id) => {
    const rule = setup && list(setup.rules).find((r) => r.id === id);
    return rule && rule.text ? rule.text : null;
  };
  const missed = [...counts.entries()].map(([ruleId, count]) => ({ ruleId, ...(textOf(ruleId) ? { text: textOf(ruleId) } : {}), count }));
  return { kept: all.length - missed.length, total: all.length, missed };
}

// Minutes people wait between their own lessons, per day, leaving out breaks for everyone.
function teacherGapMinutes(input, idMap, sessions) {
  const real = (id) => !(idMap && idMap.teachers && idMap.teachers[id] && idMap.teachers[id].id === null);
  const breaks = list(input.fixedBlocks).filter((b) => list(b.classGroupIds).length === 0);
  const byDay = new Map();
  for (const s of sessions) {
    if (!real(s.teacherId)) continue;
    const key = `${s.teacherId}\n${s.day}`;
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(s);
  }
  let total = 0;
  for (const own of byDay.values()) {
    own.sort((a, b) => a.startMin - b.startMin);
    let end = own[0].endMin;
    for (const s of own.slice(1)) {
      if (s.startMin > end) {
        const inBreaks = breaks
          .filter((b) => b.day === s.day)
          .reduce((sum, b) => sum + Math.max(0, Math.min(b.endMin, s.startMin) - Math.max(b.startMin, end)), 0);
        total += Math.max(0, s.startMin - end - inBreaks);
      }
      end = Math.max(end, s.endMin);
    }
  }
  return total;
}

// Each class's lessons per open day (split lessons at one time count once).
function dailyLessons(input, sessions) {
  const courseById = new Map(list(input.courses).map((c) => [c.courseId, c]));
  const days = list(input.days).map((d) => d.day);
  const perGroup = new Map(list(input.classGroups).map((g) => [g.classGroupId, new Map(days.map((d) => [d, new Set()]))]));
  for (const s of sessions) {
    for (const g of sessionGroupIds(courseById.get(s.courseId), s)) {
      const day = perGroup.get(g) && perGroup.get(g).get(s.day);
      if (day) day.add(`${s.startMin}:${s.endMin}`);
    }
  }
  let spread = 0;
  let min = Infinity;
  let max = 0;
  for (const byDay of perGroup.values()) {
    const counts = [...byDay.values()].map((set) => set.size);
    if (!counts.length || counts.every((c) => c === 0)) continue;
    spread += Math.max(...counts) - Math.min(...counts);
    min = Math.min(min, ...counts);
    max = Math.max(max, ...counts);
  }
  return { spread, min: Number.isFinite(min) ? min : 0, max };
}

/** The one index strictly best by `score` (lower wins), or null on a tie. */
function bestBy(rows, score) {
  const values = rows.map(score);
  const best = Math.min(...values);
  const at = values.flatMap((v, i) => (v === best ? [i] : []));
  return at.length === 1 ? at[0] : null;
}

function nameOptions(candidates, idMap, { input, setup } = {}) {
  const w = wordsFor(setup && setup.template);
  const rows = list(candidates).map((c, i) => {
    const sessions = list(c.sessions);
    const solverSays = c.metrics && c.metrics.preferences && Number.isFinite(c.metrics.preferences.total) ? c.metrics.preferences : null;
    const prefs = input ? preferencesFor(input, idMap, setup, sessions) : solverSays || { kept: 0, total: 0, missed: [] };
    return {
      index: i,
      prefs,
      gaps: input ? teacherGapMinutes(input, idMap, sessions) : 0,
      days: input ? dailyLessons(input, sessions) : { spread: 0, min: 0, max: 0 },
    };
  });

  const titles = new Map();
  const give = (i, title) => {
    if (i !== null && !titles.has(i)) titles.set(i, title);
  };
  const keepsAll = (r) => r.prefs.total > 0 && r.prefs.kept === r.prefs.total;
  if (rows.length === 1) {
    if (keepsAll(rows[0])) give(0, 'Keeps every preference');
  } else if (rows.length > 1) {
    const top = bestBy(rows, (r) => -r.prefs.kept);
    if (top !== null && rows[top].prefs.total > 0) give(top, keepsAll(rows[top]) ? 'Keeps every preference' : 'Keeps the most preferences');
    const fewest = bestBy(rows, (r) => r.gaps);
    if (fewest !== null && !titles.has(fewest)) give(fewest, `Fewest ${w.one.people} gaps`);
    const even = bestBy(rows, (r) => r.days.spread);
    if (even !== null && !titles.has(even)) give(even, 'Most even days');
  }

  return rows.map((r) => {
    const parts = [];
    if (r.prefs.total > 0) {
      const all = r.prefs.total === 1 ? 'Keeps its 1 preference' : `Keeps all ${r.prefs.total} preferences`;
      parts.push(r.prefs.kept === r.prefs.total ? all : `Keeps ${r.prefs.kept} of ${r.prefs.total} ${r.prefs.total === 1 ? 'preference' : 'preferences'}`);
    }
    parts.push(r.gaps ? `${minutesText(r.gaps)} of ${w.one.people} gaps a week` : `No ${w.one.people} gaps`);
    if (r.days.max > 0) {
      const range = r.days.min === r.days.max ? `${r.days.max}` : `${r.days.min} to ${r.days.max}`;
      parts.push(`${capital(w.many.groups)} have ${range} ${r.days.max === 1 ? w.lesson.one : w.lesson.many} a day`);
    }
    return {
      index: r.index,
      title: titles.get(r.index) || `Option ${r.index + 1}`,
      meta: {
        text: `${parts.join('. ')}.`,
        preferencesKept: r.prefs.kept,
        preferencesTotal: r.prefs.total,
        teacherGapMinutes: r.gaps,
        lessonsPerDay: { min: r.days.min, max: r.days.max },
      },
    };
  });
}

module.exports = { nameOptions, preferencesFor, minutesText };
