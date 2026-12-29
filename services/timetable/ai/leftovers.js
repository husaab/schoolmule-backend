// "Grade 4 has 26 periods left. How should they split?" When a class's
// lessons don't fill its week, the reader asks what the rest should be. The
// arithmetic is the quick check's own (quickCheck.classLoads), never the
// model's. Schools only: elsewhere free blocks are normal. Pure.
//
//   leftoverQuestions(setup, { unsized, taken, defaultRuleIds, skipGroupIds, max }) ->
//     { questions: [question], notAsked: [{ groupId, name, left }] }
//
// Most left over first, at most `max`. A class in `skipGroupIds` (one that
// may be the same as another, asked about first) is never asked about, nor
// one whose answer wouldn't fit under the cap on lessons a week together
// with every other answer offered (each answer adds at most the periods
// left). The
// answers, as patches that apply to `setup` and to it after other answers
// (rebasePatch): they change only this class's own lessons, and add to the
// assumed rules one element at a time, never replacing a whole list.
//   - "Spread them over the core subjects: English 13, Math 13": more of the
//     class's own subjects, in turn, until the week is full. Offered when the
//     class has 2 or more; first when they have no counts yet (`unsized`).
//     Subjects that now come at most once a day join the assumed "once a
//     day" rule; it's a preference, so the others are spread as evenly as
//     they can be.
//   - "Make them study periods": one Study subject with the rest, nobody
//     teaching it. Offered only while the activities cap has room for it.
//   - "Leave them free": nothing.

const LIMITS = require('../../../config/timetableLimits');
const { classLoads } = require('../quickCheck');
const { pairingGames } = require('../setupSchema');
const { slugId } = require('../names');
const { applyPatch } = require('../patch');
const { defaultRuleAdds } = require('./defaults');

const leftText = (name, left) => `${name} has ${left} ${left === 1 ? 'period' : 'periods'} left. How should they split?`;
const QUESTION_COPY = '{group} has {count} periods left. How should they split?';

// Periods one lesson uses: a double uses two.
const periodsOf = (setup, a) => Math.max(1, Math.ceil((a.minutes || setup.defaultMinutes) / setup.defaultMinutes));

/** Add lessons in turn, one each round, while they fit. -> Map(index -> lessons added) */
function roundRobin(setup, indexes, left) {
  const added = new Map(indexes.map((i) => [i, 0]));
  let room = left;
  let placed = true;
  while (room > 0 && placed) {
    placed = false;
    for (const i of indexes) {
      const need = periodsOf(setup, setup.activities[i]);
      if (need > room) continue;
      added.set(i, added.get(i) + 1);
      room -= need;
      placed = true;
      if (room === 0) break;
    }
  }
  return added;
}

function spreadOption(setup, groupId, left, unsized, defaultRuleIds) {
  const own = setup.activities
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => a.groupIds.length === 1 && a.groupIds[0] === groupId && !a.parallelGroup);
  const unsizedOwn = own.filter(({ a }) => unsized.has(a.id));
  const core = unsizedOwn.length >= 2 ? unsizedOwn : own;
  if (core.length < 2) return null;
  const added = roundRobin(setup, core.map(({ i }) => i), left);
  const changed = core.filter(({ i }) => added.get(i) > 0);
  if (!changed.length) return null;

  const patch = changed.map(({ a, i }) => ({
    op: 'replace',
    path: `/activities/${i}/perWeek`,
    value: a.perWeek + added.get(i),
  }));
  // The subjects counted now are no longer unknown, so the template's rules can cover them.
  const stillUnsized = new Set([...unsized].filter((id) => !core.some(({ a }) => a.id === id)));
  patch.push(...defaultRuleAdds(setup, applyPatch(setup, patch), stillUnsized, defaultRuleIds));
  const counts = core.map(({ a, i }) => `${a.name} ${a.perWeek + added.get(i)}`).join(', ');
  return {
    label: `Spread them over the core subjects: ${counts}`,
    patch,
    first: core === unsizedOwn,
  };
}

function leftoverQuestions(setup, { unsized = new Set(), taken = new Set(), defaultRuleIds = [], skipGroupIds = new Set(), max = 3 } = {}) {
  if (setup.template !== 'school') return { questions: [], notAsked: [] };
  const loads = classLoads(setup)
    .map((l, order) => ({ ...l, left: l.periods - l.used, order }))
    .filter((l) => l.left > 0)
    .sort((a, b) => b.left - a.left || a.order - b.order);

  const questions = [];
  const notAsked = [];
  // Room left under the caps, for every answer offered together: lessons a
  // week (an answer adds at most the periods left) and activities (Study adds one).
  let room = LIMITS.MAX_SESSIONS_PER_WEEK
    - setup.activities.reduce((n, a) => n + a.perWeek, 0)
    - pairingGames(setup.pairings);
  let activityRoom = LIMITS.MAX_ACTIVITIES - setup.activities.length;
  for (const load of loads) {
    const spread = questions.length < max && !skipGroupIds.has(load.groupId) && load.left <= room
      ? spreadOption(setup, load.groupId, load.left, unsized, defaultRuleIds)
      : null;
    const studyFits = activityRoom > 0;
    // Asked only when there is a real choice to make: Study or Spread, besides Free.
    if (questions.length >= max || skipGroupIds.has(load.groupId) || load.left > room || (!studyFits && !spread)) {
      notAsked.push({ groupId: load.groupId, name: load.name, left: load.left });
      continue;
    }
    room -= load.left;
    const free = { label: 'Leave them free', patch: [] };
    let study = null;
    if (studyFits) {
      activityRoom -= 1;
      const studyId = slugId(`${load.groupId}-study`, taken, 'study');
      taken.add(studyId);
      study = {
        label: 'Make them study periods',
        patch: [{
          op: 'add',
          path: '/activities/-',
          value: { id: studyId, name: 'Study', groupIds: [load.groupId], peopleIds: [], perWeek: load.left },
        }],
      };
    }
    const spreadAnswer = spread && { label: spread.label, patch: spread.patch };
    let options;
    if (!spread) options = [study, free];
    else if (spread.first) options = [spreadAnswer, study, free];
    else options = [study, free, spreadAnswer];
    options = options.filter(Boolean);
    questions.push({
      id: slugId(`leftover-${load.groupId}`, taken, 'leftover'),
      text: leftText(load.name, load.left),
      options,
      activityIds: setup.activities.filter((a) => a.groupIds.includes(load.groupId)).map((a) => a.id),
    });
  }
  return { questions, notAsked };
}

/** "Grade 2 has 22 periods left. We left them free for now." */
const notAskedText = (n) => `${n.name} has ${n.left} ${n.left === 1 ? 'period' : 'periods'} left. We left them free for now.`;

module.exports = { leftoverQuestions, notAskedText, QUESTION_COPY };
