// The model's reply (names and wording only) turned into a TimetableSetup.
// Code makes every id (slugId) and resolves every name; the model never sees
// or makes an id. Only the fields this file reads are ever copied, so
// anything else in the reply (extra fields, a hostile paste's inventions) is
// dropped here. Pure.
//
//   toSetup(reply, { template }) ->
//     { setup, unsized: Set<activityId>, unsure: Set<ruleId>, unhandled: [{ quote, reason }],
//       assumptions: [{ ruleId?, text }], cycle: the model said the school runs on a rotating cycle }
//
// Names resolve exactly first, then by the names.js key (case, accents,
// punctuation and spacing ignored). A name that resolves to nothing becomes
// an `unhandled` line; a rule whose target names resolve to nothing is
// dropped rather than widened to everyone. `unsized` holds the lessons whose
// count the description didn't give (stored as 1 until the leftover question
// is answered); `unsure` the rules whose strength the model couldn't tell
// (stored as Prefer, and asked about).

const LIMITS = require('../../../config/timetableLimits');
const { TEMPLATES, wordsFor, listText } = require('../templates');
const { slugId, nameKey } = require('../names');
const { RULE_KINDS } = require('../setupSchema');
const { ASSUMED_FROM_TEXT } = require('./quotes');

const WEEKDAY_LABELS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const WEEKDAY_KEYS = {
  monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3, thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5, saturday: 6, sat: 6, sunday: 7, sun: 7,
};
const MAX_DAYS = 7;

/** One text for a value whatever its keys' order: two rules with the same key say the same thing. */
const canonical = (v) => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
};
const ruleKey = (rule) => canonical({ kind: rule.kind, strength: rule.strength, target: rule.target, params: rule.params });
// Room for the template's own rules on top of what was read.
const MAX_READ_RULES = LIMITS.MAX_RULES - 10;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);
const str = (v, max = 120) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const unique = (items) => [...new Set(items)];
const int = (v, min, max) => {
  const n = typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};
const names = (v) =>
  list(v).map((x) => str(typeof x === 'string' ? x : isObj(x) ? x.name : '')).filter(Boolean);

/** "08:30", "8:30", "3:15 pm", "3pm" -> minutes after midnight, or null. */
function parseTime(v) {
  if (typeof v !== 'string') return null;
  const m = /^\s*(\d{1,2})(?:[:.h](\d{2}))?\s*([ap])?\.?\s*m?\.?\s*$/i.exec(v);
  if (!m || (m[2] === undefined && !m[3])) return null;
  let h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  if (min > 59) return null;
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    if (m[3].toLowerCase() === 'p' && h !== 12) h += 12;
    if (m[3].toLowerCase() === 'a' && h === 12) h = 0;
  }
  if (h > 24 || (h === 24 && min > 0)) return null;
  return h * 60 + min;
}

function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.startMin < last.endMin) last.endMin = Math.max(last.endMin, r.endMin);
    else out.push({ ...r });
  }
  return out;
}

function toSetup(reply, { template }) {
  const t = TEMPLATES[template] || TEMPLATES.school;
  const w = wordsFor(t.id);
  const school = t.dayMode === 'weekday';
  const r = isObj(reply) ? reply : {};

  const taken = new Set();
  const newId = (name, fallback) => {
    const id = slugId(name, taken, fallback);
    taken.add(id);
    return id;
  };
  const unhandled = [];
  const assumptions = [];
  const note = (quote, reason) => unhandled.push({ quote: String(quote || ''), reason });
  const noMatch = (name, kind) => note(name, `We couldn't match "${name}" to a ${kind} in your list.`);

  // Name indexes: an exact name first, then the names.js key.
  const index = () => ({ exact: new Map(), key: new Map() });
  const idx = { groups: index(), people: index(), places: index() };
  const remember = (kind, name, id) => {
    if (!idx[kind].exact.has(name)) idx[kind].exact.set(name, id);
    const k = nameKey(name);
    if (k && !idx[kind].key.has(k)) idx[kind].key.set(k, id);
  };
  const resolve = (kind, name) => idx[kind].exact.get(name) || idx[kind].key.get(nameKey(name)) || null;

  const setup = {
    version: 1,
    template: t.id,
    defaultMinutes: int(r.lessonMinutes, 5, 480) || t.defaults.minutes,
    days: [],
    groups: [],
    people: [],
    places: [],
    activities: [],
    rules: [],
  };
  if (!int(r.lessonMinutes, 5, 480)) {
    assumptions.push({ text: `You didn't say how long a ${w.lesson.one} is, so we used ${setup.defaultMinutes} minutes.` });
  }

  // ── Groups, people and places.
  const capped = (key, items, max) => {
    if (items.length > max) note('', `Up to ${max} ${w.many[key]} for now.`);
    return items.slice(0, max);
  };
  for (const name of capped('groups', names(r.groups), LIMITS.MAX_GROUPS)) {
    const id = newId(name, 'group');
    setup.groups.push({ id, name });
    remember('groups', name, id);
  }
  const peopleIn = capped('people', list(r.people).filter((p) => isObj(p) && str(p.name)), LIMITS.MAX_PEOPLE);
  for (const p of peopleIn) {
    const name = str(p.name);
    const id = newId(name, 'person');
    const person = { id, name };
    const role = str(p.role, 80);
    if (role) person.role = role;
    const limits = isObj(p.limits) ? p.limits : {};
    const perDay = int(limits.maxPerDay, 1, 50);
    const perWeek = int(limits.maxPerWeek, 1, 200);
    const days = int(limits.maxDaysPerWeek, 1, 7);
    if (perDay) person.maxPerDay = perDay;
    if (perWeek) person.maxPerWeek = perWeek;
    if (days) person.maxDaysPerWeek = days;
    setup.people.push(person);
    remember('people', name, id);
  }
  for (const name of capped('places', names(r.places), LIMITS.MAX_PLACES)) {
    const id = newId(name, 'place');
    setup.places.push({ id, name });
    remember('places', name, id);
  }
  const resolveAll = (kind, wanted, label) => {
    const ids = [];
    for (const name of wanted) {
      const id = resolve(kind, name);
      if (id) ids.push(id);
      else noMatch(name, label);
    }
    return unique(ids);
  };

  // ── Days, their hours and breaks.
  const dayIn = [];
  if (school) {
    const isos = [];
    for (const label of names(r.days)) {
      const iso = WEEKDAY_KEYS[nameKey(label)];
      if (!iso) note(label, `We couldn't tell which weekday "${label}" is.`);
      else if (!isos.includes(iso)) isos.push(iso);
    }
    isos.sort((a, b) => a - b).forEach((iso) => dayIn.push({ label: WEEKDAY_LABELS[iso - 1], iso }));
  } else {
    const labels = unique(names(r.days).map((l) => str(l, 40)));
    if (labels.length > MAX_DAYS) note('', `Up to ${MAX_DAYS} ${w.many.days} for now.`);
    labels.slice(0, MAX_DAYS).forEach((label, i) => dayIn.push({ label, iso: i + 1 }));
  }
  if (!dayIn.length) t.defaults.days.forEach((d) => dayIn.push({ label: d.label, iso: d.iso }));
  setup.days = dayIn.map(({ label, iso }) => ({ id: newId(label, 'day'), label, iso, ranges: [], breaks: [] }));

  const findDay = (name) => {
    const k = nameKey(name);
    const byLabel = setup.days.find((d) => nameKey(d.label) === k);
    if (byLabel) return byLabel;
    const iso = school ? WEEKDAY_KEYS[k] : null;
    return iso ? setup.days.find((d) => d.iso === iso) || null : null;
  };
  // The days a list of names means: every day when it's empty, and none of a name we can't place.
  const daysFor = (wanted, quote) => {
    const named = names(wanted);
    if (!named.length) return setup.days;
    const out = [];
    for (const name of named) {
      const day = findDay(name);
      if (day) out.push(day);
      else note(quote || name, `We couldn't tell which ${w.one.days} "${name}" is.`);
    }
    return unique(out);
  };

  let anyRange = false;
  for (const range of list(r.dayRanges)) {
    if (!isObj(range)) continue;
    const startMin = parseTime(range.start);
    const endMin = parseTime(range.end);
    if (startMin === null || endMin === null || endMin <= startMin) {
      note(`${str(range.start, 10)} to ${str(range.end, 10)}`, "We couldn't read these hours.");
      continue;
    }
    for (const day of daysFor(range.days)) {
      day.ranges.push({ startMin, endMin });
      anyRange = true;
    }
  }
  if (!anyRange) {
    for (const day of setup.days) day.ranges.push({ startMin: t.defaults.startMin, endMin: t.defaults.endMin });
  }
  for (const day of setup.days) day.ranges = mergeRanges(day.ranges);

  const breakIds = new Map(); // name key -> id, the same id on every day
  const breakTimes = new Map(); // name key -> [{ dayId, startMin, endMin }]
  for (const b of list(r.breaks)) {
    if (!isObj(b)) continue;
    const label = str(b.name, 60) || 'Break';
    const startMin = parseTime(b.start);
    const endMin = parseTime(b.end);
    if (startMin === null || endMin === null || endMin <= startMin) {
      note(label, `We couldn't read the times of ${label}.`);
      continue;
    }
    const groupNames = names(b.groups);
    let groupIds = null;
    if (groupNames.length) {
      groupIds = resolveAll('groups', groupNames, w.one.groups);
      if (!groupIds.length) continue;
    }
    const key = nameKey(label) || label;
    let placed = false;
    for (const day of daysFor(b.days, label)) {
      if (!day.ranges.some((x) => startMin < x.endMin && endMin > x.startMin)) continue;
      if (!breakIds.has(key)) breakIds.set(key, newId(label, 'break'));
      const id = breakIds.get(key);
      day.breaks.push({ id, label, startMin, endMin, ...(groupIds ? { groupIds } : {}) });
      if (!breakTimes.has(key)) breakTimes.set(key, []);
      breakTimes.get(key).push({ dayId: day.id, startMin, endMin });
      placed = true;
    }
    if (!placed) note(label, `${label} isn't within the open hours, so we left it out.`);
  }
  for (const day of setup.days) day.breaks.sort((a, b) => a.startMin - b.startMin);

  // ── Activities: one per group unless together; unknown counts are 1 for now.
  // Kept within the caps on lessons and lessons a week, saying what was left out.
  const unsized = new Set();
  const groupName = new Map(setup.groups.map((g) => [g.id, g.name]));
  const splits = new Map(); // parallelGroup -> { label, members }
  let full = false;
  let lessons = 0;
  let overWeek = false;
  const weekFull = () => {
    if (!overWeek) note('', `Up to ${LIMITS.MAX_SESSIONS_PER_WEEK} ${w.lesson.many} a week for now, so we left out the rest.`);
    overWeek = true;
  };
  for (const a of list(r.activities)) {
    if (!isObj(a)) continue;
    const name = str(a.name, 80);
    if (!name) {
      note('', `A ${w.one.activities} without a name was left out.`);
      continue;
    }
    const groupNames = names(a.groups);
    const groupIds = resolveAll('groups', groupNames, w.one.groups);
    if (!groupIds.length) {
      if (!groupNames.length) note(name, `We couldn't tell which ${w.many.groups} have ${name}.`);
      continue;
    }
    const peopleIds = resolveAll('people', names(a.people), w.one.people);
    let placeId = null;
    const placeName = str(a.place);
    if (placeName) {
      placeId = resolve('places', placeName);
      if (!placeId) noMatch(placeName, w.one.places);
    }
    const perWeek = int(a.perWeek, 1, 60);
    const minutes = int(a.minutes, 5, 480);
    const splitLabel = str(a.splitGroup, 40);
    const sets = a.together === true ? [groupIds] : groupIds.map((g) => [g]);
    for (const gids of sets) {
      if (setup.activities.length >= LIMITS.MAX_ACTIVITIES) {
        if (!full) note('', `Up to ${LIMITS.MAX_ACTIVITIES} ${w.many.activities} for now.`);
        full = true;
        break;
      }
      if (lessons + (perWeek || 1) > LIMITS.MAX_SESSIONS_PER_WEEK) {
        weekFull();
        continue;
      }
      lessons += perWeek || 1;
      const id = newId(`${gids.map((g) => groupName.get(g)).join(' ')} ${name}`, 'lesson');
      const activity = { id, name, groupIds: [...gids], peopleIds: [...peopleIds], perWeek: perWeek || 1 };
      if (placeId) activity.placeId = placeId;
      if (minutes && minutes !== setup.defaultMinutes) activity.minutes = minutes;
      if (!perWeek) unsized.add(id);
      if (splitLabel) {
        const tag = `${slugId(splitLabel, new Set(), 'split')}${sets.length > 1 ? `-${gids[0]}` : ''}`;
        activity.parallelGroup = tag;
        if (!splits.has(tag)) splits.set(tag, { label: splitLabel, members: [] });
        splits.get(tag).members.push(activity);
      }
      setup.activities.push(activity);
    }
  }
  // Lessons that run side by side need the same count and length; otherwise they don't run side by side.
  for (const { label, members } of splits.values()) {
    const length = (x) => x.minutes || setup.defaultMinutes;
    const same = members.every((m) => m.perWeek === members[0].perWeek && length(m) === length(members[0]));
    if (members.length > 1 && same) continue;
    for (const m of members) delete m.parallelGroup;
    if (members.length > 1) note(label, `We couldn't tell how ${label} lines up, so those ${w.lesson.many} don't run at the same time.`);
  }

  // "teaches": a person named for a subject that has nobody yet. When one
  // person claims the subject, it's theirs in every class. When several do,
  // a lesson goes to the one tied to its class by name or role ("Grade 4
  // teacher", "Homeroom, Grade 4"), and otherwise stays empty, said plainly.
  const claims = new Map(); // subject key -> [person]
  for (const p of peopleIn) {
    const person = setup.people.find((x) => x.id === resolve('people', str(p.name)));
    for (const subject of names(p.teaches)) {
      const k = nameKey(subject);
      if (!k) continue;
      if (!claims.has(k)) claims.set(k, []);
      if (!claims.get(k).includes(person)) claims.get(k).push(person);
    }
  }
  const words = (v) => ` ${nameKey(v)} `;
  const tiedTo = (person, gids) =>
    gids.some((g) => {
      const key = words(groupName.get(g));
      return words(person.name).includes(key) || (person.role ? words(person.role).includes(key) : false);
    });
  const unsureWho = new Map(); // subject name -> class names
  for (const a of setup.activities) {
    const claimants = claims.get(nameKey(a.name));
    if (!claimants || a.peopleIds.length) continue;
    const tied = claimants.length === 1 ? claimants : claimants.filter((person) => tiedTo(person, a.groupIds));
    if (tied.length === 1) {
      a.peopleIds.push(tied[0].id);
      continue;
    }
    if (!unsureWho.has(a.name)) unsureWho.set(a.name, []);
    unsureWho.get(a.name).push(...a.groupIds.map((g) => groupName.get(g)));
  }
  for (const [subject, classes] of unsureWho) {
    note(subject, `We weren't sure who teaches ${subject} in ${listText(unique(classes))}.`);
  }

  // ── The round robin (leagues): code makes every game, not the model.
  if (t.id === 'league' && isObj(r.roundRobin)) {
    const rr = r.roundRobin;
    const wanted = names(rr.groups);
    const groupIds = wanted.length ? resolveAll('groups', wanted, w.one.groups) : setup.groups.map((g) => g.id);
    const games = (n, perPair) => (n * (n - 1) * perPair) / 2;
    if (groupIds.length >= 2 && lessons + games(groupIds.length, int(rr.perPair, 1, 10) || 1) > LIMITS.MAX_SESSIONS_PER_WEEK) {
      weekFull();
    } else if (groupIds.length >= 2) {
      setup.pairings = {
        mode: 'round_robin',
        groupIds,
        perPair: int(rr.perPair, 1, 10) || 1,
        minutes: int(rr.minutes, 5, 480) || setup.defaultMinutes,
        placeIds: resolveAll('places', names(rr.places), w.one.places),
        name: str(rr.name, 40) || 'Game',
        peopleIds: resolveAll('people', names(rr.people), w.one.people),
      };
    } else {
      note('', `A round robin needs at least two ${w.many.groups}.`);
    }
  }

  // ── Rules.
  const activityIdsByName = (name) => {
    const k = nameKey(name);
    return setup.activities.filter((a) => nameKey(a.name) === k).map((a) => a.id);
  };
  const daySpan = (days) => {
    const ranges = days.flatMap((d) => d.ranges);
    if (!ranges.length) return null;
    return { startMin: Math.min(...ranges.map((x) => x.startMin)), endMin: Math.max(...ranges.map((x) => x.endMin)) };
  };
  const breakOn = (name, day) => {
    const times = breakTimes.get(nameKey(name) || name) || [];
    return (day && times.find((x) => x.dayId === day.id)) || times[0] || null;
  };

  function mapWindow(win, quote) {
    if (!isObj(win)) return null;
    let day = null;
    const dayName = str(win.day);
    if (dayName) {
      day = findDay(dayName);
      if (!day) {
        note(quote || dayName, `We couldn't tell which ${w.one.days} "${dayName}" is.`);
        return null;
      }
    }
    const span = daySpan(day ? [day] : setup.days);
    let startMin = parseTime(win.start);
    let endMin = parseTime(win.end);
    for (const [key, side] of [['beforeBreak', 'end'], ['afterBreak', 'start']]) {
      const breakName = str(win[key]);
      if (!breakName) continue;
      const b = breakOn(breakName, day);
      if (!b) {
        note(quote || breakName, `We couldn't match "${breakName}" to a break in your week.`);
        return null;
      }
      if (side === 'end' && endMin === null) endMin = b.startMin;
      if (side === 'start' && startMin === null) startMin = b.endMin;
    }
    if (startMin === null) startMin = span ? span.startMin : null;
    if (endMin === null) endMin = span ? span.endMin : null;
    if (startMin === null || endMin === null || endMin <= startMin) return null;
    return { ...(day ? { dayId: day.id } : {}), startMin, endMin };
  }

  function mapParams(kind, raw, target, quote) {
    const p = isObj(raw) ? raw : {};
    const out = {};
    const put = (key, min, max) => {
      const n = int(p[key], min, max);
      if (n !== null) out[key] = n;
    };
    switch (kind) {
      case 'window':
      case 'availability': {
        if (p.mode !== 'only' && p.mode !== 'never') return null;
        const windows = list(p.windows).map((x) => mapWindow(x, quote)).filter(Boolean);
        if (!windows.length) return null;
        return { mode: p.mode, windows };
      }
      case 'spread':
        put('maxPerDay', 1, 20);
        put('maxDaysWithRepeats', 0, 7);
        if (p.notConsecutiveDays === true) out.notConsecutiveDays = true;
        return Object.keys(out).length ? out : null;
      case 'consecutive':
        put('maxInRow', 1, 20);
        put('breakMinutes', 1, 240);
        return out.maxInRow ? out : null;
      case 'load':
        put('maxPerDay', 1, 50);
        put('maxPerWeek', 1, 200);
        put('maxDaysPerWeek', 1, 7);
        if (target.peopleIds || !target.groupIds) put('maxSparesPerDay', 0, 20);
        return Object.keys(out).length ? out : null;
      case 'same_time':
        return {};
      case 'order': {
        const own = new Set(target.activityIds || []);
        const before = unique(names(p.before).flatMap(activityIdsByName)).filter((id) => !own.has(id));
        return before.length ? { beforeActivityIds: before } : null;
      }
      case 'avoid_after': {
        const breakName = str(p.break);
        const id = breakName ? breakIds.get(nameKey(breakName) || breakName) : null;
        return id ? { breakId: id } : null;
      }
      default:
        return null;
    }
  }

  const unsure = new Set();
  const TARGETS = [['activities', 'activityIds'], ['people', 'peopleIds'], ['groups', 'groupIds'], ['places', 'placeIds']];
  const ruleIn = list(r.rules).filter(isObj);
  // MAX_READ_RULES leaves room for the template's own rules. Every rule read
  // here, the people's days included, stays within it.
  let rulesFull = false;
  const roomForRule = () => {
    if (setup.rules.length < MAX_READ_RULES) return true;
    if (!rulesFull) note('', `Up to ${MAX_READ_RULES} rules for now, so we left out the rest.`);
    rulesFull = true;
    return false;
  };
  for (const rule of ruleIn) {
    if (!roomForRule()) break;
    const quote = str(rule.quote, 500);
    const text = str(rule.text, 160) || quote.slice(0, 160) || 'A rule from your description';
    const about = quote || text;
    let kind = rule.kind;
    if (!RULE_KINDS.includes(kind)) {
      note(about, "We can't use this kind of rule yet.");
      continue;
    }
    const targetsIn = isObj(rule.targets) ? rule.targets : isObj(rule.target) ? rule.target : {};
    const target = {};
    let lost = false;
    for (const [key, field] of TARGETS) {
      const wanted = names(targetsIn[key]);
      if (!wanted.length) continue;
      const ids = [];
      for (const name of wanted) {
        const got = key === 'activities' ? activityIdsByName(name) : [resolve(key, name)].filter(Boolean);
        if (got.length) ids.push(...got);
        else noMatch(name, key === 'activities' ? w.one.activities : w.one[key]);
      }
      // A rule about someone we can't find is dropped, never widened to everyone.
      if (!ids.length) lost = true;
      else target[field] = unique(ids);
    }
    if (lost) {
      note(about, "We couldn't tell who or what this rule is about.");
      continue;
    }
    // An "availability" of lessons is a window on them.
    if (kind === 'availability' && target.activityIds) kind = 'window';
    if ((kind === 'consecutive' || kind === 'load') && target.activityIds) {
      note(about, `We can't use this rule for ${w.many.activities} yet.`);
      continue;
    }
    if (kind === 'load' && target.placeIds) {
      note(about, `We can't use this rule for ${w.many.places} yet.`);
      continue;
    }
    if ((kind === 'same_time' || kind === 'order') && !target.activityIds) {
      note(about, `We couldn't tell which ${w.many.activities} this rule is about.`);
      continue;
    }
    const params = mapParams(kind, rule.params, target, about);
    if (!params) {
      note(about, "We couldn't turn this into a rule.");
      continue;
    }
    let strength = rule.strength === 'must' || rule.strength === 'prefer' ? rule.strength : null;
    // A spares limit is always kept (shared context: load).
    if (kind === 'load' && params.maxSparesPerDay !== undefined) strength = 'must';
    const id = newId(text, 'rule');
    setup.rules.push({ id, kind, strength: strength || 'prefer', target, params, source: { quote }, text });
    if (!strength) unsure.add(id);
  }

  // People's working days from a list: an availability rule for each, marked as read, not quoted.
  for (const p of peopleIn) {
    const wanted = names(p.days);
    if (!wanted.length) continue;
    const pid = resolve('people', str(p.name));
    // A sentence about this person's times already made their rule: the list adds nothing.
    const said = setup.rules.some((x) => x.kind === 'availability' && canonical(x.target.peopleIds || []) === canonical([pid]));
    if (said) continue;
    const days = daysFor(wanted, str(p.name)).filter((d) => d.ranges.length);
    const open = setup.days.filter((d) => d.ranges.length);
    if (!days.length || days.length >= open.length) continue;
    if (!roomForRule()) break;
    const person = setup.people.find((x) => x.id === pid);
    const id = newId(`${person.name} days`, 'rule');
    setup.rules.push({
      id,
      kind: 'availability',
      strength: 'must',
      target: { peopleIds: [pid] },
      params: { mode: 'only', windows: days.map((d) => ({ dayId: d.id, ...daySpan([d]) })) },
      source: { assumed: ASSUMED_FROM_TEXT },
      text: `${person.name} works ${listText(days.map((d) => d.label))}`,
    });
    assumptions.push({ ruleId: id, text: ASSUMED_FROM_TEXT });
  }

  // What the model itself couldn't write down, after what code couldn't match.
  for (const u of list(r.unhandled)) {
    if (!isObj(u) && typeof u !== 'string') continue;
    const quote = str(typeof u === 'string' ? u : u.text, 500);
    const reason = str(isObj(u) ? u.reason : '', 200) || "We couldn't use this yet.";
    if (quote) note(quote, reason);
  }

  return { setup, unsized, unsure, unhandled, assumptions, cycle: school && r.cycle === true };
}

/**
 * The same rule written twice (the model sometimes repeats one) is kept once:
 * the copy whose quote was found in the description, else the first. Run after
 * the quotes are checked. Changes setup.rules; returns the ids dropped.
 */
function dropRepeatedRules(setup) {
  const kept = new Map();
  const dropped = new Set();
  for (const rule of setup.rules) {
    const key = ruleKey(rule);
    const first = kept.get(key);
    if (!first) kept.set(key, rule);
    else if (!('quote' in first.source) && 'quote' in rule.source) {
      dropped.add(first.id);
      kept.set(key, rule);
    } else dropped.add(rule.id);
  }
  if (dropped.size) setup.rules = setup.rules.filter((r) => !dropped.has(r.id));
  return dropped;
}

module.exports = { toSetup, parseTime, dropRepeatedRules };
