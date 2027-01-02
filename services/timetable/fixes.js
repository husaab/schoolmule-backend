// Fixes for "nothing fits", each checked before it is shown.
//
//   proposeFixes(setup, core, idMap) -> Fix[]    candidates, best first, not yet checked
//   verifyFixes(setup, fixes, { solve?, pins?, compile?, logFields? }) -> Fix[]  only those
//                                                      whose setup builds, with the build's pins
//                                                      kept. compile(setup, { budgetMs, candidateCount })
//                                                      -> { input } is compileSetup unless the
//                                                      caller builds its own way (the planner).
//                                                      Checks the solver was too busy for are
//                                                      logged once, with logFields (no names).
//
// Fix: { id, title, detail, patch } where patch is a SetupPatch on `setup`
// (the setup nothing fitted in). Ids are stable, from the kind and target.
// The kinds:
//   widen:<personId>:<dayId>[:later|:earlier]   a person is in for one more day,
//         or one window reaches the end (or start) of its day. When one step
//         can't cover the lessons the person is short of, the fewest steps
//         that do. widen:<personId>:days: a person works one more day a week.
//   soften:<ruleId>      a Must rule becomes a Prefer
//   lower:<activityId>   one activity one lesson a week fewer (its split
//                        partners with it, since they run side by side)
//   share:<personId>     a new person, "Another teacher" (template words),
//                        takes some of the person's activities, or shares the
//                        only one
// Each candidate is built with FIX_CHECK_BUDGET_MS, at most 3 at a time, and
// only those that come back with a timetable the validator passes are kept,
// at most 3. AI never decides whether a fix works.

const { compileSetup } = require('./compile');
const { validateSetup } = require('./setupSchema');
const { applyPatch, PatchError } = require('./patch');
const { slugId, takenIds, nameKey } = require('./names');
const { wordsFor, listText } = require('./templates');
const { personLoad } = require('./capacity');
const { clock, span } = require('./naming');
const { validateAndNormalize, SolverInputError } = require('../scheduleSolver/normalize');
const validator = require('../scheduleSolver/validator');
const { FIX_CHECK_BUDGET_MS } = require('../../config/timetableLimits');
const logger = require('../../logger');

const MAX_CANDIDATES = 6;
const MAX_FIXES = 3;
const PARALLEL = 3;
const PERSON_TYPES = new Set(['teacher_days', 'teacher_windows', 'teacher_cap']);
const list = (v) => (Array.isArray(v) ? v : []);
const unique = (v) => [...new Set(v)];
const ptr = (s) => String(s).replace(/~/g, '~0').replace(/\//g, '~1');

// The setup's model and each person's load, for the numbers in a fix's detail.
function measure(setup) {
  if (!validateSetup(setup).ok) return null;
  const { input } = compileSetup(setup);
  try {
    return validateAndNormalize(input);
  } catch (err) {
    if (err instanceof SolverInputError) return null;
    throw err;
  }
}

function loadOf(setup, personId) {
  const model = measure(setup);
  const ti = model && model.teacherIndex.get(personId);
  return ti === undefined || !model ? null : personLoad(model, ti);
}

const count = (k, one, many) => `${k} ${k === 1 ? one : many}`;
const spareText = (spare) => (spare < 0 ? '.' : `, with ${spare === 0 ? 'none' : spare} to spare.`);

/** "15 lessons for 15 periods, with none to spare." */
const lessonsLine = (w, lessons, periods) =>
  `${count(lessons, w.lesson.one, w.lesson.many)} for ${count(periods, w.slot.one, w.slot.many)}${spareText(periods - lessons)}`;

/** "25 periods for 24 lessons, with 1 to spare." */
function roomLine(w, periods, lessons) {
  const p = `${periods} ${periods === 1 ? w.slot.one : w.slot.many}`;
  const l = `${lessons} ${lessons === 1 ? w.lesson.one : w.lesson.many}`;
  const spare = periods - lessons;
  if (spare < 0) return `${p} for ${l}.`;
  return `${p} for ${l}, with ${spare === 0 ? 'none' : spare} to spare.`;
}

// ── widen ─────────────────────────────────────────────────────────────

// Must availability rules that are about this person alone (so changing one changes no one else).
function ownAvailability(setup, personId) {
  return list(setup.rules)
    .map((rule, ri) => ({ rule, ri }))
    .filter(({ rule }) => {
      const t = rule.target || {};
      return rule.kind === 'availability' && rule.strength === 'must' &&
        list(t.peopleIds).length === 1 && t.peopleIds[0] === personId &&
        !list(t.groupIds).length && !list(t.placeIds).length && rule.params && Array.isArray(rule.params.windows);
    });
}

const openDays = (setup) => list(setup.days).filter((d) => list(d.ranges).length > 0);
const dayStart = (d) => Math.min(...d.ranges.map((r) => r.startMin));
const dayEnd = (d) => Math.max(...d.ranges.map((r) => r.endMin));

// Steps that widen one 'only' rule, one day or one window at a time.
function onlySteps(setup, rule, ri) {
  const days = openDays(setup);
  const windows = rule.params.windows;
  if (windows.some((win) => win.dayId == null)) return []; // already every day
  const covered = new Set(windows.map((win) => win.dayId));
  const order = days.map((d) => d.id);
  const model = windows[0];
  const steps = [];
  // A day next to one already covered first, then the rest, in week order.
  const near = (id) => {
    const i = order.indexOf(id);
    return covered.has(order[i - 1]) || covered.has(order[i + 1]) ? 0 : 1;
  };
  for (const d of days.filter((x) => !covered.has(x.id)).sort((a, b) => near(a.id) - near(b.id) || order.indexOf(a.id) - order.indexOf(b.id))) {
    const startMin = Math.max(model.startMin, dayStart(d));
    const endMin = Math.min(model.endMin, dayEnd(d));
    if (endMin <= startMin) continue;
    steps.push({
      key: d.id,
      day: d,
      label: d.label,
      when: span(startMin, endMin),
      kind: 'day',
      patch: [{ op: 'add', path: `/rules/${ri}/params/windows/-`, value: { dayId: d.id, startMin, endMin } }],
    });
  }
  windows.forEach((win, j) => {
    const d = days.find((x) => x.id === win.dayId);
    if (!d) return;
    if (win.endMin < dayEnd(d)) {
      steps.push({ key: `${d.id}:later`, day: d, kind: 'later', label: d.label, at: clock(dayEnd(d)), patch: [{ op: 'replace', path: `/rules/${ri}/params/windows/${j}/endMin`, value: dayEnd(d) }] });
    } else if (win.startMin > dayStart(d)) {
      steps.push({ key: `${d.id}:earlier`, day: d, kind: 'earlier', label: d.label, at: clock(dayStart(d)), patch: [{ op: 'replace', path: `/rules/${ri}/params/windows/${j}/startMin`, value: dayStart(d) }] });
    }
  });
  return steps;
}

// Steps that take one window out of a 'never' rule (the last one takes the rule out).
function neverSteps(setup, rule, ri) {
  const days = openDays(setup);
  const windows = rule.params.windows;
  return windows.map((win, j) => {
    const d = days.find((x) => x.id === win.dayId);
    const whole = d && win.startMin <= dayStart(d) && win.endMin >= dayEnd(d);
    const patch = windows.length > 1 ? [{ op: 'remove', path: `/rules/${ri}/params/windows/${j}` }] : [{ op: 'remove', path: `/rules/${ri}` }];
    return {
      key: d ? d.id : `all-${j}`,
      day: d,
      kind: whole ? 'day' : 'free',
      label: d ? d.label : 'every day',
      when: whole ? null : span(win.startMin, win.endMin),
      patch,
    };
  });
}

// A list of steps on one rule, applied together. Index paths stay right
// because 'add' appends, 'replace' keeps places, and removes go last-first.
function combine(steps) {
  const removes = steps.flatMap((s) => s.patch.filter((op) => op.op === 'remove'));
  const rest = steps.flatMap((s) => s.patch.filter((op) => op.op !== 'remove'));
  if (removes.some((op) => /^\/rules\/\d+$/.test(op.path))) return removes.filter((op) => /^\/rules\/\d+$/.test(op.path)).slice(0, 1);
  const index = (op) => Number(op.path.split('/').pop());
  return [...rest, ...removes.sort((a, b) => index(b) - index(a))];
}

function widenFixes(setup, personId, w) {
  const person = list(setup.people).find((p) => p.id === personId);
  if (!person) return [];
  const before = loadOf(setup, personId);
  const lessons = before ? before.lessons : null;
  const short = before && before.uniform ? Math.max(0, before.lessons - before.periods) : 0;
  const out = [];
  const detailFor = (patch) => {
    let after = null;
    try {
      after = loadOf(applyPatch(setup, patch), personId);
    } catch (err) {
      if (!(err instanceof PatchError)) throw err;
    }
    return after && lessons !== null ? roomLine(w, after.periods, lessons) : `More time for ${person.name}'s ${w.lesson.many}.`;
  };
  // "Ms. Chen is also in on Wednesday and Friday, 8:30 to 12:05", "Ms. Chen stays until 3:00 on Monday and Tuesday".
  const grouped = (steps, keyOf) => {
    const groups = new Map();
    for (const st of steps) {
      const k = keyOf(st);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(st);
    }
    return [...groups.entries()];
  };
  const titleFor = (steps) => {
    const bits = [];
    const days = steps.filter((st) => st.kind === 'day' || st.kind === 'free');
    if (days.length) {
      const parts = grouped(days, (st) => st.when || '').map(([when, sts]) => `${listText(sts.map((st) => st.label))}${when ? `, ${when}` : ''}`);
      bits.push(`is also in on ${parts.join(', and on ')}`);
    }
    for (const [kind, verb, word] of [['later', 'stays', 'until'], ['earlier', 'starts', 'from']]) {
      const these = steps.filter((st) => st.kind === kind);
      if (!these.length) continue;
      const parts = grouped(these, (st) => st.at).map(([at, sts]) => `${word} ${at} on ${listText(sts.map((st) => st.label))}`);
      bits.push(`${verb} ${parts.join(', and ')}`);
    }
    return `${person.name} ${bits.join(' and ')}`;
  };

  for (const { rule, ri } of ownAvailability(setup, personId)) {
    const steps = rule.params.mode === 'only' ? onlySteps(setup, rule, ri) : neverSteps(setup, rule, ri);
    if (!steps.length) continue;
    const gain = (chosen) => {
      try {
        const after = loadOf(applyPatch(setup, combine(chosen)), personId);
        return after && before ? after.periods - before.periods : 0;
      } catch (err) {
        if (err instanceof PatchError) return 0;
        throw err;
      }
    };
    // Days first, then longer days: the fewest steps that cover what the person is short of.
    for (const kinds of [['day', 'free'], ['later', 'earlier']]) {
      const pool = steps.filter((s) => kinds.includes(s.kind));
      if (!pool.length) continue;
      let chosen = [pool[0]];
      if (short > 0) {
        const picked = [];
        for (const s of pool) {
          picked.push(s);
          if (gain(picked) >= short) break;
        }
        chosen = picked;
      }
      const patch = combine(chosen);
      out.push({
        id: `widen:${personId}:${chosen.map((s) => s.key).join('+')}`,
        title: titleFor(chosen),
        detail: detailFor(patch),
        patch,
      });
    }
  }

  // A person's own most days a week, one more.
  const pi = list(setup.people).indexOf(person);
  if (Number.isInteger(person.maxDaysPerWeek) && person.maxDaysPerWeek < openDays(setup).length) {
    const patch = [{ op: 'replace', path: `/people/${pi}/maxDaysPerWeek`, value: person.maxDaysPerWeek + 1 }];
    out.push({
      id: `widen:${personId}:days`,
      title: `${person.name} works ${person.maxDaysPerWeek + 1} ${w.many.days} a week instead of ${person.maxDaysPerWeek}`,
      detail: detailFor(patch),
      patch,
    });
  }
  return out;
}

// ── share ─────────────────────────────────────────────────────────────

function placeholderName(setup, w = wordsFor(setup.template)) {
  const base = `Another ${w.one.people}`;
  const names = new Set(list(setup.people).map((p) => nameKey(p.name)));
  if (!names.has(nameKey(base))) return base;
  let k = 2;
  while (names.has(nameKey(`${base} ${k}`))) k += 1;
  return `${base} ${k}`;
}

function shareFix(setup, personId, coreActivityIds, w) {
  const person = list(setup.people).find((p) => p.id === personId);
  if (!person) return null;
  const name = placeholderName(setup, w);
  const id = slugId(name, takenIds(setup), 'person');
  const own = list(setup.activities)
    .map((a, ai) => ({ a, ai }))
    .filter(({ a }) => list(a.peopleIds).includes(personId));
  if (!own.length) return null;
  const groupName = (gid) => (list(setup.groups).find((g) => g.id === gid) || {}).name || gid;
  const label = (a) => `${a.name} for ${listText(list(a.groupIds).map(groupName))}`;
  const add = { op: 'add', path: '/people/-', value: { id, name } };

  const sole = own.filter(({ a }) => a.peopleIds.length === 1);
  const pools = own.filter(({ a }) => a.peopleIds.length > 1 && coreActivityIds.has(a.id));
  if (sole.length <= 1 && !pools.length) {
    // One activity: the new person shares it.
    const { a, ai } = sole[0] || own[0];
    return {
      id: `share:${personId}`,
      title: `${name} shares ${label(a)} with ${person.name}`,
      detail: `Either of them can take each ${w.lesson.one}. Give the new ${w.one.people} a name on the cards.`,
      patch: [add, { op: 'replace', path: `/activities/${ai}/peopleIds`, value: unique([...a.peopleIds, id]) }],
    };
  }
  if (!sole.length || pools.length) {
    const target = pools.length ? pools : own;
    return {
      id: `share:${personId}`,
      title: `${name} joins ${person.name} on ${listText(target.map(({ a }) => label(a)))}`,
      detail: `More people can take those ${w.lesson.many}. Give the new ${w.one.people} a name on the cards.`,
      patch: [add, ...target.map(({ a, ai }) => ({ op: 'replace', path: `/activities/${ai}/peopleIds`, value: unique([...a.peopleIds, id]) }))],
    };
  }

  // Several: the new person takes whole activities, from the core first and
  // from the end of the list, until the person's lessons fit their time.
  const load = loadOf(setup, personId);
  const ordered = [...sole.filter(({ a }) => coreActivityIds.has(a.id)), ...sole.filter(({ a }) => !coreActivityIds.has(a.id))].reverse();
  const moved = [];
  let remaining = load ? load.lessons : sole.reduce((s, { a }) => s + a.perWeek, 0);
  const room = load && load.uniform ? load.periods : Math.floor(remaining / 2);
  for (const item of ordered) {
    if (remaining <= room || moved.length >= sole.length - 1) break;
    moved.push(item);
    remaining -= item.a.perWeek;
  }
  if (!moved.length) moved.push(ordered[0]);
  moved.sort((x, y) => x.ai - y.ai);
  const names = unique(moved.map(({ a }) => a.name));
  const what = names.length === 1
    ? `${names[0]} for ${listText(unique(moved.flatMap(({ a }) => list(a.groupIds))).map(groupName))}`
    : listText(moved.map(({ a }) => label(a)));
  const patch = [add, ...moved.map(({ ai }) => ({ op: 'replace', path: `/activities/${ai}/peopleIds`, value: [id] }))];
  let after = null;
  try {
    after = loadOf(applyPatch(setup, patch), personId);
  } catch (err) {
    if (!(err instanceof PatchError)) throw err;
  }
  const then = after ? `${person.name} then has ${lessonsLine(w, after.lessons, after.periods)}` : '';
  return {
    id: `share:${personId}`,
    title: `${name} takes ${what}`,
    detail: `${then ? `${then} ` : ''}Give the new ${w.one.people} a name on the cards.`,
    patch,
  };
}

// ── soften and lower ──────────────────────────────────────────────────

function softenFix(setup, ruleId) {
  const ri = list(setup.rules).findIndex((r) => r.id === ruleId);
  const rule = setup.rules[ri];
  if (!rule || rule.strength !== 'must') return null;
  if (rule.kind === 'load' && rule.params && rule.params.maxSparesPerDay != null) return null; // always kept
  const text = rule.text || 'this rule';
  return {
    id: `soften:${ruleId}`,
    title: `Make "${text}" a preference`,
    detail: "It's kept whenever it can be, and the rules check shows where it isn't.",
    patch: [{ op: 'replace', path: `/rules/${ri}/strength`, value: 'prefer' }],
  };
}

function lowerFix(setup, activityId, w) {
  const ai = list(setup.activities).findIndex((a) => a.id === activityId);
  const a = setup.activities[ai];
  if (!a || !Number.isInteger(a.perWeek) || a.perWeek < 2) return null;
  const partners = a.parallelGroup
    ? setup.activities.map((x, i) => ({ x, i })).filter(({ x }) => x.parallelGroup === a.parallelGroup)
    : [{ x: a, i: ai }];
  const groupName = (gid) => (list(setup.groups).find((g) => g.id === gid) || {}).name || gid;
  const label = `${a.name} for ${listText(list(a.groupIds).map(groupName))}`;
  const k = a.perWeek;
  return {
    id: `lower:${activityId}`,
    title: `${label}: ${k - 1} a week instead of ${k}`,
    detail: `One ${w.lesson.one} fewer to place each week${partners.length > 1 ? ', and the same for the lessons that run beside it' : ''}.`,
    patch: partners.flatMap(({ x, i }) => {
      const ops = [{ op: 'replace', path: `/activities/${i}/perWeek`, value: x.perWeek - 1 }];
      if (Number.isInteger(x.maxPerDay) && x.maxPerDay > x.perWeek - 1) ops.push({ op: 'replace', path: `/activities/${i}/maxPerDay`, value: x.perWeek - 1 });
      return ops;
    }),
  };
}

// ── propose and verify ────────────────────────────────────────────────

function proposeFixes(setup, core, idMap) {
  const items = list(core).filter((i) => i && typeof i === 'object');
  const w = wordsFor(setup.template);
  const realPerson = (id) => Boolean(idMap && idMap.teachers && idMap.teachers[id] && idMap.teachers[id].id) && list(setup.people).some((p) => p.id === id);
  const coreActivities = new Set(items.filter((i) => i.type === 'course_demand').map((i) => i.courseId).filter((id) => list(setup.activities).some((a) => a.id === id)));

  // The people the core is about: named in it, or teaching its lessons.
  const people = unique(items.filter((i) => PERSON_TYPES.has(i.type)).map((i) => i.teacherId)).filter(realPerson);
  for (const a of list(setup.activities)) {
    if (!coreActivities.has(a.id)) continue;
    for (const id of list(a.peopleIds)) if (realPerson(id) && !people.includes(id)) people.push(id);
  }
  const named = new Set(items.filter((i) => PERSON_TYPES.has(i.type)).map((i) => i.teacherId));
  people.sort((a, b) => Number(named.has(b)) - Number(named.has(a)));

  const widen = people.flatMap((id) => widenFixes(setup, id, w));
  const share = people.map((id) => shareFix(setup, id, coreActivities, w)).filter(Boolean);

  // Must rules in the core, and the availability rules behind a person's days and hours.
  const ruleIds = [];
  for (const i of items) {
    if (i.type === 'rule') {
      const info = idMap && idMap.rules && idMap.rules[i.ruleId];
      if (info && info.id) ruleIds.push(info.id);
    }
    if ((i.type === 'teacher_days' || i.type === 'teacher_windows') && idMap && idMap.teachers && idMap.teachers[i.teacherId]) {
      for (const rid of list(idMap.teachers[i.teacherId].ruleIds)) {
        const r = list(setup.rules).find((x) => x.id === rid);
        if (r && r.kind === 'availability') ruleIds.push(rid);
      }
    }
  }
  const soften = unique(ruleIds).map((id) => softenFix(setup, id)).filter(Boolean);

  const lowerable = list(setup.activities).filter((a) => coreActivities.has(a.id) && a.perWeek > 1);
  lowerable.sort((x, y) => y.perWeek - x.perWeek);
  const lower = lowerable.slice(0, 1).map((a) => lowerFix(setup, a.id, w)).filter(Boolean);

  // Interleaved, so the ones shown are different kinds.
  const lanes = [widen, share, soften, lower];
  const out = [];
  const seen = new Set();
  for (let round = 0; out.length < MAX_CANDIDATES && lanes.some((l) => l.length > round); round += 1) {
    for (const lane of lanes) {
      const fix = lane[round];
      if (fix && !seen.has(fix.id) && out.length < MAX_CANDIDATES) {
        seen.add(fix.id);
        out.push(fix);
      }
    }
  }
  return out;
}

// One fix: its setup builds, and the timetable it gives passes the validator.
async function works(setup, fix, solve, pins, compile) {
  let patched;
  try {
    patched = applyPatch(setup, fix.patch);
  } catch (err) {
    if (err instanceof PatchError) return false;
    throw err;
  }
  if (!validateSetup(patched).ok) return false;
  const { input } = compile(patched, { budgetMs: FIX_CHECK_BUDGET_MS, candidateCount: 1 });
  // The build's locked lessons stay locked: a fix only counts when it works with them.
  input.pins = list(pins);
  try {
    validateAndNormalize(input);
  } catch (err) {
    if (err instanceof SolverInputError) return false;
    throw err;
  }
  const envelope = await solve(input, { publicTool: true });
  if (!envelope || envelope.ok !== true) return false;
  return validator.screenCandidates(input, envelope.candidates).kept.length > 0;
}

async function verifyFixes(setup, fixes, { solve = require('./solverClient').solve, pins = [], compile = compileSetup, logFields = {} } = {}) {
  const queue = list(fixes).map((fix, i) => ({ fix, i }));
  const passed = [];
  // A busy solver means a fix that may work wasn't offered: counted, said once.
  let fixChecksBusy = 0;
  const counted = async (input, opts) => {
    const envelope = await solve(input, opts);
    if (envelope && envelope.phase === 'busy') fixChecksBusy += 1;
    return envelope;
  };
  const worker = async () => {
    while (queue.length && passed.length < MAX_FIXES) {
      const { fix, i } = queue.shift();
      let ok = false;
      try {
        ok = await works(setup, fix, counted, pins, compile);
      } catch (err) {
        // A patch that doesn't fit, or a setup the planner can't hold, is a
        // fix that doesn't work. Anything else is a bug: said, not offered.
        const expected = err instanceof PatchError || (err && err.name === 'BridgeError');
        if (!expected) {
          logger.warn(
            { fixId: fix.id, fixKind: String(fix.id || '').split(':')[0], errName: err && err.name, errMessage: err && err.message },
            'Building a fix to check it failed'
          );
        }
        ok = false;
      }
      if (ok) passed.push({ fix, i });
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (fixChecksBusy) {
    logger.info({ ...logFields, reason: 'busy', fixChecksBusy }, 'Some fixes were not checked: the solver was busy');
  }
  return passed.sort((x, y) => x.i - y.i).slice(0, MAX_FIXES).map(({ fix }) => fix);
}

module.exports = { proposeFixes, verifyFixes, placeholderName, MAX_FIXES };
