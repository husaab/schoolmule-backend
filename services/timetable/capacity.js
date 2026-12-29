// Lessons against periods, per person, group and place, read off the solver's
// normalized model (services/scheduleSolver/normalize.js). Pure. The quick
// check's arithmetic (quickCheck.js), shared with the "nothing fits"
// causes and fixes so all three give the same numbers.
//
// A period is a stretch of the default lesson length that fits between
// breaks in the free time. A person's periods are those of their best
// maxDaysPerWeek days. A person's lessons are the ones only they can take.

const grid = require('../scheduleSolver/timeGrid');

const sum = (list) => list.reduce((a, b) => a + b, 0);
const bestDays = (perDay, maxDays) => sum([...perDay].sort((a, b) => b - a).slice(0, maxDays));

/** The default lesson length, on the grid. */
const unitOf = (model) => grid.snapUp(model.config.defaultDur, model.config.snap);

/** Periods of the default length in each day's free stretches of `occ`. */
function periodsByDay(model, occ, unit = unitOf(model)) {
  const { snap } = model.config;
  const out = [];
  for (let d = 0; d < model.numDays; d++) {
    let run = 0;
    let periods = 0;
    for (let s = 0; s < model.slotsPerDay[d]; s++) {
      if (grid.rangeIsFree(occ, d * model.W, s, 1)) {
        run++;
      } else {
        periods += Math.floor((run * snap) / unit);
        run = 0;
      }
    }
    out.push(periods + Math.floor((run * snap) / unit));
  }
  return out;
}

/** -> { lessons, uniform, perDay, periods, daysOpen, courseIdxs } for teacher index ti. */
function personLoad(model, ti) {
  const unit = unitOf(model);
  let lessons = 0;
  let uniform = true;
  const courseIdxs = [];
  model.courses.forEach((c, ci) => {
    if (c.teacherCands.length !== 1 || c.teacherCands[0] !== ti) return;
    lessons += c.sessionsPerWeek;
    courseIdxs.push(ci);
    if (c.durMin !== unit) uniform = false;
  });
  const perDay = periodsByDay(model, model.teacherBase[ti], unit);
  const maxDays = model.teachers[ti].maxDays;
  return {
    lessons,
    uniform,
    perDay,
    periods: bestDays(perDay, maxDays),
    daysOpen: Math.min(perDay.filter((n) => n > 0).length, maxDays),
    courseIdxs,
  };
}

/** -> { lessons, used, periods, uniform } for group index gi. Split lessons count once. */
function groupLoad(model, gi) {
  const unit = unitOf(model);
  let lessons = 0;
  let used = 0;
  let uniform = true;
  const split = new Map();
  for (const c of model.courses) {
    if (!c.classIdxs.includes(gi)) continue;
    if (c.durMin !== unit) uniform = false;
    const periodsEach = Math.ceil(c.durMin / unit);
    if (c.parallelGroup === null) {
      lessons += c.sessionsPerWeek;
      used += c.sessionsPerWeek * periodsEach;
    } else {
      const prev = split.get(c.parallelGroup) || { lessons: 0, used: 0 };
      split.set(c.parallelGroup, {
        lessons: Math.max(prev.lessons, c.sessionsPerWeek),
        used: Math.max(prev.used, c.sessionsPerWeek * periodsEach),
      });
    }
  }
  for (const s of split.values()) {
    lessons += s.lessons;
    used += s.used;
  }
  return { lessons, used, periods: sum(periodsByDay(model, model.classBase[gi], unit)), uniform };
}

/** -> { lessons, periods, uniform } for room index ri. */
function roomLoad(model, ri) {
  const unit = unitOf(model);
  let lessons = 0;
  let uniform = true;
  for (const c of model.courses) {
    if (c.roomIdx !== ri) continue;
    lessons += c.sessionsPerWeek;
    if (c.durMin !== unit) uniform = false;
  }
  return { lessons, periods: sum(periodsByDay(model, model.roomBase[ri], unit)), uniform };
}

module.exports = { unitOf, periodsByDay, personLoad, groupLoad, roomLoad, bestDays, sum };
