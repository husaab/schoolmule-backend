// services/assistant/tools/staff/guide.js
//
// find_feature: where something lives in SchoolMule and how to get there
// (services/assistant/guide). The answer is the steps to follow by hand, a
// link to the page, and whether Muley can do it for the person.
//
// ask_user_to_choose: put a short question to the person with a few options
// to tap, instead of guessing between two students called Yusuf. Only real
// candidates: options a tool returned (each with its ref), never one made up
// to fill the list, and never "which child" to a parent who has one.

const { defineTool } = require('../registry');
const { ToolError } = require('../../errors');
const guide = require('../../guide/find');
const db = require('../../../../config/database');
const { visibleToFamilies } = require('../../../staffDirectory');
const { isSetupOpen } = require('../../../schoolSetup/setup');
const { listImportOn } = require('../../../listImport/rules');
const { standingOf } = require('../../../schools/standing');
const { sessionView: highSchoolView } = require('../../../secondary/creditAuthority');

const STAFF = ['ADMIN', 'TEACHER'];
const EVERYONE = ['ADMIN', 'TEACHER', 'PARENT'];

defineTool({
  name: 'find_feature',
  doing: 'Checking where that is',
  description:
    'Find where something is in SchoolMule and how to do it: a page ("report templates", "school stamp") or a task ("leave a student out of the class average", "publish grades", "change my password"). Returns the steps to follow, whether this person can open it, and shows them a button that opens the page. Use it only when the person asks where something is in the app or how to do something in it. Never use it to answer a question about the school\'s own data (how many students, who is in a class, marks, averages, attendance, absences): read that with the other tools instead. Keep "my" in the query when they say it ("my signature", "my pay"). Pass the class ref when the question is about one class.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What they are looking for, in a few words.' },
      class: { type: ['string', 'null'], description: 'The class ref the question is about, or null.' },
    },
    required: ['query', 'class'],
    additionalProperties: false,
  },
  views: EVERYONE,
  handler: async (args, ctx) => {
    const cls = args.class ? ctx.refs.resolve(args.class, 'class') : null;
    // A page this person can open ranks ahead of one they can't that fits as well.
    const parent = Boolean(ctx.access && ctx.access.view === 'PARENT');
    // A school that keeps its staff directory for staff: never point a parent at it.
    const hideDirectory = parent && ctx.user && !(await visibleToFamilies(db, ctx.user.school).catch(() => true));
    // Get started is a page only a new school's full admins have, until they hide it.
    const hasSetup = Boolean(ctx.access && ctx.access.isFullAdmin && ctx.user) && (await isSetupOpen(ctx.user.school).catch(() => false));
    // Nor does a school billing never touches, or any school while BILLING is off, have a plan.
    // Nobody is told about it in the app: the stores allow no word there of paying elsewhere.
    const { billing } = ctx.user && !ctx.fromApp ? await standingOf(ctx.user.school) : { billing: null };
    const hasPlan = billing !== null && billing !== 'exempt';
    const hasHighSchool = Boolean(ctx.user && (await highSchoolView(ctx.user.school)));
    const hits = guide
      .find(String(args.query).slice(0, 200), {
        parent,
        without: [...(hasSetup ? [] : ['get-started']), ...(listImportOn() ? [] : ['list-import']), ...(hasPlan ? [] : ['plan-and-billing']), ...(hasHighSchool ? [] : guide.HIGH_SCHOOL_PAGES)],
        canOpen: (entry) => guide.canOpen(entry, ctx.access),
      })
      .filter(({ entry }) => !(hideDirectory && entry.id === 'parent-staff'));
    if (hits.length === 0) {
      return { summary: 'Nothing in the guide matched', forModel: { results: [], note: 'Nothing in the site guide matched. Say so plainly; do not guess where it is.' } };
    }
    const results = hits.map(({ entry }) => {
      const allowed = guide.canOpen(entry, ctx.access);
      return {
        title: entry.title,
        steps: entry.steps,
        canOpen: allowed,
        whoCan: allowed ? null : guide.whoCan(entry),
        muleyCanHelpWith: [].concat(entry.muley || []).find((tool) => ctx.offers && ctx.offers(tool)) || null,
        path: allowed ? guide.pathFor(entry, cls ? cls.id : null) : null,
        // A task's entry names the page its button opens ("Open the gradebook", not "Open Create an assessment").
        button: (cls && entry.classButton) || entry.button || `Open ${entry.title}`,
      };
    });
    const best = results[0];
    return {
      summary: `Found "${best.title}"`,
      // The path is for the button, not for the model to read out: it can hold an id.
      forModel: { results: results.map(({ path, button, ...rest }) => rest), note: 'A button that opens the first result is already shown when the person can open it. Give the steps in your reply.' },
      // A button only for a clear match: when two pages fit as well, the reply names both instead.
      card: best.canOpen && guide.isClear(hits) ? { type: 'link', label: best.button, href: best.path } : null,
    };
  },
});

defineTool({
  name: 'ask_user_to_choose',
  doing: 'Asking you to choose',
  description:
    'Ask the person to pick between two to six options they can tap. Use it when what they said matches more than one student, class or assessment a tool returned: give each of those as an option with its ref. For a plain fact you need (which day, which term), every option has ref null. Never mix the two, never add an "another one" or "something else" option (the person can always type), and never ask when only one thing matches. After calling it, stop: their choice arrives as their next message.',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question, short.' },
      options: {
        type: 'array',
        minItems: 2,
        maxItems: 6,
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', description: 'What the option says.' },
            ref: { type: ['string', 'null'], description: 'The ref a tool gave for this option, or null when every option is a plain answer rather than a student, class or assessment.' },
          },
          required: ['label', 'ref'],
          additionalProperties: false,
        },
      },
    },
    required: ['question', 'options'],
    additionalProperties: false,
  },
  views: EVERYONE,
  terminal: true,
  handler: async (args, ctx) => {
    const withRef = args.options.filter((option) => option.ref);
    // "Grade 5 Math / Another class": an option with nothing behind it beside real ones is filler.
    if (withRef.length > 0 && withRef.length < args.options.length) {
      throw new ToolError('INVALID_OPTIONS', 'Every option must be something a tool returned, with its ref. Leave out options like "another one" or "something else": the person can always type.');
    }
    const seen = new Set();
    const options = args.options.map((option, index) => {
      const label = String(option.label).trim().slice(0, 80);
      const same = option.ref || label.toLowerCase();
      if (seen.has(same)) throw new ToolError('INVALID_OPTIONS', 'Two options are the same. Offer each one once.');
      seen.add(same);
      // An option may only stand for something this conversation has read.
      if (option.ref) ctx.refs.resolve(option.ref);
      return { id: `o${index + 1}`, label, ref: option.ref || null };
    });
    // A parent's students are their own children: with one, there is nothing to ask.
    if (ctx.access && ctx.access.view === 'PARENT' && withRef.length > 0) {
      const children = Object.values(ctx.refs.byRef).filter((entry) => entry.kind === 'student');
      if (children.length < 2) {
        throw new ToolError('ONE_CHILD', `This family has one child${children[0] && children[0].label ? `, ${children[0].label}` : ''}: that is the one they mean. Answer without asking.`);
      }
    }
    return {
      summary: null,
      forModel: { presented: true, note: 'The options are shown. Wait for the person to choose.' },
      choices: { question: String(args.question).slice(0, 200), options },
    };
  },
});
