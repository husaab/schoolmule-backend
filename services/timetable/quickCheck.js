// The quick check on the Check screen: does the week have room for every
// lesson? Code does this arithmetic, never the AI. Pure.
//
//   quickCheck(setup) -> { fits, items: [{ ok, text }] }
//
// It compiles the setup, runs the solver's own normalize and preSolveCheck,
// and words the result with names and the template's words:
//   "Every class: 37 lessons for 37 periods", "Ms. Chen: 24 lessons, 15 periods".
// One summary item per category (groups, people, places), then one item per
// group, person, pool or place that doesn't fit (at most 5 a category, then
// "And N more"), then one per lesson the pre-check names.
//
// Counting. A group's lessons count a combined lesson in each of its groups
// and split lessons (one parallelGroup) once. A person's lessons are those
// only they can take; lessons shared by a pool are checked for the pool. A
// period is a stretch of the default lesson length that fits between breaks
// in the free time (a person's best maxDaysPerWeek days). Something fails
// when the pre-check says so, or, when all its lessons are the default
// length, when it has more lessons than periods.

const { validateSetup } = require('./setupSchema');
const { compileSetup } = require('./compile');
const { expandPairings } = require('./roundRobin');
const { wordsFor, listText } = require('./templates');
const { validateAndNormalize, SolverInputError } = require('../scheduleSolver/normalize');
const { preSolveCheck } = require('../scheduleSolver/feasibility');
const grid = require('../scheduleSolver/timeGrid');
const { CODES } = require('../scheduleSolver/diagnostics');

const MAX_LISTED = 5;

const sum = (list) => list.reduce((a, b) => a + b, 0);
const bestDays = (perDay, maxDays) => sum([...perDay].sort((a, b) => b - a).slice(0, maxDays));
const span = (list) => {
  const lo = Math.min(...list);
  const hi = Math.max(...list);
  return lo === hi ? `${lo}` : `${lo} to ${hi}`;
};

function quickCheck(setup) {
  const valid = validateSetup(setup);
  if (!valid.ok) {
    return { fits: false, items: valid.errors.slice(0, MAX_LISTED).map((e) => ({ ok: false, text: e.message })) };
  }
  const w = wordsFor(setup.template);
  const missing = [];
  if (!setup.days.some((d) => d.ranges.length > 0)) missing.push(`Add the hours of at least one ${w.one.days}.`);
  if (!setup.groups.length) missing.push(`Add at least one ${w.one.groups}.`);
  if (!setup.activities.length && !expandPairings(setup).length) missing.push(`Add at least one ${w.lesson.one}.`);
  if (missing.length) return { fits: false, items: missing.map((text) => ({ ok: false, text })) };

  const { input, idMap } = compileSetup(setup);
  let model;
  try {
    model = validateAndNormalize(input);
  } catch (err) {
    if (!(err instanceof SolverInputError)) throw err;
    return { fits: false, items: [{ ok: false, text: `This can't be checked yet: ${err.message}` }] };
  }
  const check = preSolveCheck(model);
  const ctx = context(model, idMap, setup, w, check);
  const items = [...groupItems(ctx), ...peopleItems(ctx), ...placeItems(ctx), ...lessonItems(ctx)];
  // Fail closed: if the pre-check found a problem that no line explains (one
  // that only stand-ins showed, say), still say the week doesn't fit.
  if (!check.feasible && items.every((i) => i.ok)) {
    items.push({ ok: false, text: `Not everything fits in the week yet. Try fewer or shorter ${w.lesson.many}.` });
  }
  return { fits: items.every((i) => i.ok), items };
}

function context(model, idMap, setup, w, check) {
  const { snap } = model.config;
  const unit = grid.snapUp(model.config.defaultDur, snap);
  const consumed = new Set();
  return {
    model,
    idMap,
    setup,
    w,
    unit,
    lessons: (n) => `${n} ${n === 1 ? w.lesson.one : w.lesson.many}`,
    slots: (n) => `${n} ${n === 1 ? w.slot.one : w.slot.many}`,
    // Periods of the default length in each day's free stretches.
    periodsByDay(occ) {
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
    },
    // True when the pre-check has an error with this code that matches; each error is used once.
    take(codes, match) {
      let found = false;
      check.errors.forEach((e, i) => {
        if (codes.includes(e.code) && match(e.details || {})) {
          consumed.add(i);
          found = true;
        }
      });
      return found;
    },
    leftover: () => check.errors.filter((_, i) => !consumed.has(i)),
  };
}

// The first MAX_LISTED, then one line for the rest.
function listed(items, more) {
  if (items.length <= MAX_LISTED) return items;
  return [...items.slice(0, MAX_LISTED), { ok: false, text: more(items.length - MAX_LISTED) }];
}

// Each group's lessons, the periods they use (a lesson longer than a period
// uses as many periods as it covers) and the periods in its week. A combined
// lesson counts in each of its groups; split lessons count once.
function groupRows(ctx) {
  const { model, idMap, unit } = ctx;
  return model.classGroups.map((g, gi) => {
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
    const periods = sum(ctx.periodsByDay(model.classBase[gi]));
    return { id: g.id, name: idMap.classGroups[g.id].name, lessons, used, periods, uniform };
  });
}

/**
 * For each group: the periods in its week and the periods its lessons use,
 * by the quick check's own arithmetic. [] when the setup isn't valid or has
 * no week or groups yet.
 *   -> [{ groupId, name, periods, used }]
 */
function classLoads(setup) {
  if (!validateSetup(setup).ok) return [];
  if (!setup.groups.length || !setup.days.some((d) => d.ranges.length > 0)) return [];
  const { input, idMap } = compileSetup(setup);
  let model;
  try {
    model = validateAndNormalize(input);
  } catch (err) {
    if (err instanceof SolverInputError) return [];
    throw err;
  }
  const ctx = context(model, idMap, setup, wordsFor(setup.template), { errors: [] });
  return groupRows(ctx).map((r) => ({ groupId: r.id, name: r.name, periods: r.periods, used: r.used }));
}

function groupItems(ctx) {
  const { w } = ctx;
  const rows = groupRows(ctx).map((r) => {
    const over = ctx.take([CODES.CLASS_GROUP_OVERFLOW], (d) => d.classGroupId === r.id);
    return { ...r, fail: over || (r.uniform && r.lessons > r.periods) };
  });
  const failing = rows.filter((r) => r.fail);
  if (!failing.length) {
    const lessons = rows.map((r) => r.lessons);
    const periods = rows.map((r) => r.periods);
    const lessonWord = Math.max(...lessons) === 1 && Math.min(...lessons) === 1 ? w.lesson.one : w.lesson.many;
    const slotWord = Math.max(...periods) === 1 && Math.min(...periods) === 1 ? w.slot.one : w.slot.many;
    return [{ ok: true, text: `Every ${w.one.groups}: ${span(lessons)} ${lessonWord} for ${span(periods)} ${slotWord}` }];
  }
  const k = failing.length;
  const summary = `${k} of ${rows.length} ${rows.length === 1 ? w.one.groups : w.many.groups} ${k === 1 ? 'has' : 'have'} more ${w.lesson.many} than ${w.slot.many}`;
  const each = failing.map((r) => ({
    ok: false,
    text: `${r.name}: ${ctx.lessons(r.lessons)}, ${ctx.slots(r.periods)}${r.uniform ? '' : `, and some ${w.lesson.many} are longer than a ${w.slot.one}`}`,
  }));
  return [{ ok: false, text: summary }, ...listed(each, (n) => `And ${n} more ${n === 1 ? w.one.groups : w.many.groups}`)];
}

function peopleItems(ctx) {
  const { model, idMap, setup, w, unit } = ctx;
  const all = model.teachers.map((t, ti) => ({ t, ti, info: idMap.teachers[t.id] }));
  // A stand-in ("No one") has only its lesson's time to fill, and that
  // lesson's classes have less free time, so the class line already says it.
  for (const { t, info } of all) {
    if (info && info.id === null) {
      ctx.take([CODES.TEACHER_INSUFFICIENT_AVAILABILITY, CODES.TEACHER_OVER_MAX_HOURS], (d) => d.teacherId === t.id);
    }
  }
  const people = all.filter((x) => x.info && x.info.id !== null);
  const standIn = new Set(all.filter((x) => !x.info || x.info.id === null).map((x) => x.ti));
  // The pre-check's whole-staff total counts stand-ins on both sides; the
  // line below counts real people only.
  const totalPre = ctx.take([CODES.TOTAL_TEACHER_CAPACITY], () => true);
  if (!people.length) return [];
  const capacity = new Map(); // teacher index -> periods on their best days

  const rows = people.map(({ t, ti, info }) => {
    let lessons = 0;
    let uniform = true;
    for (const c of model.courses) {
      if (c.teacherCands.length !== 1 || c.teacherCands[0] !== ti) continue;
      lessons += c.sessionsPerWeek;
      if (c.durMin !== unit) uniform = false;
    }
    const perDay = ctx.periodsByDay(model.teacherBase[ti]);
    const periods = bestDays(perDay, t.maxDays);
    capacity.set(ti, periods);
    const daysOpen = Math.min(perDay.filter((n) => n > 0).length, t.maxDays);
    const person = setup.people.find((p) => p.id === info.id) || {};
    const pre = ctx.take([CODES.TEACHER_INSUFFICIENT_AVAILABILITY, CODES.TEACHER_OVER_MAX_HOURS], (d) => d.teacherId === t.id);
    let text = null;
    if (pre || (uniform && lessons > periods)) {
      text = `${info.name}: ${ctx.lessons(lessons)}, ${ctx.slots(periods)}`;
    } else if (person.maxPerWeek != null && lessons > person.maxPerWeek) {
      text = `${info.name}: ${ctx.lessons(lessons)}, at most ${person.maxPerWeek} a week`;
    } else if (person.maxPerDay != null && lessons > person.maxPerDay * daysOpen) {
      text = `${info.name}: ${ctx.lessons(lessons)}, at most ${person.maxPerDay} a day on ${daysOpen} ${daysOpen === 1 ? w.one.days : w.many.days}`;
    }
    return { name: info.name, lessons, periods, text };
  });

  // Pools: lessons any one of several people can take, against their time together.
  const pools = new Map();
  for (const c of model.courses) {
    if (c.teacherCands.length < 2) continue;
    const members = [...new Set(c.teacherCands)].sort((a, b) => a - b);
    pools.set(members.join(','), members);
  }
  const poolFails = [];
  for (const members of pools.values()) {
    const inPool = new Set(members);
    let lessons = 0;
    let uniform = true;
    for (const c of model.courses) {
      if (![...c.teacherCands].every((t) => inPool.has(t))) continue;
      lessons += c.sessionsPerWeek;
      if (c.durMin !== unit) uniform = false;
    }
    const room = sum(members.map((ti) => (capacity.has(ti) ? capacity.get(ti) : bestDays(ctx.periodsByDay(model.teacherBase[ti]), model.teachers[ti].maxDays))));
    const ids = members.map((ti) => model.teachers[ti].id);
    const pre = ctx.take([CODES.POOL_CAPACITY_SHORT], (d) => Array.isArray(d.teacherIds) && d.teacherIds.length === ids.length && ids.every((id) => d.teacherIds.includes(id)));
    if (pre || (uniform && lessons > room)) {
      const names = ids.map((id) => idMap.teachers[id].name);
      poolFails.push({ ok: false, text: `${listText(names)}: ${ctx.lessons(lessons)}, room for ${room}` });
    }
  }

  // All real people together. Each person and each pair can fit while the
  // whole staff can't, when pools overlap. Stand-ins' free time would hide
  // that from the pre-check, so this counts it without them as well.
  const staffCourses = model.courses.filter((c) => ![...c.teacherCands].some((ti) => standIn.has(ti)));
  const staffLessons = sum(staffCourses.map((c) => c.sessionsPerWeek));
  const staffRoom = sum(people.map(({ ti }) => capacity.get(ti)));
  const staffUniform = staffCourses.every((c) => c.durMin === unit);
  const staffShort = staffUniform ? staffLessons > staffRoom : totalPre;
  const staffFail = staffShort ? [{ ok: false, text: `All ${w.many.people} together: ${ctx.lessons(staffLessons)}, room for ${staffRoom}` }] : [];

  const failing = rows.filter((r) => r.text);
  if (!failing.length && !poolFails.length && !staffFail.length) {
    let busiest = null;
    for (const r of rows) {
      if (r.lessons === 0 || r.periods === 0) continue;
      if (!busiest || r.lessons / r.periods > busiest.lessons / busiest.periods) busiest = r;
    }
    const text = busiest
      ? `Every ${w.one.people} fits. Busiest: ${busiest.name}, ${ctx.lessons(busiest.lessons)} for ${ctx.slots(busiest.periods)}`
      : `Every ${w.one.people} fits`;
    return [{ ok: true, text }];
  }
  const each = failing.map((r) => ({ ok: false, text: r.text }));
  return [
    { ok: false, text: `Not every ${w.one.people} has time for their ${w.lesson.many}` },
    ...listed(each, (n) => `And ${n} more ${n === 1 ? w.one.people : w.many.people}`),
    ...listed(poolFails, (n) => `And ${n} more shared ${w.lesson.many}`),
    ...staffFail,
  ];
}

function placeItems(ctx) {
  const { model, idMap, w, unit } = ctx;
  const rows = [];
  model.rooms.forEach((room, ri) => {
    let lessons = 0;
    let uniform = true;
    for (const c of model.courses) {
      if (c.roomIdx !== ri) continue;
      lessons += c.sessionsPerWeek;
      if (c.durMin !== unit) uniform = false;
    }
    const over = ctx.take([CODES.ROOM_OVERBOOKED], (d) => d.roomId === room.id);
    if (!lessons && !over) return;
    const periods = sum(ctx.periodsByDay(model.roomBase[ri]));
    rows.push({ name: idMap.rooms[room.id].name, lessons, periods, fail: over || (uniform && lessons > periods) });
  });
  if (!rows.length) return [];
  const failing = rows.filter((r) => r.fail);
  if (!failing.length) {
    let busiest = null;
    for (const r of rows) {
      if (r.periods && (!busiest || r.lessons / r.periods > busiest.lessons / busiest.periods)) busiest = r;
    }
    const text = busiest
      ? `Every ${w.one.places} fits. Busiest: ${busiest.name}, ${ctx.lessons(busiest.lessons)} for ${ctx.slots(busiest.periods)}`
      : `Every ${w.one.places} fits`;
    return [{ ok: true, text }];
  }
  const each = failing.map((r) => ({ ok: false, text: `${r.name}: ${ctx.lessons(r.lessons)}, ${ctx.slots(r.periods)}` }));
  return [
    { ok: false, text: `Not every ${w.one.places} has room for its ${w.lesson.many}` },
    ...listed(each, (n) => `And ${n} more ${n === 1 ? w.one.places : w.many.places}`),
  ];
}

// What the pre-check says about single lessons, and anything left over.
function lessonItems(ctx) {
  const { model, idMap, w } = ctx;
  const courseIdx = new Map(model.courses.map((c, i) => [c.id, i]));
  const groupNames = (info) => listText(info.groupIds.map((id) => idMap.classGroups[id].name));
  const label = (courseId) => {
    const info = idMap.courses[courseId];
    if (!info) return courseId;
    return info.pairing ? info.name : `${info.name} for ${groupNames(info)}`;
  };
  const items = [];
  for (const e of ctx.leftover()) {
    const d = e.details || {};
    const ci = courseIdx.get(d.courseId);
    const course = ci === undefined ? null : model.courses[ci];
    let text = e.message;
    if (e.code === CODES.SESSION_DOES_NOT_FIT && course) {
      text = `${label(d.courseId)}: ${d.durMin} minutes is longer than any open stretch of the day`;
    } else if (e.code === CODES.NO_TEACHER_AVAILABLE && course) {
      const info = idMap.courses[d.courseId];
      const who = [...course.teacherCands].map((ti) => idMap.teachers[model.teachers[ti].id].name);
      const whoVerb = who.length === 1 ? 'is' : 'are';
      const groupVerb = info.groupIds.length === 1 ? 'is' : 'are';
      text = `${label(d.courseId)}: ${listText(who)} ${whoVerb} never free when ${groupNames(info)} ${groupVerb}`;
    } else if (e.code === CODES.SESSIONS_EXCEED_DAYS && course) {
      const days = d.daysWithLegal;
      text = `${label(d.courseId)}: ${ctx.lessons(course.sessionsPerWeek)} a week, at most ${course.maxPerDay} a day, on ${days} ${days === 1 ? w.one.days : w.many.days}`;
    }
    items.push({ ok: false, text });
  }
  return items;
}

module.exports = { quickCheck, classLoads };
