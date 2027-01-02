// Muley's building blocks, each on its own: refs, the scrubber, argument
// checks, the site guide, the registry's rules and the OpenAI adapter's
// translation. None of them touches a database or a network.

const { Refs } = require('../../../services/assistant/refs');
const { ToolError } = require('../../../services/assistant/errors');
const { scrubText, scrubResult, isSensitiveKey } = require('../../../services/assistant/tools/shape/scrub');
const { problems } = require('../../../services/assistant/tools/validate');
const guide = require('../../../services/assistant/guide/find');
const { ENTRIES } = require('../../../services/assistant/guide/catalog');
const { KEYS } = require('../../../config/permissions');
const registry = require('../../../services/assistant/tools');
const { toInput, toTools, sseEvents, requestBody } = require('../../../services/assistant/provider/openaiAdapter');
const { createDispatcher } = require('../../../services/assistant/tools/dispatcher');
const { ROUTES } = require('../../../services/assistant/tools/routes');
const { recent } = require('../../../services/assistant/agentLoop');
const { STATIC_PREFIX } = require('../../../services/assistant/prompt/static');
const { assemble } = require('../../../services/assistant/prompt/assemble');

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('refs', () => {
  it('gives the same thing the same ref, and each kind its own letter', () => {
    const refs = new Refs();
    expect(refs.mint('class', ID(1), 'Math · Grade 6')).toBe('c1');
    expect(refs.mint('student', ID(2), 'Sara')).toBe('s1');
    expect(refs.mint('student', ID(3), 'Omar')).toBe('s2');
    expect(refs.mint('student', ID(2), 'Sara')).toBe('s1');
    expect(refs.resolve('s2', 'student')).toEqual({ kind: 'student', id: ID(3), label: 'Omar' });
  });

  it('carries on from a conversation\'s saved refs', () => {
    const first = new Refs();
    first.mint('student', ID(2), 'Sara');
    const later = new Refs(JSON.parse(JSON.stringify(first)));
    expect(later.resolve('s1').id).toBe(ID(2));
    expect(later.mint('student', ID(9), 'Hana')).toBe('s2');
  });

  it('refuses a ref that was never given, a real id, and a ref of the wrong kind', () => {
    const refs = new Refs();
    refs.mint('class', ID(1), 'Math');
    expect(() => refs.resolve('s7')).toThrow(ToolError);
    expect(() => refs.resolve(ID(1))).toThrow(ToolError);
    expect(() => refs.resolve('c1', 'student')).toThrow(/no student/);
    expect(() => refs.resolve(undefined)).toThrow(ToolError);
  });
});

describe('the scrubber', () => {
  it('takes anything shaped like an education number out of text', () => {
    expect(scrubText('OEN 123456789 for Sam')).toBe('OEN [removed] for Sam');
    expect(scrubText('123 456 789 and 123-456-789')).toBe('[removed] and [removed]');
  });

  it('leaves marks, dates, long ids and ordinary numbers alone', () => {
    const kept = 'scored 18 of 20 on 2026-11-26, id 550e8400-e29b-41d4-a716-446655440000, 12345678 and 1234567890';
    expect(scrubText(kept)).toBe(kept);
  });

  it('knows which keys must never reach the model', () => {
    for (const key of ['oen', 'mother_email', 'fatherNumber', 'phone', 'homeAddress', 'emergency_contact', 'medicalNotes', 'guardians', 'password']) {
      expect(isSensitiveKey(key)).toBe(true);
    }
    for (const key of ['name', 'ref', 'status', 'grade', 'marks', 'outOf', 'students', 'summary']) {
      expect(isSensitiveKey(key)).toBe(false);
    }
  });

  it('fails loudly in tests when a tool result carries one, and cleans nested text', () => {
    expect(() => scrubResult({ students: [{ name: 'Sam', oen: '123456789' }] })).toThrow(/sensitive key "oen"/);
    expect(scrubResult({ students: [{ name: 'Sam', note: 'call 123456789' }] })).toEqual({ students: [{ name: 'Sam', note: 'call [removed]' }] });
  });
});

describe('argument checks', () => {
  const schema = {
    type: 'object',
    properties: {
      class: { type: 'string' },
      date: { type: 'string', enum: ['today', 'tomorrow'] },
      assessment: { type: ['string', 'null'] },
      options: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false } },
    },
    required: ['class', 'assessment'],
    additionalProperties: false,
  };

  it('passes arguments that fit', () => {
    expect(problems(schema, { class: 'c1', assessment: null, options: [{ label: 'A' }] })).toEqual([]);
  });

  it('names what is wrong', () => {
    expect(problems(schema, 'c1')).toEqual(['arguments must be object']);
    expect(problems(schema, { assessment: null })).toContain('arguments.class is required');
    expect(problems(schema, { class: 3, assessment: null })).toContain('arguments.class must be string');
    expect(problems(schema, { class: 'c1', assessment: null, school: 'X' })).toContain('arguments.school is not a known field');
    expect(problems(schema, { class: 'c1', assessment: null, date: 'never' })[0]).toMatch(/must be one of/);
    expect(problems(schema, { class: 'c1', assessment: null, options: [] })).toContain('arguments.options needs at least 1');
    expect(problems(schema, { class: 'c1', assessment: null, options: [{ label: 'A', id: 1 }] })).toContain('arguments.options[0].id is not a known field');
  });
});

describe('the site guide', () => {
  const teacher = { isStaffView: true, isFullAdmin: false, permissions: new Set(['analytics', 'report_cards', 'students', 'attendance.daily', 'media']) };
  const admin = { isStaffView: true, isFullAdmin: true, permissions: new Set(KEYS) };
  const top = (query) => guide.find(query)[0]?.entry.id;

  it('finds a page by its name and by the words people use', () => {
    expect(top('where is the report templates')).toBe('report-templates');
    expect(top('change our school stamp')).toBe('school-assets');
    // A word one page uses counts for more than words many pages use: the stamp is on School Assets.
    const stamp = guide.find('how do i change the stamp of my school that appears in bottom of progress report cards');
    expect(stamp[0].entry.id).toBe('school-assets');
    expect(guide.isClear(stamp)).toBe(true);
    expect(top('how do I omit a student from class average')).toBe('class-average-exclusion');
    expect(top('daily attendance')).toBe('general-attendance');
    expect(top('invite a teacher')).toBe('users');
    // The parent portal's staff list is edited in Admin Panel → Staff Directory, not on Users or Students.
    expect(top('how do i add to staff directory for al haadi academy')).toBe('staff-directory');
    expect(top('edit the staff directory parents see')).toBe('staff-directory');
    expect(guide.find('staff directory', { parent: true })[0].entry.id).toBe('parent-staff');
    // The parent portal's Shop (and My orders), for a parent only.
    expect(guide.find('where are my orders', { parent: true })[0].entry.id).toBe('parent-shop');
    expect(guide.find('school shop', { parent: true })[0].entry.id).toBe('parent-shop');
    expect(guide.find('school shop').map((h) => h.entry.id)).not.toContain('parent-shop');
  });

  it('keeps "contact SchoolMule" apart from contacting the school, a teacher or a parent', () => {
    expect(top('how do i contact schoolmule')).toBe('support');
    expect(top('contact support')).toBe('support');
    expect(top('contact a parent')).toBe('messages');
    expect(top('how do i text a parent')).toBe('messages');
    expect(top('can i whatsapp the parents')).toBe('messages');
    expect(top('text schoolmule')).toBe('support');
    const parentTop = (query) => guide.find(query, { parent: true })[0].entry.id;
    expect(parentTop('contact schoolmule')).toBe('parent-support');
    expect(parentTop('contact support')).toBe('parent-support');
    expect(parentTop('contact the school')).toBe('parent-messages');
    expect(parentTop('contact the teacher')).toBe('parent-messages');
    expect(parentTop('report an absence')).toBe('parent-attendance');
  });

  it('gives a button only for a clear match, and never matches on filler words', () => {
    // "all" sent "mark everyone present in all my classes" to All Messages.
    const hits = guide.find('mark everyone present in all my classes');
    expect(hits.map((h) => h.entry.id)).not.toContain('all-messages');
    expect(guide.find('all').length).toBe(0);
    // Two kinds of attendance fit "take attendance" as well as each other: no button, both named.
    const both = guide.find('take attendance');
    expect(both.map((h) => h.entry.id)).toEqual(expect.arrayContaining(['class-attendance', 'general-attendance']));
    expect(guide.isClear(both)).toBe(false);
    expect(guide.isClear(guide.find('where are the report templates'))).toBe(true);
    // One common word in a page's name is not an answer: "grades" isn't "Publish grades to parents".
    expect(guide.isClear(guide.find('compare math grades across all classes'))).toBe(false);
    expect(guide.isClear(guide.find('top student grade'))).toBe(false);
    expect(guide.isClear(guide.find('publish grades'))).toBe(true);
    // "fees" is not "feedback".
    expect(guide.find('pay fees', { parent: true }).map((h) => h.entry.id)).not.toContain('parent-feedback');
    expect(['classes', 'grades', 'batches', 'address'].map(guide.stem)).toEqual(['class', 'grade', 'batch', 'address']);
  });

  it('sends what QA asked to the right page, with a button', () => {
    const cases = {
      // "my" was a stop word and School Assets listed "signature on report cards": the principal's, admin only.
      'upload my signature for report cards': 'my-signature',
      // What's New listed "changes".
      'change my password': 'settings',
      'send an announcement': 'announcements',
      'export grades': 'export-gradebook',
      'create an assessment': 'create-assessment',
      'my pay': 'my-attendance',
      // "roll" went to the attendance pages' "roll call".
      'roll over to next year': 'new-school-year',
      'connect stripe': 'payments',
    };
    for (const [query, id] of Object.entries(cases)) {
      const hits = guide.find(query);
      expect({ query, top: hits[0]?.entry.id, clear: guide.isClear(hits) }).toEqual({ query, top: id, clear: true });
    }
    // A parent's own Settings is the one page of theirs outside /parent/.
    const parent = guide.find('change my password', { parent: true });
    expect(parent[0].entry).toMatchObject({ id: 'parent-settings', path: '/settings' });
    expect(guide.isClear(parent)).toBe(true);
    expect(guide.canOpen(parent[0].entry, { view: 'PARENT' })).toBe(true);
    expect(guide.canOpen(parent[0].entry, teacher)).toBe(false);
  });

  it('gives no button for a question about the school\'s data, or for half of what was asked', () => {
    // "How many students are in Grade 5?" showed "Open Leave a student out of the class average".
    for (const query of ['how many students are in grade 5', 'count students in grade 5', 'student count', 'number of students in grade 5']) {
      expect({ query, clear: guide.isClear(guide.find(query)) }).toEqual({ query, clear: false });
    }
    expect(guide.isClear([{ score: 4, matched: 1, of: 2 }])).toBe(false);
    expect(guide.isClear([{ score: 4, matched: 2, of: 3 }])).toBe(true);
  });

  it('counts verbs only between pages that both fit the rest', () => {
    // "add" and "create" name no page, but tell Students from Student Views and the Form Builder from its submissions.
    expect(top('add a student')).toBe('students');
    expect(top('create a form')).toBe('forms');
    expect(guide.isClear(guide.find('add a holiday'))).toBe(true);
    expect(guide.find('add')).toEqual([]);
  });

  it('puts the person\'s own page first when they say "my", but only by a little', () => {
    const scoreOf = (hits, id) => hits.find((h) => h.entry.id === id)?.score;
    const plain = guide.find('pay');
    expect(scoreOf(plain, 'my-attendance')).toBe(scoreOf(plain, 'staff-attendance'));
    expect(guide.isClear(plain)).toBe(false);
    const mine = guide.find('my pay');
    expect(scoreOf(mine, 'my-attendance')).toBeGreaterThan(scoreOf(mine, 'staff-attendance'));
    expect(top('my signature')).toBe('my-signature');
    expect(top('my timetable')).toBe('my-schedule');
    // My signature prints on report cards, but "my report cards" are still Report Cards.
    expect(top('my report cards')).toBe('report-cards');
  });

  it('ranks a page the person can open ahead of one they can\'t that fits as well', () => {
    const asTeacher = { canOpen: (entry) => guide.canOpen(entry, teacher) };
    const scoreOf = (hits, id) => hits.find((h) => h.entry.id === id)?.score;
    // A teacher asking about a signature gets their own; the principal's (School Assets) falls behind.
    const signature = guide.find('upload signature for report cards', asTeacher);
    expect(signature[0].entry.id).toBe('my-signature');
    expect(guide.isClear(signature)).toBe(true);
    expect(scoreOf(signature, 'school-assets') || 0).toBeLessThan(scoreOf(guide.find('upload signature for report cards'), 'school-assets'));
    // Two pages fit "pay periods" as well: an admin is shown both, a teacher the one they can open.
    expect(guide.isClear(guide.find('pay periods'))).toBe(false);
    const teacherPay = guide.find('pay periods', asTeacher);
    expect(teacherPay[0].entry.id).toBe('my-attendance');
    expect(guide.isClear(teacherPay)).toBe(true);
    // Only behind a page that answers as much: "the principal signature" is still School Assets, for anyone.
    expect(guide.find('principal signature', asTeacher)[0].entry.id).toBe('school-assets');
    // Without canOpen, nothing changes; with everything open, nothing does either.
    expect(guide.find('pay periods', { canOpen: () => true })).toEqual(guide.find('pay periods'));
  });

  it("points at a new school's checklist and at the school's sign-up page, and only them", () => {
    for (const query of ['where is get started', 'setup checklist', 'hide the setup checklist']) {
      const hits = guide.find(query);
      expect({ query, top: hits[0]?.entry.path, clear: guide.isClear(hits) }).toEqual({ query, top: '/get-started', clear: true });
    }
    for (const query of ['sign-up page', 'our sign-up link', 'signup link', 'print the sign-up poster', 'qr code for the sign-up page']) {
      const hits = guide.find(query);
      expect({ query, top: hits[0]?.entry.path, clear: guide.isClear(hits) }).toEqual({ query, top: '/admin-panel/sign-up-page', clear: true });
    }
    // Pages these words already led to.
    expect(top('sign-up form')).toBe('forms');
    for (const query of ['pending sign-ups', 'pending signups', 'approve signups']) expect({ query, top: top(query) }).toEqual({ query, top: 'approvals' });
    for (const query of ['qr cards', 'print qr cards', 'student qr codes']) expect({ query, top: top(query) }).toEqual({ query, top: 'student-accounts' });
    expect(top('start the new year')).toBe('new-school-year');
    // As the pages themselves: Get started is a full admin's, the sign-up page anyone's who manages users.
    const [checklist, signup] = ['get-started', 'sign-up-page'].map((id) => ENTRIES.find((e) => e.id === id));
    const office = { isStaffView: true, isFullAdmin: false, permissions: new Set(['users']) };
    expect([admin, office, teacher].map((who) => guide.canOpen(checklist, who))).toEqual([true, false, false]);
    expect([admin, office, teacher].map((who) => guide.canOpen(signup, who))).toEqual([true, true, false]);
  });

  it('points at Bring in your lists, for a full admin, and at the older imports for what they do', () => {
    for (const query of ['bring in our lists', 'import students from a spreadsheet', 'upload a student list', 'import staff', 'import parents', 'import classes from excel', 'csv file', 'undo an import']) {
      const hits = guide.find(query);
      expect({ query, top: hits[0]?.entry.path, clear: guide.isClear(hits) }).toEqual({ query, top: '/admin-panel/import', clear: true });
    }
    expect(top('import students from a form')).toBe('form-submissions');
    expect(top('invite every parent')).toBe('users');
    expect(guide.find('add a teacher').map((h) => h.entry.id)).toContain('users');
    expect(top('invite all students')).toBe('student-accounts');
    for (const query of ['add a parent', 'add a parent to a student']) expect({ query, top: top(query) }).toEqual({ query, top: 'relations' });
    const entry = ENTRIES.find((e) => e.id === 'list-import');
    const office = { isStaffView: true, isFullAdmin: false, permissions: new Set(['users', 'school_setup']) };
    expect([admin, office, teacher].map((who) => guide.canOpen(entry, who))).toEqual([true, false, false]);
  });

  // Every title and every word anybody listed: what a school is told must not
  // depend on a page it doesn't have being in the catalogue.
  it('a page a school is not offered changes nothing it finds', () => {
    const OPTIONAL = ['plan-and-billing', 'list-import', 'get-started', ...guide.HIGH_SCHOOL_PAGES];
    const queries = [...new Set(ENTRIES.filter((e) => !OPTIONAL.includes(e.id)).flatMap((e) => [e.title, ...e.words]))];
    const answers = (options) => queries.map((query) => {
      const hits = guide.find(query, options);
      return [query, hits.map((h) => [h.entry.id, h.score]), guide.isClear(hits)];
    });
    const missing = (ids) => {
      const kept = ENTRIES.filter((e) => ids.includes(e.id));
      const places = kept.map((e) => ENTRIES.indexOf(e));
      kept.forEach((e) => ENTRIES.splice(ENTRIES.indexOf(e), 1));
      try {
        let fresh;
        jest.isolateModules(() => {
          jest.doMock('../../../services/assistant/guide/catalog', () => ({ ...jest.requireActual('../../../services/assistant/guide/catalog'), ENTRIES: [...ENTRIES] }));
          fresh = require('../../../services/assistant/guide/find');
        });
        return queries.map((query) => { const hits = fresh.find(query); return [query, hits.map((h) => [h.entry.id, h.score]), fresh.isClear(hits)]; });
      } finally {
        jest.dontMock('../../../services/assistant/guide/catalog');
        kept.forEach((e, i) => ENTRIES.splice(places[i], 0, e));
      }
    };
    expect(queries.length).toBeGreaterThan(400);
    expect(answers({ without: ['plan-and-billing'] })).toEqual(missing(['plan-and-billing']));
    expect(answers({ without: OPTIONAL })).toEqual(missing(OPTIONAL));
  });

  it('points at Plan and billing for what SchoolMule costs, for a full admin, and at Finance for what families pay', () => {
    for (const query of ['plan and billing', 'choose a plan', 'upgrade our plan', 'our free trial', 'cancel our subscription', 'what does schoolmule cost', 'pricing', 'why is schoolmule read-only']) {
      const hits = guide.find(query);
      expect({ query, top: hits[0]?.entry.path, clear: guide.isClear(hits) }).toEqual({ query, top: '/admin-panel/billing', clear: true });
    }
    for (const query of ['when does our free trial end', 'update our credit card']) expect({ query, top: top(query) }).toEqual({ query, top: 'plan-and-billing' });
    // Pages these words already led to.
    for (const query of ['invoices', 'tuition fees', 'quickbooks', 'family invoices']) expect({ query, top: top(query) }).toEqual({ query, top: 'tuition' });
    for (const query of ['connect stripe', 'card payments', 'take payments online', 'payouts']) expect({ query, top: top(query) }).toEqual({ query, top: 'payments' });
    const entry = ENTRIES.find((e) => e.id === 'plan-and-billing');
    const office = { isStaffView: true, isFullAdmin: false, permissions: new Set(['users', 'school_setup', 'finance']) };
    expect([admin, office, teacher].map((who) => guide.canOpen(entry, who))).toEqual([true, false, false]);
  });

  it('points a school with Grades 9 to 12 at its courses, marks and credits, and no other school', () => {
    const asked = {
      courses: 'add a course', 'course-marks': 'lock the final marks', 'report-card-marks': 'submit midterm marks',
      'student-credits': 'issue a transcript', 'high-school-terms': 'semester dates for high school',
    };
    for (const [id, query] of Object.entries(asked)) {
      expect({ query, top: top(query) }).toEqual({ query, top: id });
      expect(guide.find(query, { without: guide.HIGH_SCHOOL_PAGES }).map((h) => h.entry.id)).not.toContain(id);
    }
    expect(guide.find('community hours', { parent: true })[0].entry.id).toBe('parent-credits');
    expect(guide.find('turn on high school', { without: guide.HIGH_SCHOOL_PAGES })[0].entry.id).toBe('high-school');
  });

  it('finds nothing for something that is not in the app', () => {
    expect(guide.find('xyzzy plugh')).toEqual([]);
    expect(guide.find('')).toEqual([]);
  });

  it('knows who can open a page', () => {
    const templates = ENTRIES.find((e) => e.id === 'report-templates');
    const roles = ENTRIES.find((e) => e.id === 'roles');
    expect(guide.canOpen(templates, teacher)).toBe(false);
    expect(guide.canOpen(templates, admin)).toBe(true);
    expect(guide.canOpen(roles, { ...admin, isFullAdmin: false })).toBe(false);
    expect(guide.canOpen(ENTRIES.find((e) => e.id === 'gradebook'), teacher)).toBe(true);
    expect(guide.canOpen(templates, { isStaffView: false, permissions: new Set() })).toBe(false);
  });

  it('opens the class\'s own page when a class is known', () => {
    const gradebook = ENTRIES.find((e) => e.id === 'gradebook');
    expect(guide.pathFor(gradebook, null)).toBe('/gradebook');
    expect(guide.pathFor(gradebook, ID(1))).toBe(`/gradebook/${ID(1)}`);
  });

  it('keeps every entry well formed: real permission keys, real tools, a path and steps', () => {
    const ids = new Set();
    for (const entry of ENTRIES) {
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
      expect(entry.path).toMatch(/^\/[a-z-/]+$/);
      expect(entry.steps.length).toBeGreaterThan(0);
      if (Array.isArray(entry.needs)) for (const key of entry.needs) expect(KEYS).toContain(key);
      else expect(['staff', 'fullAdmin', 'parent']).toContain(entry.needs);
      for (const tool of [].concat(entry.muley || [])) {
        expect(registry._tools.has(tool)).toBe(true);
        // A parent page names a tool a parent has, a staff page one staff have.
        expect(registry._tools.get(tool).views).toContain(entry.needs === 'parent' ? 'PARENT' : 'TEACHER');
      }
      // A parent page is in the parent portal, or is a page parents share with staff (Settings, Help and contact).
      if (entry.needs === 'parent') expect(entry.path).toMatch(/^(?:\/parent\/.+|\/settings|\/support)$/);
      if (entry.classPath) expect(entry.classPath).toContain(':classId');
      // A button names the page it opens.
      for (const label of [entry.button, entry.classButton].filter(Boolean)) expect(label).toMatch(/^Open [A-Za-z]/);
      if ('own' in entry) expect(entry.own).toBe(true);
      expect(`${entry.title} ${entry.steps.join(' ')}`).not.toMatch(/School Mule/);
    }
  });
});

describe('the tool registry', () => {
  it('gives staff views the tools, in name order, and other views none', () => {
    const names = registry.definitionsFor('TEACHER').map((t) => t.name);
    expect(names).toEqual([...names].sort());
    expect(names).toEqual(expect.arrayContaining(['list_classes', 'get_class_roster', 'get_gradebook', 'get_class_attendance', 'find_feature', 'ask_user_to_choose']));
    expect(registry.definitionsFor('ADMIN').map((t) => t.name)).toEqual(names);
    // A parent gets the family tools, the guide and asking to choose: nothing that reads a staff route.
    expect(registry.definitionsFor('PARENT').map((t) => t.name)).toEqual([
      'ask_user_to_choose', 'find_feature', 'get_child_attendance', 'get_child_grades', 'get_meetings', 'get_school_calendar', 'get_whats_due', 'list_my_children',
    ]);
    expect(registry.definitionsFor('STUDENT')).toEqual([]);
  });

  it('has no tool that takes a school, a user, a role or an id', () => {
    const walk = (schema, path) => {
      for (const [key, inner] of Object.entries(schema.properties || {})) {
        expect(`${path}.${key}`).not.toMatch(/\.(school|schoolId|schoolCode|user|userId|role|view|token|classId|studentId|assessmentId)$/i);
        if (inner.properties) walk(inner, `${path}.${key}`);
        if (inner.items && inner.items.properties) walk(inner.items, `${path}.${key}[]`);
      }
    };
    for (const tool of registry._tools.values()) {
      expect(tool.parameters.additionalProperties).toBe(false);
      // Strict function calling: every property is required (an optional one is nullable).
      expect([...tool.parameters.required].sort()).toEqual(Object.keys(tool.parameters.properties).sort());
      walk(tool.parameters, tool.name);
    }
  });

  it('refuses to define a tool that asks for the school or the user', () => {
    const closed = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
    expect(() => registry.defineTool({ name: 'bad_tool_one', description: 'x', parameters: closed({ school: { type: 'string' } }), views: ['ADMIN'], handler: async () => ({ forModel: {} }) })).toThrow(/comes from the session/);
    expect(() => registry.defineTool({ name: 'bad_tool_two', description: 'x', parameters: { type: 'object', properties: {} }, views: ['ADMIN'], handler: async () => ({ forModel: {} }) })).toThrow(/closed object/);
  });

  it('answers the model instead of throwing: unknown tool, bad JSON, bad arguments, a made-up ref', async () => {
    const ctx = { refs: new Refs(), read: async () => { throw new Error('should not be reached'); }, access: {}, user: {}, today: '2026-11-26' };
    const run = (name, argsJson, view = 'TEACHER') => registry.run({ name, argsJson, view, ctx });

    expect((await run('drop_tables', '{}')).forModel.error.code).toBe('UNKNOWN_TOOL');
    expect((await run('list_classes', '{}', 'PARENT')).forModel.error.code).toBe('UNKNOWN_TOOL');
    expect((await run('get_class_roster', '{not json')).forModel.error.code).toBe('INVALID_ARGUMENTS');
    expect((await run('get_class_roster', '{}')).forModel.error.message).toMatch(/class is required/);
    expect((await run('get_class_roster', JSON.stringify({ class: 'c9' }))).forModel.error.code).toBe('UNKNOWN_REF');
    expect((await run('get_class_roster', JSON.stringify({ class: ID(1) }))).forModel.error.code).toBe('UNKNOWN_REF');
  });
});

describe('the loopback reader', () => {
  const dispatcher = (transport) => createDispatcher({ token: 'tok', schoolYearId: ID(7), requestId: 'turn-1', transport });

  it('reads only GET routes, writes only the save routes, and builds the path itself', async () => {
    const writes = Object.fromEntries(Object.entries(ROUTES).filter(([, route]) => route.method !== 'GET').map(([id, route]) => [id, route.method]));
    expect(writes).toEqual({
      saveClassAttendance: 'POST', saveScores: 'POST', saveStatsExclusion: 'PUT', removeStatsExclusion: 'DELETE',
      replaceSchoolAsset: 'POST', restoreSchoolAssetVersion: 'POST', deleteSchoolAsset: 'DELETE',
      saveReportCardFeedback: 'POST', saveGeneralAttendance: 'POST',
    });
    const { read: readOnly } = dispatcher(async () => ({ status: 200, body: {} }));
    await expect(readOnly('saveScores', { params: { classId: ID(1) } })).rejects.toThrow(/not a route a tool can read/);
    const seen = [];
    const { read } = dispatcher(async (request) => { seen.push(request); return { status: 200, body: { data: [] } }; });

    await read('classAttendance', { params: { classId: ID(1) }, query: { date: '2026-11-26' } });

    expect(seen[0].method).toBe('GET');
    expect(seen[0].path).toBe(`/api/attendance/class/${ID(1)}?date=2026-11-26`);
    expect(seen[0].headers).toMatchObject({ Authorization: 'Bearer tok', 'X-School-Year': ID(7), 'X-Request-Id': 'turn-1:1' });

    await read('schoolAssetVersions', { params: { schoolId: ID(2), assetType: 'school_stamp' } });
    expect(seen[1].path).toBe(`/api/school-assets/${ID(2)}/school_stamp/versions`);
    await expect(read('schoolAssetVersions', { params: { schoolId: ID(2), assetType: '../users' } })).rejects.toThrow(/needs a valid assetType/);
    await expect(read('schoolAssets', { params: { schoolCode: 'al haadi' } })).rejects.toThrow(/needs a valid schoolCode/);
  });

  it('refuses a route it does not know and a parameter that is not an id', async () => {
    const { read } = dispatcher(async () => ({ status: 200, body: {} }));
    await expect(read('deleteEverything')).rejects.toThrow(/not a route/);
    await expect(read('classStudents', { params: { classId: '../../users' } })).rejects.toThrow(/valid classId/);
  });

  it('turns a refusal into something the model can read, without detail', async () => {
    const answer = (status) => dispatcher(async () => ({ status, body: { message: 'secret detail' } })).read('classes');
    await expect(answer(403)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(answer(404)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(answer(500)).rejects.toMatchObject({ code: 'READ_FAILED' });
    await expect(answer(403)).rejects.not.toThrow(/secret/);
  });
});

describe('the OpenAI adapter', () => {
  it('translates the neutral conversation, static instructions first', () => {
    const input = toInput(['STATIC', 'about this person'], [
      { role: 'user', content: 'Who is in Math?' },
      { role: 'assistant', content: null, toolCalls: [{ id: 'call_1', name: 'get_class_roster', args: '{"class":"c1"}' }] },
      { role: 'tool', toolCallId: 'call_1', content: '{"ok":true}' },
      { role: 'event', content: 'The person chose "Sara" (ref s1).' },
      { role: 'assistant', content: 'Two students.' },
    ]);
    expect(input).toEqual([
      { role: 'developer', content: 'STATIC' },
      { role: 'developer', content: 'about this person' },
      { role: 'user', content: 'Who is in Math?' },
      { type: 'function_call', call_id: 'call_1', name: 'get_class_roster', arguments: '{"class":"c1"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
      { role: 'developer', content: 'The person chose "Sara" (ref s1).' },
      { role: 'assistant', content: 'Two students.' },
    ]);
  });

  it('asks for strict function calling', () => {
    expect(toTools([{ name: 'a', description: 'd', parameters: { type: 'object' } }])).toEqual([{ type: 'function', name: 'a', description: 'd', parameters: { type: 'object' }, strict: true }]);
  });

  it('can hold the model to words only, with the tools still described', () => {
    const tools = [{ name: 'a', description: 'd', parameters: { type: 'object' } }];
    const base = { model: 'm', system: ['S'], messages: [], tools, maxOutputTokens: 10 };
    expect(requestBody(base)).not.toHaveProperty('tool_choice');
    expect(requestBody(base).parallel_tool_calls).toBe(true);
    expect(requestBody({ ...base, toolChoice: 'none' })).toMatchObject({ tool_choice: 'none', tools: [expect.objectContaining({ name: 'a' })] });
  });

  it('reads server-sent events across chunk boundaries', async () => {
    const encoder = new TextEncoder();
    async function* chunks() {
      yield encoder.encode('event: response.output_text.delta\ndata: {"delta":"Hel');
      yield encoder.encode('lo"}\n\nevent: response.completed\ndata: {"response":{"usage":{"input_tokens":5}}}\n\n');
    }
    const events = [];
    for await (const event of sseEvents(chunks())) events.push(event);
    expect(events).toEqual([
      { event: 'response.output_text.delta', data: { delta: 'Hello' } },
      { event: 'response.completed', data: { response: { usage: { input_tokens: 5 } } } },
    ]);
  });
});

describe('the prompt and the transcript window', () => {
  it('keeps the static instructions free of anything about one person or one day', () => {
    expect(STATIC_PREFIX).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    const access = { isFullAdmin: false, permissions: new Set(['analytics']) };
    const today = { date: '2026-11-26', weekday: 'Thursday' };
    const sara = assemble({ firstName: 'Sara', view: 'TEACHER', access, schoolYearLabel: '2026-2027', today, page: null });
    const omar = assemble({ firstName: 'Omar', view: 'ADMIN', access: { isFullAdmin: true, permissions: new Set() }, schoolYearLabel: null, today, page: { label: 'Math · Grade 6', classRef: 'c1' } });
    expect(sara[0]).toBe(omar[0]);
    expect(sara[1]).toContain('Sara, a teacher');
    expect(sara[1]).toContain('Analytics');
    expect(omar[1]).toContain('full administrator');
    expect(omar[1]).toContain('Its ref is c1');
  });

  it('names the school\'s own subjects for this person only, so everyday words can be matched to them', () => {
    const access = { isFullAdmin: true, permissions: new Set() };
    const today = { date: '2026-12-06', weekday: 'Sunday' };
    const [fixed, mine] = assemble({ firstName: 'Sara', view: 'TEACHER', access, schoolYearLabel: null, today, page: null, subjects: ['Art', 'Math', 'Physical Education'] });
    expect(mine).toContain('This school\'s subjects are: Art, Math, Physical Education.');
    expect(fixed).not.toContain('Physical Education.');
    expect(fixed).toMatch(/gym/i);
    expect(assemble({ firstName: 'Sara', view: 'TEACHER', access, schoolYearLabel: null, today, page: null, subjects: [] })[1]).not.toContain('subjects are');
  });

  it('replays a recent window that starts on a person\'s message, never mid tool call', () => {
    const transcript = [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: null, toolCalls: [{ id: 'a', name: 't', args: '{}' }] },
      { role: 'tool', toolCallId: 'a', content: '{}' },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'two' },
      { role: 'assistant', content: 'ok' },
    ];
    expect(recent(transcript, 3).map((m) => m.content)).toEqual(['two', 'ok']);
    expect(recent(transcript, 5).map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(recent(transcript, 60)).toHaveLength(6);
  });
});
