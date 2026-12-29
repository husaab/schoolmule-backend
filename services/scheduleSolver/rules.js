// Rule evaluation for the solver input's `rules` list. Pure: it reads the RAW
// input and a list of placed sessions, nothing else. The validator turns Must
// offences into violations; evaluatePreferences reports Prefer offences as
// misses. schedule-solver/rules.py ports this file, and its metrics must give
// the same numbers, so keep the two in step.
//
// Targets. A session belongs to every group in its course's classGroupIds
// (a combined lesson), or to its classGroupId when that list is absent.
//   - window, spread, same_time, order pick sessions with a filter: a session
//     matches when it matches every target list that is present and
//     non-empty (courseIds, teacherIds, classGroupIds by membership,
//     roomIds). spread and same_time then judge each course on its own.
//   - availability, consecutive and load judge each listed person
//     (teacherIds), group (classGroupIds) and place (roomIds) on its own.
//     Two sessions of one target with the same day, start and end count once
//     (split lessons share a group's time).
//
// Windows (window and availability). On a session's day, the windows that
// apply are those with that day or without a day. They are sorted by
// (start, end) and merged wherever the next starts at or before the current
// end, so touching and overlapping windows join into one before checking.
//
// Offences. A Must rule gives one violation per offence. A Prefer rule's
// `count` in `missed` is its number of offences. The unit per kind:
//   window        one per target session that breaks the windows. 'only':
//                 the session must lie inside one merged window. 'never': it
//                 must not overlap any window.
//   availability  one per (target, distinct day/start/end of that target's
//                 sessions) that breaks the windows, judged as for window.
//   spread        maxPerDay: one per (course, day) with more sessions than the
//                 cap. maxDaysWithRepeats: one per course whose days with two
//                 or more sessions outnumber the cap. notConsecutiveDays: one
//                 per (course, ISO day d) with sessions on both d and d + 1
//                 (no wrap from day 7 to day 1).
//   consecutive   one per run longer than maxInRow, per target per day. Walk
//                 the target's sessions by start; a run goes on while the gap
//                 from the run's latest end to the next start is less than
//                 breakMinutes (default 10).
//   load          maxPerDay: one per (target, day) over the cap. maxPerWeek:
//                 one per target whose sessions in the week exceed the cap.
//                 maxDaysPerWeek: one per target working on more days.
//   same_time     one per course whose sessions start at more than one time.
//   order         one per (group, day) where a session of beforeActivityIds
//                 ends after a target session starts. Courses in
//                 beforeActivityIds are never target sessions themselves.
//                 With target.classGroupIds set, only those groups of a
//                 target session (a combined lesson has several) are judged.
//   unknown kind  one offence (fails closed; normalize rejects these first).
// Only the counts are the contract. The order of violations is not.

const KINDS = ['window', 'availability', 'spread', 'consecutive', 'load', 'same_time', 'order'];
const CODE_BY_KIND = {
  window: 'RULE_WINDOW',
  availability: 'RULE_AVAILABILITY',
  spread: 'RULE_SPREAD',
  consecutive: 'RULE_CONSECUTIVE',
  load: 'RULE_LOAD',
  same_time: 'RULE_SAME_TIME',
  order: 'RULE_ORDER',
};
const TARGET_FIELDS = ['courseIds', 'teacherIds', 'classGroupIds', 'roomIds'];
const DEFAULT_BREAK_MINUTES = 10;
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// The groups a session occupies: every group of a combined lesson.
function sessionGroupIds(course, session) {
  if (course && Array.isArray(course.classGroupIds) && course.classGroupIds.length > 0) {
    return course.classGroupIds;
  }
  return [session.classGroupId];
}

function parallelTag(course) {
  return course && typeof course.parallelGroup === 'string' && course.parallelGroup !== ''
    ? course.parallelGroup
    : null;
}

// True when the input needs CP-SAT: rules, a combined lesson or a split lesson.
function usesNewFeatures(rawInput) {
  if (!rawInput || typeof rawInput !== 'object') return false;
  if (Array.isArray(rawInput.rules) && rawInput.rules.length > 0) return true;
  return (rawInput.courses || []).some(
    (c) =>
      c && ((Array.isArray(c.classGroupIds) && c.classGroupIds.length > 1) || c.parallelGroup != null)
  );
}

function hhmm(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function buildContext(rawInput, sessions) {
  const courseById = new Map((rawInput.courses || []).map((c) => [c.courseId, c]));
  const nameMap = (items, idKey) => new Map((items || []).map((x) => [x[idKey], x.name || x[idKey]]));
  const dayLabels = new Map(
    (rawInput.days || [])
      .filter((d) => typeof d.label === 'string' && d.label !== '')
      .map((d) => [d.day, d.label])
  );
  const items = (sessions || []).map((s) => {
    const course = courseById.get(s.courseId);
    return { s, groups: sessionGroupIds(course, s), name: s.courseName || course?.name || s.courseId };
  });
  return {
    items,
    teacherName: nameMap(rawInput.teachers, 'teacherId'),
    groupName: nameMap(rawInput.classGroups, 'classGroupId'),
    roomName: nameMap(rawInput.rooms, 'roomId'),
    dayText: (iso) => dayLabels.get(iso) || WEEKDAYS[iso - 1] || `day ${iso}`,
  };
}

const when = (ctx, s) => `${ctx.dayText(s.day)} ${hhmm(s.startMin)}-${hhmm(s.endMin)}`;

// Activity kinds: a session must match every present, non-empty target list.
function matchesTarget(target, item) {
  const t = target || {};
  if (listOf(t.courseIds).length && !t.courseIds.includes(item.s.courseId)) return false;
  if (listOf(t.teacherIds).length && !t.teacherIds.includes(item.s.teacherId)) return false;
  if (listOf(t.roomIds).length && !t.roomIds.includes(item.s.roomId)) return false;
  if (listOf(t.classGroupIds).length && !item.groups.some((g) => t.classGroupIds.includes(g))) return false;
  return true;
}

function selected(ctx, rule) {
  return ctx.items.filter((item) => matchesTarget(rule.target, item));
}

// Entity kinds: each listed person, group and place, with its own sessions.
function entities(ctx, rule) {
  const t = rule.target || {};
  return [
    ...listOf(t.teacherIds).map((id) => ({
      label: ctx.teacherName.get(id) || id,
      items: ctx.items.filter((i) => i.s.teacherId === id),
    })),
    ...listOf(t.classGroupIds).map((id) => ({
      label: ctx.groupName.get(id) || id,
      items: ctx.items.filter((i) => i.groups.includes(id)),
    })),
    ...listOf(t.roomIds).map((id) => ({
      label: ctx.roomName.get(id) || id,
      items: ctx.items.filter((i) => i.s.roomId === id),
    })),
  ];
}

function groupBy(items, keyOf) {
  const map = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

const sortedDays = (byDay) => [...byDay.keys()].sort((a, b) => a - b);

// Distinct [start, end] intervals, sorted: split lessons count once.
function distinctIntervals(items) {
  const seen = new Map();
  for (const { s } of items) seen.set(`${s.startMin}-${s.endMin}`, [s.startMin, s.endMin]);
  return [...seen.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

// The windows that apply on `day`, sorted and merged where they touch or overlap.
function mergedWindows(windows, day) {
  const spans = listOf(windows)
    .filter((w) => w.day == null || w.day === day)
    .map((w) => [w.startMin, w.endMin])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [start, end] of spans) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function breaksWindows(s, params) {
  const spans = mergedWindows(params.windows, s.day);
  if (params.mode === 'never') {
    return spans.some(([start, end]) => s.startMin < end && start < s.endMin);
  }
  return !spans.some(([start, end]) => s.startMin >= start && s.endMin <= end);
}

function windowText(params) {
  return params.mode === 'never' ? 'is at a time it should avoid' : 'is outside the times it is kept to';
}

function windowOffences(ctx, rule) {
  const params = rule.params || {};
  return selected(ctx, rule)
    .filter((item) => breaksWindows(item.s, params))
    .map((item) => `"${item.name}" (${when(ctx, item.s)}) ${windowText(params)}.`);
}

function availabilityOffences(ctx, rule) {
  const params = rule.params || {};
  const out = [];
  for (const entity of entities(ctx, rule)) {
    // One per distinct time: split lessons in one group share it.
    const byTime = groupBy(entity.items, (i) => `${i.s.day}|${i.s.startMin}|${i.s.endMin}`);
    for (const [item] of byTime.values()) {
      if (breaksWindows(item.s, params)) {
        out.push(`${entity.label} is not available for "${item.name}" (${when(ctx, item.s)}).`);
      }
    }
  }
  return out;
}

function spreadOffences(ctx, rule) {
  const p = rule.params || {};
  const out = [];
  for (const items of groupBy(selected(ctx, rule), (i) => i.s.courseId).values()) {
    const name = items[0].name;
    const byDay = groupBy(items, (i) => i.s.day);
    const days = sortedDays(byDay);
    if (Number.isInteger(p.maxPerDay)) {
      for (const day of days) {
        const count = byDay.get(day).length;
        if (count > p.maxPerDay) {
          out.push(`"${name}" has ${count} lessons on ${ctx.dayText(day)}; the rule allows ${p.maxPerDay}.`);
        }
      }
    }
    if (Number.isInteger(p.maxDaysWithRepeats)) {
      const repeatDays = days.filter((day) => byDay.get(day).length > 1);
      if (repeatDays.length > p.maxDaysWithRepeats) {
        out.push(
          `"${name}" repeats on ${repeatDays.length} days; the rule allows ${p.maxDaysWithRepeats}.`
        );
      }
    }
    if (p.notConsecutiveDays === true) {
      for (const day of days) {
        if (byDay.has(day + 1)) {
          out.push(`"${name}" is on ${ctx.dayText(day)} and ${ctx.dayText(day + 1)}, days in a row.`);
        }
      }
    }
  }
  return out;
}

function consecutiveOffences(ctx, rule) {
  const p = rule.params || {};
  const gapBreaks = Number.isFinite(p.breakMinutes) ? p.breakMinutes : DEFAULT_BREAK_MINUTES;
  const out = [];
  for (const entity of entities(ctx, rule)) {
    const byDay = groupBy(entity.items, (i) => i.s.day);
    for (const day of sortedDays(byDay)) {
      let run = null;
      const runs = [];
      for (const [start, end] of distinctIntervals(byDay.get(day))) {
        if (run && start - run.end < gapBreaks) {
          run.count += 1;
          run.end = Math.max(run.end, end);
        } else {
          run = { start, end, count: 1 };
          runs.push(run);
        }
      }
      for (const r of runs) {
        if (r.count > p.maxInRow) {
          out.push(
            `${entity.label} has ${r.count} lessons in a row on ${ctx.dayText(day)} (${hhmm(r.start)}-${hhmm(r.end)}); the rule allows ${p.maxInRow}.`
          );
        }
      }
    }
  }
  return out;
}

function loadOffences(ctx, rule) {
  const p = rule.params || {};
  const out = [];
  for (const entity of entities(ctx, rule)) {
    const byDay = groupBy(entity.items, (i) => i.s.day);
    const days = sortedDays(byDay);
    const perDay = new Map(days.map((day) => [day, distinctIntervals(byDay.get(day)).length]));
    if (Number.isInteger(p.maxPerDay)) {
      for (const day of days) {
        if (perDay.get(day) > p.maxPerDay) {
          out.push(
            `${entity.label} has ${perDay.get(day)} lessons on ${ctx.dayText(day)}; the rule allows ${p.maxPerDay}.`
          );
        }
      }
    }
    if (Number.isInteger(p.maxPerWeek)) {
      const week = [...perDay.values()].reduce((a, b) => a + b, 0);
      if (week > p.maxPerWeek) {
        out.push(`${entity.label} has ${week} lessons this week; the rule allows ${p.maxPerWeek}.`);
      }
    }
    if (Number.isInteger(p.maxDaysPerWeek) && days.length > p.maxDaysPerWeek) {
      out.push(`${entity.label} has lessons on ${days.length} days; the rule allows ${p.maxDaysPerWeek}.`);
    }
  }
  return out;
}

function sameTimeOffences(ctx, rule) {
  const out = [];
  for (const items of groupBy(selected(ctx, rule), (i) => i.s.courseId).values()) {
    const starts = [...new Set(items.map((i) => i.s.startMin))].sort((a, b) => a - b);
    if (starts.length > 1) {
      out.push(`"${items[0].name}" starts at ${starts.map(hhmm).join(', ')}; the rule wants one time.`);
    }
  }
  return out;
}

function orderOffences(ctx, rule) {
  const before = new Set(listOf((rule.params || {}).beforeActivityIds));
  const targets = selected(ctx, rule).filter((i) => !before.has(i.s.courseId));
  const befores = ctx.items.filter((i) => before.has(i.s.courseId));
  const onlyGroups = listOf((rule.target || {}).classGroupIds);
  const out = [];
  const keyed = new Map(); // "group|day" -> { group, day, targets }
  for (const item of targets) {
    for (const group of item.groups) {
      if (onlyGroups.length > 0 && !onlyGroups.includes(group)) continue;
      const key = `${group}|${item.s.day}`;
      if (!keyed.has(key)) keyed.set(key, { group, day: item.s.day, targets: [] });
      keyed.get(key).targets.push(item);
    }
  }
  for (const { group, day, targets: dayTargets } of keyed.values()) {
    const dayBefores = befores.filter((i) => i.s.day === day && i.groups.includes(group));
    if (dayBefores.length === 0) continue;
    const lastEnd = Math.max(...dayBefores.map((i) => i.s.endMin));
    const firstStart = Math.min(...dayTargets.map((i) => i.s.startMin));
    if (lastEnd > firstStart) {
      out.push(
        `${ctx.groupName.get(group) || group} has "${dayTargets[0].name}" at ${hhmm(firstStart)} on ${ctx.dayText(day)}, before a lesson that should come first ends at ${hhmm(lastEnd)}.`
      );
    }
  }
  return out;
}

const OFFENCES_BY_KIND = {
  window: windowOffences,
  availability: availabilityOffences,
  spread: spreadOffences,
  consecutive: consecutiveOffences,
  load: loadOffences,
  same_time: sameTimeOffences,
  order: orderOffences,
};

function ruleOffences(ctx, rule) {
  const evaluate = OFFENCES_BY_KIND[rule && rule.kind];
  if (!evaluate) return [`Rule "${rule && rule.ruleId}" has a kind the checker doesn't know.`];
  return evaluate(ctx, rule);
}

// Plain code-unit order (Python's sorted() on str agrees for these ids).
const byRuleId = (a, b) => (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0);

// -> { violations: [{code, message, ruleId}], preferences: {kept, total, missed} }
function checkRules(rawInput, sessions) {
  const rules = Array.isArray(rawInput.rules) ? rawInput.rules : [];
  const violations = [];
  const missed = [];
  let total = 0;
  if (rules.length === 0) return { violations, preferences: { kept: 0, total: 0, missed } };
  const ctx = buildContext(rawInput, sessions);
  for (const rule of rules) {
    const offences = ruleOffences(ctx, rule);
    if (rule && rule.strength === 'prefer') {
      total += 1;
      if (offences.length > 0) missed.push({ ruleId: String(rule.ruleId), count: offences.length });
      continue;
    }
    // Anything that isn't Prefer is held to Must: the oracle fails closed.
    const code = CODE_BY_KIND[rule && rule.kind] || 'INVALID_RULE';
    for (const message of offences) violations.push({ code, message, ruleId: rule && rule.ruleId });
  }
  missed.sort(byRuleId);
  return { violations, preferences: { kept: total - missed.length, total, missed } };
}

// -> { kept, total, missed: [{ ruleId, count }] sorted by ruleId }. Prefer rules only.
function evaluatePreferences(rawInput, sessions) {
  return checkRules(rawInput, sessions).preferences;
}

module.exports = {
  KINDS,
  CODE_BY_KIND,
  TARGET_FIELDS,
  DEFAULT_BREAK_MINUTES,
  sessionGroupIds,
  parallelTag,
  usesNewFeatures,
  checkRules,
  evaluatePreferences,
};
