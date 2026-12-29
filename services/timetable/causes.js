// Why nothing fits, in plain words with names and numbers. Pure.
//
//   usableCore(explanation)            the core list, or null when there is none to word
//                                      (missing, empty, unknown, or an explain error)
//   describeCore(core, { input, n })   -> [{ text, numbers? }]
//
// `core` is the solver's small set of restrictions that can't all hold
// (schedule-solver/explain.py): course_demand, teacher_days, teacher_windows,
// teacher_cap, rule, parallel_group, fixed_block (label, or label null and
// an index), period_rule (index), pin. `n` is naming() (naming.js); `input`
// the solver input it explained. Items of a type this doesn't know are left
// out. Numbers have the web's shape (src/lib/timetable/nothingFits.ts):
// { needed, available, neededLabel, availableLabel }, and only when the
// count is the problem.
//
// A person, rule, block, split lesson or pin in the core is one cause each,
// and takes the lessons it explains. Lessons left over are put down to their
// person, class, room or week, else named together.

const { validateAndNormalize, SolverInputError } = require('../scheduleSolver/normalize');
const { personLoad, groupLoad, roomLoad, sum } = require('./capacity');
const { minutesText } = require('./options');
const { listText } = require('./templates');
const { capital } = require('./naming');

const MAX_CAUSES = 4;
const MAX_NAMED = 3;
const TYPES = new Set(['course_demand', 'teacher_days', 'teacher_windows', 'teacher_cap', 'rule', 'parallel_group', 'fixed_block', 'period_rule', 'pin']);
const PERSON_TYPES = new Set(['teacher_days', 'teacher_windows', 'teacher_cap']);
const list = (v) => (Array.isArray(v) ? v : []);
const unique = (v) => [...new Set(v)];
const timesAWeek = (k) => (k === 1 ? 'once a week' : k === 2 ? 'twice a week' : `${k} times a week`);

/** The core to word, or null. */
function usableCore(explanation) {
  if (!explanation || typeof explanation !== 'object' || explanation.error || explanation.unknown) return null;
  const core = list(explanation.core).filter((item) => item && typeof item === 'object' && TYPES.has(item.type));
  return core.length ? core : null;
}

/** The generic line when nothing can be worded. */
const nothingWorded = (n) =>
  `These ${n.words.lesson.many} don't fit in the week as set up. Try fewer ${n.words.lesson.many} or more open time.`;

function describeCore(core, { input, n }) {
  const items = list(core).filter((item) => item && typeof item === 'object' && TYPES.has(item.type));
  if (!items.length) return [];
  let model;
  try {
    model = validateAndNormalize(input);
  } catch (err) {
    if (err instanceof SolverInputError) return [];
    throw err;
  }
  const w = n.words;
  const courseIdx = new Map(model.courses.map((c, i) => [c.id, i]));
  const demand = unique(items.filter((i) => i.type === 'course_demand').map((i) => i.courseId)).filter((id) => courseIdx.has(id));
  const explained = new Set();
  const causes = [];
  const add = (cause) => {
    if (cause && cause.text && !causes.some((c) => c.text === cause.text)) causes.push(cause);
  };
  const courseOf = (id) => model.courses[courseIdx.get(id)];
  const groupsOf = (c) => c.classIdxs.map((gi) => model.classGroups[gi].id);
  /** "French for Grade 1, Math for Grade 2 and 3 more". */
  const coursesText = (ids) => {
    const labels = unique(ids.map((id) => n.courseLabel(id)).filter(Boolean));
    if (labels.length <= MAX_NAMED) return listText(labels);
    return `${labels.slice(0, MAX_NAMED).join(', ')} and ${labels.length - MAX_NAMED} more`;
  };
  /** "Grade 1, Grade 2 and Grade 3", or "8 classes". */
  const groupsPhrase = (groupIds) => {
    const ids = unique(groupIds);
    return ids.length > MAX_NAMED ? `${ids.length} ${w.many.groups}` : n.groupsText(ids);
  };
  const mark = (ids) => ids.forEach((id) => explained.add(id));
  const demandWhere = (test) => demand.filter((id) => test(courseOf(id)));

  // ── A person: their days, their hours, their limits.
  function personCause(id, kinds) {
    const who = n.person(id);
    const ti = model.teacherIndex.get(id);
    if (!who || ti === undefined) return null;
    const load = personLoad(model, ti);
    const theirs = demandWhere((c) => [...c.teacherCands].includes(ti));
    mark(theirs);
    const core = theirs.length ? theirs : load.courseIdxs.map((ci) => model.courses[ci].id);
    const note = ruleNote(id, kinds);

    if (kinds.has('teacher_days')) {
      for (const cid of core) {
        const c = courseOf(cid);
        if (c.teacherCands.length !== 1 || c.maxPerDay < 1) continue;
        const need = Math.ceil(c.sessionsPerWeek / c.maxPerDay);
        if (need <= load.daysOpen) continue;
        const days = load.daysOpen;
        const text = `${n.courseLabel(cid)} is ${timesAWeek(c.sessionsPerWeek)}, at most ${c.maxPerDay} a day, but ${who} is in on only ${days} ${days === 1 ? w.one.days : w.many.days}.${note}`;
        const numbers = c.maxPerDay === 1
          ? { needed: c.sessionsPerWeek, available: days, neededLabel: `${c.name} ${w.lesson.many} a week`, availableLabel: `${capital(w.many.days)} ${who} is in` }
          : undefined;
        return { text, ...(numbers ? { numbers } : {}) };
      }
    }
    if (load.uniform && load.lessons > load.periods) {
      const own = load.courseIdxs.map((ci) => model.courses[ci]);
      const names = unique(own.map((c) => c.name));
      const perWeek = unique(own.map((c) => c.sessionsPerWeek));
      const single = names.length === 1;
      const lead = single
        ? `${who} teaches ${names[0]} to ${groupsPhrase(own.flatMap(groupsOf))}${perWeek.length === 1 ? `, ${timesAWeek(perWeek[0])}` : ''}. That's ${n.lessons(load.lessons)}, but ${who} is in for only ${n.slots(load.periods)}.`
        : `${who} has ${n.lessons(load.lessons)} a week, but is in for only ${n.slots(load.periods)}.`;
      return {
        text: `${lead}${note}`,
        numbers: {
          needed: load.lessons,
          available: load.periods,
          neededLabel: single ? `${names[0]} ${w.lesson.many} needed` : `${capital(w.lesson.many)} ${who} teaches`,
          availableLabel: `${capital(w.slot.many)} ${who} is in`,
        },
      };
    }
    const t = model.teachers[ti];
    if (kinds.has('teacher_cap') && Number.isFinite(t.maxMin)) {
      const minutes = sum(load.courseIdxs.map((ci) => model.courses[ci].sessionsPerWeek * model.courses[ci].durMin));
      if (minutes > t.maxMin) {
        return {
          text: `${who} teaches at most ${minutesText(t.maxMin)} a week, but has ${minutesText(minutes)} of ${w.lesson.many}.${note}`,
          numbers: { needed: minutes, available: t.maxMin, neededLabel: `Minutes ${who} teaches`, availableLabel: `Most minutes for ${who}` },
        };
      }
    }
    if (kinds.has('teacher_cap') && t.maxDays < 7 && !kinds.has('teacher_days') && !kinds.has('teacher_windows')) {
      return { text: `${who} works at most ${t.maxDays} ${t.maxDays === 1 ? w.one.days : w.many.days} a week, and that leaves too little time for ${coursesText(core)}.${note}` };
    }
    if (kinds.has('teacher_cap') && !kinds.has('teacher_days') && !kinds.has('teacher_windows')) {
      return { text: `${who}'s limits leave too little time for ${coursesText(core)}.${note}` };
    }
    return { text: `${who} isn't free when ${coursesText(core)} can happen.${note}` };
  }

  // The rules a person's days, hours or limits came from (the free generator folds them in).
  function ruleNote(id, kinds) {
    const info = n.idMap && n.idMap.teachers && n.idMap.teachers[id];
    if (!info || !n.setup) return '';
    const wanted = (r) => (r.kind === 'availability' ? kinds.has('teacher_days') || kinds.has('teacher_windows') : kinds.has('teacher_cap'));
    const texts = list(info.ruleIds)
      .map((rid) => list(n.setup.rules).find((r) => r.id === rid))
      .filter((r) => r && wanted(r) && r.text)
      .map((r) => `"${r.text}"`);
    return texts.length ? ` That comes from ${listText(unique(texts))}.` : '';
  }

  const personIds = unique(items.filter((i) => PERSON_TYPES.has(i.type)).map((i) => i.teacherId));
  for (const id of personIds) {
    const kinds = new Set(items.filter((i) => PERSON_TYPES.has(i.type) && i.teacherId === id).map((i) => i.type));
    add(personCause(id, kinds));
  }

  // ── A Must rule.
  for (const item of items.filter((i) => i.type === 'rule')) {
    const info = n.idMap && n.idMap.rules && n.idMap.rules[item.ruleId];
    const rule = list(input.rules).find((r) => r.ruleId === item.ruleId);
    if (rule) mark(demandWhere((c) => targets(rule, c, model)));
    if (info && info.id === null && info.personId) {
      add(limitsCause(info.personId));
      continue;
    }
    const text = n.ruleText(item.ruleId);
    add({ text: text ? `Your rule "${text}" can't be kept with everything else.` : "One of your rules can't be kept with everything else." });
  }

  // A person's own most a day or a week.
  function limitsCause(personId) {
    const who = n.person(personId);
    const ti = model.teacherIndex.get(personId);
    const person = n.setup && list(n.setup.people).find((p) => p.id === personId);
    if (!who || ti === undefined || !person) return null;
    const load = personLoad(model, ti);
    mark(demandWhere((c) => [...c.teacherCands].includes(ti)));
    const label = { neededLabel: `${capital(w.lesson.many)} ${who} teaches`, availableLabel: `Most ${who} takes` };
    if (person.maxPerWeek != null && load.lessons > person.maxPerWeek) {
      return { text: `${who} takes at most ${person.maxPerWeek} ${w.lesson.many} a week, but has ${n.lessons(load.lessons)}.`, numbers: { needed: load.lessons, available: person.maxPerWeek, ...label } };
    }
    if (person.maxPerDay != null && load.lessons > person.maxPerDay * load.daysOpen) {
      const most = person.maxPerDay * load.daysOpen;
      return { text: `${who} takes at most ${person.maxPerDay} a day on ${load.daysOpen} ${load.daysOpen === 1 ? w.one.days : w.many.days}, so ${most} a week, but has ${n.lessons(load.lessons)}.`, numbers: { needed: load.lessons, available: most, ...label } };
    }
    return { text: `${who}'s most a day or a week leaves too little room for their ${w.lesson.many}.` };
  }

  // ── Split lessons that run side by side.
  for (const item of items.filter((i) => i.type === 'parallel_group')) {
    const members = model.courses.filter((c) => c.parallelGroup === item.parallelGroup);
    if (!members.length) continue;
    mark(members.map((c) => c.id));
    const names = unique(members.map((c) => c.name));
    add({ text: `${listText(names)} for ${groupsPhrase(members.flatMap(groupsOf))} run at the same time, and there's no time that suits them all.` });
  }

  // ── Breaks and other fixed blocks.
  for (const item of items.filter((i) => i.type === 'fixed_block')) {
    const blocks = list(input.fixedBlocks);
    const found = item.label != null
      ? blocks.filter((b) => b.label === item.label)
      : Number.isInteger(item.index) && blocks[item.index] ? [blocks[item.index]] : [];
    if (!found.length) continue;
    const first = found[0];
    const name = item.label != null && item.label !== ''
      ? item.label
      : `A fixed block on ${n.day(first.day)}, ${n.span(first.startMin, first.endMin)},`;
    const scoped = found.every((b) => list(b.classGroupIds).length > 0);
    const blockGroups = new Set(found.flatMap((b) => list(b.classGroupIds)));
    const hit = demandWhere((c) => !scoped || groupsOf(c).some((g) => blockGroups.has(g)));
    mark(hit);
    const verb = unique(hit.map((id) => n.courseLabel(id))).length === 1 ? 'needs' : 'need';
    add({ text: hit.length ? `${name} takes time that ${coursesText(hit)} ${verb}.` : `${name} takes time the week needs.` });
  }

  // ── Period rules (the planner's).
  for (const item of items.filter((i) => i.type === 'period_rule')) {
    const rule = Number.isInteger(item.index) ? list(input.periodRules)[item.index] : null;
    if (!rule) continue;
    const who = n.person(rule.teacherId) || `a ${w.one.people}`;
    const when = `${n.clock(rule.startMin)} to ${n.clock(rule.endMin)}`;
    const text = rule.kind === 'teach'
      ? `${who} has to teach ${n.group(rule.classGroupId) || `a ${w.one.groups}`} from ${when} on ${rule.minPerWeek} ${rule.minPerWeek === 1 ? w.one.days : w.many.days} a week, and that can't fit with everything else.`
      : `${who} has to keep ${n.slots(rule.minPerWeek)} free from ${when} each week, and that can't fit with everything else.`;
    add({ text });
  }

  // ── Lessons someone moved and locked.
  for (const item of items.filter((i) => i.type === 'pin')) {
    const pin = list(input.pins).find((p) => p.courseId === item.courseId && p.sessionIndex === item.sessionIndex);
    if (!pin) continue;
    explained.add(pin.courseId);
    const info = n.course(pin.courseId);
    const name = (info && info.name) || w.lesson.one;
    add({ text: `The ${name} ${w.lesson.one} you moved to ${n.day(pin.day)} at ${n.clock(pin.startMin)} can't stay there.` });
  }

  // ── Lessons left over: their person, class, room or week.
  let left = demand.filter((id) => !explained.has(id));
  const take = (ids) => {
    mark(ids);
    left = left.filter((id) => !explained.has(id));
  };
  model.teachers.forEach((t, ti) => {
    if (!left.length || !n.person(t.id)) return;
    const theirs = left.filter((id) => {
      const c = courseOf(id);
      return c.teacherCands.length === 1 && c.teacherCands[0] === ti;
    });
    if (!theirs.length) return;
    const load = personLoad(model, ti);
    if (load.uniform && load.lessons > load.periods) {
      add(personCause(t.id, new Set()));
      take(theirs);
    }
  });
  model.classGroups.forEach((g, gi) => {
    if (!left.length) return;
    const theirs = left.filter((id) => courseOf(id).classIdxs.includes(gi));
    if (!theirs.length) return;
    const load = groupLoad(model, gi);
    if (!load.uniform || load.lessons <= load.periods) return;
    const name = n.group(g.id) || `A ${w.one.groups}`;
    add({
      text: `${name} has ${n.lessons(load.lessons)}, but only ${n.slots(load.periods)} in the week.`,
      numbers: { needed: load.lessons, available: load.periods, neededLabel: `${capital(w.lesson.many)} for ${name}`, availableLabel: `${capital(w.slot.many)} in the week` },
    });
    take(theirs);
  });
  model.rooms.forEach((r, ri) => {
    if (!left.length) return;
    const theirs = left.filter((id) => courseOf(id).roomIdx === ri);
    if (!theirs.length) return;
    const load = roomLoad(model, ri);
    if (!load.uniform || load.lessons <= load.periods) return;
    const name = n.room(r.id) || `A ${w.one.places}`;
    add({
      text: `${name} is needed for ${n.lessons(load.lessons)}, but has only ${n.slots(load.periods)} in the week.`,
      numbers: { needed: load.lessons, available: load.periods, neededLabel: `${capital(w.lesson.many)} in ${name}`, availableLabel: `${capital(w.slot.many)} in the week` },
    });
    take(theirs);
  });
  for (const id of [...left]) {
    const c = courseOf(id);
    const days = model.numDays;
    if (c.sessionsPerWeek <= days * c.maxPerDay) continue;
    add({ text: `${n.courseLabel(id)} is ${timesAWeek(c.sessionsPerWeek)}, at most ${c.maxPerDay} a day, but there ${days === 1 ? 'is' : 'are'} only ${days} ${days === 1 ? w.one.days : w.many.days}.` });
    take([id]);
  }
  if (left.length === 1) add({ text: `${capital(coursesText(left))} doesn't fit in the week.` });
  else if (left.length) add({ text: `${capital(coursesText(left))} don't fit together in the week.` });

  return causes.slice(0, MAX_CAUSES);
}

// Whether a solver rule's target takes in course c (any list it names).
function targets(rule, c, model) {
  const t = rule.target || {};
  const has = (k) => Array.isArray(t[k]) && t[k].length > 0;
  if (!['courseIds', 'teacherIds', 'classGroupIds', 'roomIds'].some(has)) return true;
  if (has('courseIds') && t.courseIds.includes(c.id)) return true;
  if (has('teacherIds') && [...c.teacherCands].some((ti) => t.teacherIds.includes(model.teachers[ti].id))) return true;
  if (has('classGroupIds') && c.classIdxs.some((gi) => t.classGroupIds.includes(model.classGroups[gi].id))) return true;
  if (has('roomIds') && c.roomIdx >= 0 && t.roomIds.includes(model.rooms[c.roomIdx].id)) return true;
  return false;
}

module.exports = { usableCore, describeCore, nothingWorded };
