// Setup documents for the timetable generator tests. Every name is made up:
// the K-8 school is the mockup's sample ("Crescent Valley School"), Maple
// Grove Academy matches the web's test fixture, and the league is the web's
// youth soccer example.

const at = (hour, minute = 0) => hour * 60 + minute;

// ── Crescent Valley School (the mockup's K-8 example) ──────────────────
// Monday to Thursday 8:30 to 3:00 with recess, lunch and Dhuhr; Friday ends
// at 12:05. 40-minute periods: 8 a day Monday to Thursday, 5 on Friday, 37 a
// week. Every class has exactly 37 lessons.

const k8Breaks = () => [
  { id: 'recess', label: 'Recess', startMin: at(9, 50), endMin: at(10, 5) },
  { id: 'lunch', label: 'Lunch', startMin: at(12, 5), endMin: at(12, 45) },
  { id: 'dhuhr', label: 'Dhuhr', startMin: at(12, 45), endMin: at(13) },
];

const K8_GROUPS = [
  { id: 'jk', name: 'JK' },
  { id: 'sk', name: 'SK' },
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ id: `g${n}`, name: `Grade ${n}` })),
];

const POOL = ['br-yusuf', 'sr-maryam'];

function k8Activities() {
  const out = [];
  for (const g of K8_GROUPS) {
    const homeroom = `${g.id}-teacher`;
    const lesson = (key, name, perWeek, extra = {}) =>
      out.push({ id: `${g.id}-${key}`, name, groupIds: [g.id], peopleIds: [homeroom], perWeek, ...extra });
    const early = g.id === 'jk' || g.id === 'sk';
    if (early) {
      lesson('play', 'Play-based', 29);
    } else {
      lesson('english', 'English', 8);
      lesson('math', 'Math', 8);
      lesson('science', 'Science', 5);
      lesson('social', 'Social Studies', 5);
    }
    lesson('quran', 'Quran', 4, { peopleIds: [...POOL] });
    lesson('islamic', 'Islamic Studies', 2, { peopleIds: [...POOL] });
    if (!early) lesson('french', 'French', 3, { peopleIds: ['ms-chen'] });
    if (g.id !== 'g7' && g.id !== 'g8') lesson('gym', 'Gym', 2, { peopleIds: ['mr-patel'], placeId: 'gym' });
  }
  out.push({ id: 'g7-g8-gym', name: 'Gym', groupIds: ['g7', 'g8'], peopleIds: ['mr-patel'], placeId: 'gym', perWeek: 2 });
  return out;
}

const MATH_IDS = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `g${n}-math`);
const QURAN_IDS = K8_GROUPS.map((g) => `${g.id}-quran`);

function k8Setup() {
  const longDay = (id, label, iso) => ({
    id,
    label,
    iso,
    ranges: [{ startMin: at(8, 30), endMin: at(15) }],
    breaks: k8Breaks(),
  });
  const people = [
    ...K8_GROUPS.map((g) => ({ id: `${g.id}-teacher`, name: `${g.name} teacher`, role: 'Homeroom' })),
    { id: 'br-yusuf', name: 'Br. Yusuf', role: 'Quran and Islamic Studies' },
    { id: 'sr-maryam', name: 'Sr. Maryam', role: 'Quran and Islamic Studies' },
    { id: 'ms-chen', name: 'Ms. Chen', role: 'French' },
    { id: 'mr-patel', name: 'Mr. Patel', role: 'Gym' },
  ];
  return {
    version: 1,
    template: 'school',
    defaultMinutes: 40,
    days: [
      longDay('mon', 'Monday', 1),
      longDay('tue', 'Tuesday', 2),
      longDay('wed', 'Wednesday', 3),
      longDay('thu', 'Thursday', 4),
      {
        id: 'fri',
        label: 'Friday',
        iso: 5,
        ranges: [{ startMin: at(8, 30), endMin: at(12, 5) }],
        breaks: [k8Breaks()[0]],
      },
    ],
    groups: K8_GROUPS.map((g) => ({ ...g })),
    people,
    places: [{ id: 'gym', name: 'Gym' }],
    activities: k8Activities(),
    rules: [
      {
        id: 'quran-morning',
        kind: 'window',
        strength: 'must',
        target: { activityIds: [...QURAN_IDS] },
        params: { mode: 'only', windows: [{ startMin: at(8, 30), endMin: at(12, 5) }] },
        source: { quote: 'Quran should be in the morning.' },
        text: 'Quran is before lunch, for every class',
      },
      {
        id: 'patel-wednesdays',
        kind: 'availability',
        strength: 'must',
        target: { peopleIds: ['mr-patel'] },
        params: { mode: 'never', windows: [{ dayId: 'wed', startMin: at(8, 30), endMin: at(15) }] },
        source: { quote: "Mr. Patel doesn't work Wednesdays." },
        text: "Mr. Patel doesn't teach on Wednesdays",
      },
      {
        id: 'math-after-lunch',
        kind: 'avoid_after',
        strength: 'prefer',
        target: { activityIds: [...MATH_IDS] },
        params: { breakId: 'lunch' },
        source: { quote: 'Try not to put Math right after lunch.' },
        text: "Math isn't right after lunch",
      },
      {
        id: 'three-in-a-row',
        kind: 'consecutive',
        strength: 'must',
        target: { peopleIds: people.map((p) => p.id) },
        params: { maxInRow: 3 },
        source: { quote: 'Nobody should have more than 3 periods in a row.' },
        text: 'No teacher teaches more than 3 periods in a row',
      },
    ],
  };
}

// ── Maple Grove Academy (same as the web's src/test/timetableFixtures.ts) ──
// Monday and Tuesday 8:30 to 3:00 with three breaks: 8 periods a day.

const mapleRanges = () => [{ startMin: 510, endMin: 900 }];
const mapleBreaks = () => [
  { id: 'recess', label: 'Recess', startMin: 590, endMin: 605 },
  { id: 'lunch', label: 'Lunch', startMin: 685, endMin: 725 },
  { id: 'pm-recess', label: 'Afternoon recess', startMin: 805, endMin: 820 },
];

const mapleSetup = () => ({
  version: 1,
  template: 'school',
  defaultMinutes: 40,
  days: [
    { id: 'mon', label: 'Monday', iso: 1, ranges: mapleRanges(), breaks: mapleBreaks() },
    { id: 'tue', label: 'Tuesday', iso: 2, ranges: mapleRanges(), breaks: mapleBreaks() },
  ],
  groups: [
    { id: 'g4', name: 'Grade 4' },
    { id: 'g5', name: 'Grade 5' },
  ],
  people: [
    { id: 't1', name: 'Test Teacher' },
    { id: 't2', name: 'Other Teacher' },
  ],
  places: [{ id: 'gym', name: 'Gym' }],
  activities: [
    { id: 'math', name: 'Math', groupIds: ['g4'], peopleIds: ['t1'], perWeek: 2 },
    { id: 'pe', name: 'PE', groupIds: ['g4', 'g5'], peopleIds: ['t2'], placeId: 'gym', perWeek: 1 },
  ],
  rules: [],
});

// ── Maple Grove with everything a planner has to keep ────────────────
// Every part of a setup the planner has to keep: a day with its own name and
// a closed day, breaks for some classes, a combined lesson, a split pair, a
// pool of teachers, a lesson for no one, people's own limits, and every kind
// of rule at both strengths with weights, words and each kind of source.
function everythingSetup() {
  const s = mapleSetup();
  s.days[0].label = 'Mon';
  s.days[1].breaks.push({ id: 'g4-quiet', label: 'Quiet time', startMin: 725, endMin: 740, groupIds: ['g4'] });
  s.days.push({ id: 'wed', label: 'Wednesday', iso: 3, ranges: [], breaks: [] });
  s.people = [
    { id: 't1', name: 'Test Teacher', role: 'Homeroom', maxPerDay: 6, maxPerWeek: 25, maxDaysPerWeek: 4 },
    { id: 't2', name: 'Other Teacher' },
    { id: 't3', name: 'Third Teacher', role: 'Music' },
  ];
  s.places.push({ id: 'lab', name: 'Lab' });
  s.activities = [
    { id: 'math', name: 'Math', groupIds: ['g4'], peopleIds: ['t1'], perWeek: 2, maxPerDay: 1 },
    { id: 'pe', name: 'PE', groupIds: ['g4', 'g5'], peopleIds: ['t2'], placeId: 'gym', perWeek: 1 },
    { id: 'band', name: 'Band', groupIds: ['g5'], peopleIds: ['t2'], perWeek: 2, minutes: 30, parallelGroup: 'Music' },
    { id: 'choir', name: 'Choir', groupIds: ['g5'], peopleIds: ['t3'], perWeek: 2, minutes: 30, parallelGroup: 'Music' },
    { id: 'science', name: 'Science', groupIds: ['g4'], peopleIds: ['t1', 't3'], placeId: 'lab', perWeek: 3, minutes: 45, maxPerDay: 2 },
    { id: 'art', name: 'Art', groupIds: ['g5'], peopleIds: [], perWeek: 1 },
  ];
  s.rules = [
    { id: 'r-window', kind: 'window', strength: 'must', target: { activityIds: ['math'] }, params: { mode: 'only', windows: [{ dayId: 'mon', startMin: 510, endMin: 700 }] }, source: { quote: 'Math is in the morning.', file: 'notes.pdf', page: 2 }, text: 'Math is in the morning' },
    { id: 'r-late', kind: 'window', strength: 'prefer', weight: 30, target: { groupIds: ['g5'] }, params: { mode: 'never', windows: [{ startMin: 840, endMin: 900 }] }, source: { quote: 'Grade 5 goes home early if we can.' } },
    { id: 'r-away', kind: 'availability', strength: 'must', target: { peopleIds: ['t2'] }, params: { mode: 'never', windows: [{ dayId: 'tue', startMin: 510, endMin: 600 }] }, source: { quote: 'Other Teacher is away Tuesday mornings.' } },
    { id: 'r-mondays', kind: 'availability', strength: 'prefer', target: { peopleIds: ['t3'] }, params: { mode: 'only', windows: [{ dayId: 'mon', startMin: 510, endMin: 900 }] }, source: { assumed: 'Part-time staff like Mondays.' } },
    { id: 'r-spread', kind: 'spread', strength: 'must', target: { activityIds: ['science'] }, params: { maxPerDay: 1, maxDaysWithRepeats: 0, notConsecutiveDays: true }, source: { quote: 'Science is spread out.' } },
    { id: 'r-row', kind: 'consecutive', strength: 'prefer', weight: 5, target: { peopleIds: ['t1'] }, params: { maxInRow: 2, breakMinutes: 15 }, source: { quote: 'Two in a row at most.' } },
    { id: 'r-g4-load', kind: 'load', strength: 'must', target: { groupIds: ['g4'] }, params: { maxPerDay: 7 }, source: { quote: 'Grade 4 has 7 a day at most.' } },
    { id: 'r-spares', kind: 'load', strength: 'must', target: { peopleIds: ['t2'] }, params: { maxSparesPerDay: 2, maxPerWeek: 20 }, source: { quote: 'Two spares a day at most.' } },
    { id: 'r-same', kind: 'same_time', strength: 'prefer', target: { activityIds: ['science'] }, params: {}, source: { quote: 'Science at the same time each day.' } },
    { id: 'r-order', kind: 'order', strength: 'must', target: { activityIds: ['science'] }, params: { beforeActivityIds: ['math'] }, source: { quote: 'Math before Science.' } },
    { id: 'r-lunch', kind: 'avoid_after', strength: 'prefer', target: { activityIds: ['math'] }, params: { breakId: 'lunch' }, source: { quote: 'Not Math right after lunch.' }, text: "Math isn't right after lunch" },
    { id: 'r-quiet', kind: 'avoid_after', strength: 'must', target: {}, params: { breakId: 'g4-quiet' }, source: { quote: 'Nothing right after quiet time.' } },
  ];
  return s;
}

// ── A youth soccer league (the web's league example) ──────────────────
// Six teams, every team plays every other team once, two fields, Saturday
// and Sunday 9:00 to 3:00 with 60-minute games.

const TEAMS = ['Lions', 'Tigers', 'Eagles', 'Sharks', 'Wolves', 'Bulls'];

const leagueSetup = () => ({
  version: 1,
  template: 'league',
  defaultMinutes: 60,
  days: [
    { id: 'saturday', label: 'Saturday', iso: 6, ranges: [{ startMin: at(9), endMin: at(15) }], breaks: [] },
    { id: 'sunday', label: 'Sunday', iso: 7, ranges: [{ startMin: at(9), endMin: at(15) }], breaks: [] },
  ],
  groups: TEAMS.map((name) => ({ id: name.toLowerCase(), name })),
  people: [
    { id: 'alex', name: 'Alex', maxPerDay: 4 },
    { id: 'jordan', name: 'Jordan', maxPerDay: 4 },
  ],
  places: [
    { id: 'north-field', name: 'North Field' },
    { id: 'south-field', name: 'South Field' },
  ],
  activities: [],
  rules: [],
  pairings: {
    mode: 'round_robin',
    groupIds: TEAMS.map((name) => name.toLowerCase()),
    perPair: 1,
    minutes: 60,
    placeIds: ['north-field', 'south-field'],
    name: 'Game',
    peopleIds: ['alex', 'jordan'],
  },
});

// ── Birch Lane School: one class, small enough to write a whole week by hand ──
// Monday to Wednesday 8:30 to 1:10 with lunch 11:10 to 11:50: 6 periods a
// day. Mr. Patel never teaches on Wednesdays (a Must); Math is better not
// right after lunch (a Prefer).

const birchDay = (id, label, iso) => ({
  id, label, iso,
  ranges: [{ startMin: at(8, 30), endMin: at(13, 10) }],
  breaks: [{ id: 'lunch', label: 'Lunch', startMin: at(11, 10), endMin: at(11, 50) }],
});

const birchSetup = () => ({
  version: 1,
  template: 'school',
  defaultMinutes: 40,
  days: [birchDay('mon', 'Monday', 1), birchDay('tue', 'Tuesday', 2), birchDay('wed', 'Wednesday', 3)],
  groups: [{ id: 'g4', name: 'Grade 4' }],
  people: [
    { id: 'mr-patel', name: 'Mr. Patel' },
    { id: 'test-teacher', name: 'Test Teacher' },
  ],
  places: [{ id: 'gym', name: 'Gym' }],
  activities: [
    { id: 'g4-gym', name: 'Gym', groupIds: ['g4'], peopleIds: ['mr-patel'], placeId: 'gym', perWeek: 2 },
    { id: 'g4-math', name: 'Math', groupIds: ['g4'], peopleIds: ['test-teacher'], perWeek: 3 },
    { id: 'g4-english', name: 'English', groupIds: ['g4'], peopleIds: ['test-teacher'], perWeek: 3 },
  ],
  rules: [
    {
      id: 'patel-wednesdays',
      kind: 'availability',
      strength: 'must',
      target: { peopleIds: ['mr-patel'] },
      params: { mode: 'never', windows: [{ dayId: 'wed', startMin: at(8, 30), endMin: at(13, 10) }] },
      source: { quote: "Mr. Patel doesn't work Wednesdays." },
      text: "Mr. Patel doesn't teach on Wednesdays",
    },
    {
      id: 'math-after-lunch',
      kind: 'avoid_after',
      strength: 'prefer',
      target: { activityIds: ['g4-math'] },
      params: { breakId: 'lunch' },
      source: { quote: 'Try not to put Math right after lunch.' },
      text: "Math isn't right after lunch",
    },
  ],
});

/** A week that keeps every rule: English last on Wednesday sits right after lunch. */
function birchWeek() {
  const s = (courseId, sessionIndex, day, h, m, teacherId, roomId = null) => ({
    courseId, sessionIndex, classGroupId: 'g4', courseName: { 'g4-gym': 'Gym', 'g4-math': 'Math', 'g4-english': 'English' }[courseId],
    day, startMin: at(h, m), endMin: at(h, m) + 40, teacherId, roomId,
  });
  return [
    s('g4-math', 0, 1, 8, 30, 'test-teacher'),
    s('g4-english', 0, 1, 9, 10, 'test-teacher'),
    s('g4-gym', 0, 1, 9, 50, 'mr-patel', 'gym'),
    s('g4-math', 1, 2, 8, 30, 'test-teacher'),
    s('g4-english', 1, 2, 9, 10, 'test-teacher'),
    s('g4-gym', 1, 2, 9, 50, 'mr-patel', 'gym'),
    s('g4-math', 2, 3, 8, 30, 'test-teacher'),
    s('g4-english', 2, 3, 11, 50, 'test-teacher'),
  ];
}

// ── Pine Hill School: one French teacher with too few mornings ────────────
// Monday to Friday 8:00 to 2:40, ten 40-minute periods a day. Ms. Chen teaches
// French to Grade 4 and Grade 5, 12 times a week each, but she is in only on
// Monday, Tuesday and Wednesday from 8:00 to 11:20: 15 periods for 24 French
// lessons, so 9 can't be placed. Math is once a day for each class.

const pineDay = (id, label, iso) => ({ id, label, iso, ranges: [{ startMin: at(8), endMin: at(14, 40) }], breaks: [] });
const CHEN_CORE = [
  { type: 'course_demand', courseId: 'g4-french' },
  { type: 'course_demand', courseId: 'g5-french' },
  { type: 'teacher_days', teacherId: 'ms-chen' },
  { type: 'teacher_windows', teacherId: 'ms-chen' },
];

const frenchSetup = () => ({
  version: 1,
  template: 'school',
  defaultMinutes: 40,
  days: [pineDay('mon', 'Monday', 1), pineDay('tue', 'Tuesday', 2), pineDay('wed', 'Wednesday', 3), pineDay('thu', 'Thursday', 4), pineDay('fri', 'Friday', 5)],
  groups: [{ id: 'g4', name: 'Grade 4' }, { id: 'g5', name: 'Grade 5' }],
  people: [
    { id: 'ms-chen', name: 'Ms. Chen' },
    { id: 'test-teacher', name: 'Test Teacher' },
    { id: 'other-teacher', name: 'Other Teacher' },
  ],
  places: [],
  activities: [
    { id: 'g4-french', name: 'French', groupIds: ['g4'], peopleIds: ['ms-chen'], perWeek: 12, maxPerDay: 5 },
    { id: 'g5-french', name: 'French', groupIds: ['g5'], peopleIds: ['ms-chen'], perWeek: 12, maxPerDay: 5 },
    { id: 'g4-math', name: 'Math', groupIds: ['g4'], peopleIds: ['test-teacher'], perWeek: 5, maxPerDay: 1 },
    { id: 'g5-math', name: 'Math', groupIds: ['g5'], peopleIds: ['other-teacher'], perWeek: 5, maxPerDay: 1 },
  ],
  rules: [
    {
      id: 'chen-mornings',
      kind: 'availability',
      strength: 'must',
      target: { peopleIds: ['ms-chen'] },
      params: { mode: 'only', windows: ['mon', 'tue', 'wed'].map((dayId) => ({ dayId, startMin: at(8), endMin: at(11, 20) })) },
      source: { quote: 'Ms. Chen only comes Monday, Tuesday and Wednesday mornings.' },
      text: 'Ms. Chen only comes Monday, Tuesday and Wednesday mornings',
    },
  ],
});

/**
 * The closest week for Pine Hill: Ms. Chen's 15 mornings full of French (8 for
 * Grade 4, 7 for Grade 5) and all 10 Math lessons, so 4 French lessons for
 * Grade 4 and 5 for Grade 5 are left out. Every Must holds.
 */
function frenchClosestWeek() {
  const lesson = (courseId, sessionIndex, classGroupId, courseName, day, startMin, teacherId) => ({
    courseId, sessionIndex, courseName, classGroupId, teacherId, roomId: null, day, startMin, endMin: startMin + 40, pinned: false,
  });
  const mornings = [at(8), at(8, 40), at(9, 20), at(10), at(10, 40)];
  const who = { 1: ['g4', 'g4', 'g4', 'g5', 'g5'], 2: ['g4', 'g4', 'g4', 'g5', 'g5'], 3: ['g4', 'g4', 'g5', 'g5', 'g5'] };
  const next = { g4: 0, g5: 0 };
  const out = [];
  for (const day of [1, 2, 3]) {
    who[day].forEach((g, k) => out.push(lesson(`${g}-french`, next[g]++, g, 'French', day, mornings[k], 'ms-chen')));
  }
  for (const day of [1, 2, 3, 4, 5]) {
    out.push(lesson('g4-math', day - 1, 'g4', 'Math', day, at(13, 20), 'test-teacher'));
    out.push(lesson('g5-math', day - 1, 'g5', 'Math', day, at(13, 20), 'other-teacher'));
  }
  return out;
}

/** The solver's closest answer for Pine Hill (schedule-solver generate._closest). */
const frenchClosestReply = ({ sessions = frenchClosestWeek(), optimal = true } = {}) => ({
  ok: true,
  mode: 'closest',
  partial: {
    placedSessions: sessions,
    unplaced: [
      { courseId: 'g4-french', classGroupId: 'g4', count: 4 },
      { courseId: 'g5-french', classGroupId: 'g5', count: 5 },
    ],
  },
  meta: { requested: 1, returned: 1, elapsedMs: 760, timedOut: !optimal, seed: 3, nodes: 1234, warnings: [], optimal, budgetMs: 8000 },
});

// ── Cedar Day Camp: day 3 was deleted ─────────────────────────────────
// Days keep the iso the web gave them, so Day 1, Day 2 and Day 4 are 1, 2
// and 4. Swimming is never on Day 4 before 10:00, and lunch is on Day 4 only.

const campSetup = () => ({
  version: 1,
  template: 'camp',
  defaultMinutes: 60,
  days: [
    { id: 'day-1', label: 'Day 1', iso: 1, ranges: [{ startMin: at(9), endMin: at(16) }], breaks: [] },
    { id: 'day-2', label: 'Day 2', iso: 2, ranges: [{ startMin: at(9), endMin: at(16) }], breaks: [] },
    { id: 'day-4', label: 'Day 4', iso: 4, ranges: [{ startMin: at(9), endMin: at(16) }], breaks: [{ id: 'lunch', label: 'Lunch', startMin: at(12), endMin: at(13) }] },
  ],
  groups: [{ id: 'otters', name: 'Otters' }],
  people: [{ id: 'sam', name: 'Sam' }],
  places: [{ id: 'pool', name: 'Pool' }],
  activities: [{ id: 'otters-swim', name: 'Swimming', groupIds: ['otters'], peopleIds: ['sam'], placeId: 'pool', perWeek: 3, maxPerDay: 1 }],
  rules: [
    {
      id: 'no-early-swim',
      kind: 'window',
      strength: 'must',
      target: { activityIds: ['otters-swim'] },
      params: { mode: 'never', windows: [{ dayId: 'day-4', startMin: at(9), endMin: at(10) }] },
      source: { quote: 'No swimming before 10 on the last day.' },
      text: 'No swimming before 10:00 on Day 4',
    },
  ],
});

module.exports = {
  at, k8Setup, mapleSetup, everythingSetup, leagueSetup, birchSetup, birchWeek, K8_GROUPS, MATH_IDS, QURAN_IDS, TEAMS,
  frenchSetup, frenchClosestWeek, frenchClosestReply, CHEN_CORE, campSetup,
};
