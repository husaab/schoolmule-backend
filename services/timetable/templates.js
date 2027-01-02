// The four templates: the words each kind of schedule uses, its examples, its
// blank-form defaults, how its days are numbered, and the rules it assumes.
// The engine and the rule kinds are the same for all of them (design 6b).
// GET /api/timetable/templates serves these; JSON drops defaultRules.
//
// Labels (the card headings), examples and blank-form defaults match the
// web's TEMPLATE_COPY (schoolmule src/components/timetableGenerator/copy.ts)
// word for word, since these values override the web's once it fetches them.
// `description` is the design's longer wording (6b), for the template picker.

const { slugId, takenIds } = require('./names');

const TEMPLATE_ORDER = ['school', 'camp', 'event', 'league'];

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const weekdays = (from, to) => WEEKDAYS.slice(from - 1, to).map((label, i) => ({ label, iso: from + i }));

const list = (v) => (Array.isArray(v) ? v : []);

/** [] -> "", [a] -> "a", [a, b] -> "a and b", [a, b, c] -> "a, b and c". */
function listText(items) {
  if (items.length <= 1) return items[0] || '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function assumedRule(setup, base, rule) {
  return {
    id: slugId(base, takenIds(setup), 'rule'),
    strength: 'prefer',
    ...rule,
  };
}

const openDays = (setup) => list(setup.days).filter((d) => list(d.ranges).length > 0).length;

// School: a subject comes at most once a day, unless it has more lessons a
// week than there are days. A subject with its own maxPerDay is left alone.
function schoolDefaults(setup) {
  const days = openDays(setup);
  if (!days) return [];
  const free = list(setup.activities).filter((a) => a.maxPerDay == null);
  const once = free.filter((a) => a.perWeek <= days);
  if (!once.length) return [];
  const more = [...new Set(free.filter((a) => a.perWeek > days).map((a) => a.name))];
  const text = more.length
    ? `A subject comes at most once a day, except ${listText(more)}`
    : 'A subject comes at most once a day';
  return [
    assumedRule(setup, 'subject-once-a-day', {
      kind: 'spread',
      target: { activityIds: once.map((a) => a.id) },
      params: { maxPerDay: 1 },
      source: { assumed: 'Most schools spread a subject over the week.' },
      text,
    }),
  ];
}

// Camp: nothing back to back in the same place. "Each group does each
// activity once" is perWeek: 1 on the activity, not a rule.
function campDefaults(setup) {
  const placeIds = list(setup.places).map((p) => p.id);
  if (!placeIds.length) return [];
  return [
    assumedRule(setup, 'place-back-to-back', {
      kind: 'consecutive',
      target: { placeIds },
      params: { maxInRow: 1 },
      source: { assumed: 'Camps usually give a place a break between groups.' },
      text: 'Nothing back to back in the same place',
    }),
  ];
}

// League: a team plays at most once a day.
function leagueDefaults(setup) {
  const groupIds = list(setup.groups).map((g) => g.id);
  if (!groupIds.length) return [];
  return [
    assumedRule(setup, 'team-once-a-day', {
      kind: 'load',
      strength: 'must',
      target: { groupIds },
      params: { maxPerDay: 1 },
      source: { assumed: 'Most leagues give a team one game a day.' },
      text: 'A team plays at most once a day',
    }),
  ];
}

// Event: none. The solver never puts a speaker in two places, and a track's
// sessions never overlap, because a track is a group.
const eventDefaults = () => [];

const TEMPLATES = {
  school: {
    id: 'school',
    title: 'School timetable',
    labels: { groups: 'Classes', people: 'Teachers', activities: 'Subjects', places: 'Rooms', days: 'Days' },
    description: 'Classes, teachers, subjects',
    one: { groups: 'class', people: 'teacher', activities: 'subject', places: 'room', days: 'day' },
    many: { groups: 'classes', people: 'teachers', activities: 'subjects', places: 'rooms', days: 'days' },
    lesson: { one: 'lesson', many: 'lessons' },
    slot: { one: 'period', many: 'periods' },
    dayMode: 'weekday',
    examples: [
      {
        id: 'k8',
        label: 'Small K–8 school',
        text: "We're a small school, JK to Grade 8, one class per grade, about 140 students. School runs Monday to Thursday 8:30 to 3:00 with 40-minute periods. Recess is 9:50 to 10:05, lunch is 12:05 to 12:45, and we pray Dhuhr together right after lunch for 15 minutes. On Fridays we finish at 12:05 for Jummah.\n\nEach grade has a homeroom teacher who teaches English, Math, Science and Social Studies. Br. Yusuf and Sr. Maryam share Quran and Islamic Studies for every class: Quran 4 times a week, Islamic Studies twice. Quran should be in the morning. Ms. Chen teaches French to Grades 1 to 8, 3 times a week. Mr. Patel does gym twice a week for every class, and Grades 7 and 8 have gym together. Mr. Patel doesn't work Wednesdays.\n\nTry not to put Math right after lunch. Nobody should have more than 3 periods in a row.",
      },
      {
        id: 'montessori',
        label: 'Montessori, mixed ages',
        text: "Montessori school with three mixed-age rooms: Casa (ages 3 to 6), Lower Elementary (6 to 9) and Upper Elementary (9 to 12). The day is 8:45 to 3:15, and every morning has a 3-hour work cycle that nothing should interrupt. Lunch and outdoor time is 11:45 to 12:45.\n\nSpecialists come in the afternoons: Madame Roy teaches French to all three rooms 3 times a week, Mr. Okafor does music twice a week, and Ms. Lind does gym twice a week but only on Tuesdays and Thursdays. Casa doesn't do French on Fridays.",
      },
      {
        id: 'part-time',
        label: 'Part-time teachers, shared rooms',
        text: 'Grades 1 to 6, one class each, Monday to Friday 8:30 to 3:10. Six periods of 50 minutes, recess 10:10 to 10:25, lunch 12:05 to 12:50.\n\nMs. Ahmed teaches Arabic to every class 3 times a week, but she only works Monday to Thursday. Mr. Grant teaches Science to Grades 4 to 6 three times a week and needs the lab. Art and Music share one room. Grades 5 and 6 split into boys and girls for gym at the same time, with Mr. Ali and Ms. Sara.',
      },
    ],
    defaults: { minutes: 40, startMin: 510, endMin: 900, days: weekdays(1, 5) },
    defaultRules: schoolDefaults,
  },
  camp: {
    id: 'camp',
    title: 'Camp or program',
    labels: { groups: 'Groups', people: 'Leaders', activities: 'Activities', places: 'Places', days: 'Days' },
    description: 'Groups or cabins, leaders or counsellors, activities or stations',
    one: { groups: 'group', people: 'leader', activities: 'activity', places: 'place', days: 'day' },
    many: { groups: 'groups', people: 'leaders', activities: 'activities', places: 'places', days: 'days' },
    lesson: { one: 'activity', many: 'activities' },
    slot: { one: 'block', many: 'blocks' },
    dayMode: 'labelled',
    examples: [
      {
        id: 'day-camp',
        label: 'Summer day camp',
        text: 'Summer day camp, Monday to Friday 9:00 to 4:00, with hour-long blocks. Four groups: Otters, Foxes, Hawks and Bears, about 15 kids each. Lunch is 12:00 to 1:00 for everyone.\n\nActivities are swimming, archery, arts and crafts, canoeing and a nature walk. Each group does swimming every day and each other activity twice a week. Swimming is at the pool, archery at the range and canoeing at the dock, and only one group fits in each place at a time. Sam runs archery, Priya runs arts and crafts, Leo and Ava take swimming, and Noor leads the nature walk.\n\nNo group should swim right after lunch. Try to keep canoeing in the morning.',
      },
    ],
    defaults: { minutes: 60, startMin: 540, endMin: 960, days: weekdays(1, 5) },
    defaultRules: campDefaults,
  },
  event: {
    id: 'event',
    title: 'Event or conference',
    labels: { groups: 'Tracks', people: 'Speakers', activities: 'Sessions', places: 'Rooms', days: 'Days' },
    description: 'Tracks or audiences, speakers or hosts, sessions or talks',
    one: { groups: 'track', people: 'speaker', activities: 'session', places: 'room', days: 'day' },
    many: { groups: 'tracks', people: 'speakers', activities: 'sessions', places: 'rooms', days: 'days' },
    lesson: { one: 'session', many: 'sessions' },
    slot: { one: 'slot', many: 'slots' },
    dayMode: 'labelled',
    examples: [
      {
        id: 'conference',
        label: 'Two-day conference',
        text: "Two-day teachers' conference, Friday and Saturday, 9:00 to 5:00, with 45-minute sessions and lunch from 12:00 to 1:00. Three rooms: the Main Hall, Room A and Room B. Two tracks: Teaching and Leadership.\n\nA keynote opens each day at 9:00 in the Main Hall, for both tracks. Each track has 6 sessions a day after that. Dr. Lee gives two talks and is only there on Friday. Ms. Diaz and Mr. Novak each give three. No speaker should have two talks in a row, and the Leadership track should stay in Room B if possible.",
      },
    ],
    defaults: { minutes: 45, startMin: 540, endMin: 1020, days: [{ label: 'Day 1', iso: 1 }, { label: 'Day 2', iso: 2 }] },
    defaultRules: eventDefaults,
  },
  league: {
    id: 'league',
    title: 'League or tournament',
    labels: { groups: 'Teams', people: 'Officials', activities: 'Games', places: 'Fields', days: 'Dates' },
    description: 'Teams, referees or officials, games (two teams each)',
    one: { groups: 'team', people: 'official', activities: 'game', places: 'field', days: 'date' },
    many: { groups: 'teams', people: 'officials', activities: 'games', places: 'fields', days: 'dates' },
    lesson: { one: 'game', many: 'games' },
    slot: { one: 'slot', many: 'slots' },
    dayMode: 'labelled',
    examples: [
      {
        id: 'youth-soccer',
        label: 'Youth soccer league',
        text: 'Youth soccer league with 6 teams: Lions, Tigers, Eagles, Sharks, Wolves and Bulls. Every team plays every other team once. Games are 60 minutes on two fields, North Field and South Field, on Saturday and Sunday from 9:00 to 3:00.\n\nA team plays at most once a day. Alex and Jordan referee, and each can do up to 4 games a day. The Lions can only play on Saturday.',
      },
    ],
    defaults: { minutes: 60, startMin: 540, endMin: 900, days: [{ label: 'Saturday', iso: 1 }, { label: 'Sunday', iso: 2 }] },
    defaultRules: leagueDefaults,
  },
};

// Shared by every request, so nothing may change them.
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}
deepFreeze(TEMPLATES);

/** The words for messages: one and many of each list, lessons and slots. Unknown templates read as a school. */
function wordsFor(template) {
  const t = TEMPLATES[template] || TEMPLATES.school;
  return { one: t.one, many: t.many, lesson: t.lesson, slot: t.slot };
}

/**
 * The number a setup's day goes by everywhere: the solver input, its rules'
 * windows, a timetable's lessons and a shared page. A school's day is its
 * weekday. Any other template's day keeps the `iso` the web gave it, which
 * stays put when another day is deleted; only an older day with no whole
 * number there goes by its place in the list (1, 2, 3...).
 */
function dayNumber(template, day, index) {
  if ((TEMPLATES[template] || TEMPLATES.school).dayMode === 'weekday') return day.iso;
  return Number.isInteger(day && day.iso) ? day.iso : index + 1;
}

module.exports = { TEMPLATES, TEMPLATE_ORDER, wordsFor, listText, dayNumber };
