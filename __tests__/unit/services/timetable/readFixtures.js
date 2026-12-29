// Canned model replies for the timetable reader's tests, and the helpers that
// stub global.fetch with them. No test calls OpenAI. Every name is made up:
// the K-8 school is the mockup's sample.

const { TEMPLATES } = require('../../../../services/timetable/templates');

const K8_TEXT = TEMPLATES.school.examples[0].text;

const K8_CLASSES = ['JK', 'SK', ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `Grade ${n}`)];
const GRADES_1_TO_8 = K8_CLASSES.slice(2);
const HOMEROOM = ['English', 'Math', 'Science', 'Social Studies'];

// What the model is expected to send back for the K-8 paragraph: names and
// wording only. The homeroom subjects have no count, because the text gives none.
function k8Reply() {
  return {
    lessonMinutes: 40,
    days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    dayRanges: [
      { days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday'], start: '08:30', end: '15:00' },
      { days: ['Friday'], start: '08:30', end: '12:05' },
    ],
    breaks: [
      { name: 'Recess', start: '09:50', end: '10:05' },
      { name: 'Lunch', start: '12:05', end: '12:45' },
      { name: 'Dhuhr', start: '12:45', end: '13:00' },
    ],
    groups: K8_CLASSES.map((name) => ({ name })),
    people: [
      ...K8_CLASSES.map((name) => ({ name: `${name} teacher`, role: 'Homeroom', teaches: HOMEROOM })),
      { name: 'Br. Yusuf', role: 'Quran and Islamic Studies' },
      { name: 'Sr. Maryam', role: 'Quran and Islamic Studies' },
      { name: 'Ms. Chen', role: 'French' },
      { name: 'Mr. Patel', role: 'Gym' },
    ],
    places: [{ name: 'Gym', kind: 'gym' }],
    activities: [
      ...K8_CLASSES.flatMap((g) => HOMEROOM.map((name) => ({ name, groups: [g], people: [`${g} teacher`], perWeek: null }))),
      { name: 'Quran', groups: K8_CLASSES, people: ['Br. Yusuf', 'Sr. Maryam'], perWeek: 4 },
      { name: 'Islamic Studies', groups: K8_CLASSES, people: ['Br. Yusuf', 'Sr. Maryam'], perWeek: 2 },
      { name: 'French', groups: GRADES_1_TO_8, people: ['Ms. Chen'], perWeek: 3 },
      { name: 'Gym', groups: K8_CLASSES.slice(0, 8), people: ['Mr. Patel'], place: 'Gym', perWeek: 2 },
      { name: 'Gym', groups: ['Grade 7', 'Grade 8'], together: true, people: ['Mr. Patel'], place: 'Gym', perWeek: 2 },
    ],
    rules: [
      {
        kind: 'window',
        strength: 'must',
        text: 'Quran is before lunch, for every class',
        quote: 'Quran should be in the morning.',
        targets: { activities: ['Quran'] },
        params: { mode: 'only', windows: [{ beforeBreak: 'Lunch' }] },
      },
      {
        kind: 'availability',
        strength: 'must',
        text: "Mr. Patel doesn't teach on Wednesdays",
        quote: "Mr. Patel doesn't work Wednesdays.",
        targets: { people: ['Mr. Patel'] },
        params: { mode: 'never', windows: [{ day: 'Wednesday' }] },
      },
      {
        kind: 'avoid_after',
        strength: 'prefer',
        text: "Math isn't right after lunch",
        quote: 'Try not to put Math right after lunch.',
        targets: { activities: ['Math'] },
        params: { break: 'Lunch' },
      },
      {
        kind: 'consecutive',
        strength: 'must',
        text: 'Nobody has more than 3 periods in a row',
        quote: 'Nobody should have more than 3 periods in a row.',
        targets: {},
        params: { maxInRow: 3 },
      },
    ],
    cycle: false,
    unhandled: [],
    summary: 'A K-8 school with 10 classes.',
  };
}

// One class, Monday to Thursday 8:30 to 3:00 and Friday to 12:05 (37 periods),
// with 11 lessons named: 26 periods are left over.
function grade4Reply() {
  return {
    lessonMinutes: 40,
    days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    dayRanges: [
      { days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday'], start: '08:30', end: '15:00' },
      { days: ['Friday'], start: '08:30', end: '12:05' },
    ],
    breaks: [
      { name: 'Recess', start: '09:50', end: '10:05' },
      { name: 'Lunch', start: '12:05', end: '12:45' },
      { name: 'Dhuhr', start: '12:45', end: '13:00' },
    ],
    groups: [{ name: 'Grade 4' }],
    people: [{ name: 'Ms. Lee' }, { name: 'Mr. Park' }],
    places: [],
    activities: [
      { name: 'Quran', groups: ['Grade 4'], people: ['Ms. Lee'], perWeek: 4 },
      { name: 'Islamic Studies', groups: ['Grade 4'], people: ['Ms. Lee'], perWeek: 2 },
      { name: 'French', groups: ['Grade 4'], people: ['Mr. Park'], perWeek: 3 },
      { name: 'Gym', groups: ['Grade 4'], people: ['Mr. Park'], perWeek: 2 },
    ],
    rules: [],
    cycle: false,
    unhandled: [],
    summary: '',
  };
}

const GRADE4_TEXT =
  'Grade 4 runs Monday to Thursday 8:30 to 3:00 and Fridays to 12:05, with 40-minute periods. ' +
  'Recess 9:50 to 10:05, lunch 12:05 to 12:45 and Dhuhr until 1:00. Ms. Lee teaches Quran 4 times a week ' +
  'and Islamic Studies twice. Mr. Park teaches French 3 times and Gym twice.';

/** An empty reply: the model found nothing. */
const emptyReply = () => ({
  lessonMinutes: null, days: [], dayRanges: [], breaks: [], groups: [], people: [], places: [], activities: [],
  rules: [], cycle: false, unhandled: [], summary: '',
});

// ── global.fetch stubs ─────────────────────────────────────────────────

const USAGE = { prompt_tokens: 1200, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 100 } };

/** An OpenAI chat completion whose answer is `content` (an object is sent as JSON). */
function chatResponse(content, usage = USAGE) {
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }], usage }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

const failure = (status = 500) =>
  new Response(JSON.stringify({ error: { message: 'Server error' } }), { status, headers: { 'Content-Type': 'application/json' } });

/** Stub fetch with these answers in order (each an object/string reply, or a Response). */
function stubModel(...answers) {
  const queue = answers.map((a) => (a instanceof Response ? a : chatResponse(a)));
  global.fetch = jest.fn(async () => {
    if (!queue.length) throw new Error('No more canned model answers');
    return queue.shift();
  });
  return global.fetch;
}

/** The JSON bodies sent to OpenAI so far. */
const sentBodies = () => global.fetch.mock.calls.map(([, init]) => JSON.parse(init.body));

module.exports = {
  K8_TEXT,
  K8_CLASSES,
  HOMEROOM,
  GRADE4_TEXT,
  k8Reply,
  grade4Reply,
  emptyReply,
  chatResponse,
  failure,
  stubModel,
  sentBodies,
  USAGE,
};
