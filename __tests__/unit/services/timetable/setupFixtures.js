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

module.exports = { at, k8Setup, mapleSetup, leagueSetup, K8_GROUPS, MATH_IDS, QURAN_IDS, TEAMS };
