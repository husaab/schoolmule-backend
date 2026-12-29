// The schedule export's shared parts: scheduleDoc (the pages, from sessions and
// names, no schedule id) and renderSchedulePdf, with Puppeteer mocked. Every
// page that prints a schedule runs with JavaScript off and only data: and
// about: requests let through, the in-app PDF and PNG paths too.

const steps = [];
const handlers = {};
const mockPage = {
  setJavaScriptEnabled: jest.fn(async (on) => { steps.push(`js:${on}`); }),
  setRequestInterception: jest.fn(async (on) => { steps.push(`intercept:${on}`); }),
  on: jest.fn((event, fn) => { handlers[event] = fn; steps.push(`on:${event}`); }),
  setContent: jest.fn(async () => { steps.push('setContent'); }),
  setViewport: jest.fn(async () => {}),
  evaluate: jest.fn(async () => {}),
  screenshot: jest.fn(async () => Buffer.from('png')),
  pdf: jest.fn(async () => Buffer.from('%PDF-1.4 fake')),
  close: jest.fn(async () => {}),
};
const mockBrowser = { newPage: jest.fn(async () => mockPage), close: jest.fn(async () => {}) };
jest.mock('puppeteer', () => ({ launch: jest.fn(async () => mockBrowser) }));

const {
  scheduleDoc, renderSchedulePdf, renderScheduleExport, ScheduleExportError,
} = require('../../../services/scheduleExport');

const { getSchedulePdf } = require('../../../controllers/schedulePlanner.controller');
const { publicPdf } = require('../../../services/timetable/pdfSlots');
const { mockQueryResponse } = require('../../helpers/mockDb');

const html = () => mockPage.setContent.mock.calls.at(-1)[0];
/** [{ title, body }] for each printed page. */
const printedPages = () => html().split('<div class="page">').slice(1).map((body) => ({
  title: /class="page-title">([^<]*)</.exec(body)[1],
  body,
}));

beforeEach(() => {
  steps.length = 0;
  for (const k of Object.keys(handlers)) delete handlers[k];
});

const lesson = (o) => ({ courseId: 'c-math', sessionIndex: 0, courseName: 'Math', classGroupId: 'g1', teacherId: 't1', roomId: null, day: 1, startMin: 510, endMin: 550, ...o });

const names = {
  groups: [{ id: 'g2', name: 'Grade 2' }, { id: 'g1', name: 'Grade 1' }],
  people: [{ id: 't2', name: 'Mr. Test' }, { id: 't1', name: 'Ms. Sample' }],
  places: [{ id: 'r1', name: 'Room 1' }],
};

const sessions = [
  lesson({}),
  lesson({ courseId: 'c-eng', courseName: 'English', classGroupId: 'g2', teacherId: 't2', roomId: 'r1', day: 2 }),
];

describe('scheduleDoc', () => {
  it('builds class pages from sessions and names, no schedule id', () => {
    const doc = scheduleDoc({ sessions, names, view: 'class', title: 'Option 1', schoolName: 'Maple Grove Academy' });
    expect(doc.scheduleName).toBe('Option 1');
    expect(doc.schoolName).toBe('Maple Grove Academy');
    // Sorted by title by default, as the in-app export always was.
    expect(doc.pages.map((p) => p.title)).toEqual(['Grade 1', 'Grade 2']);
    expect(doc.pages[0].columns.map((c) => c.label)).toEqual(['Monday', 'Tuesday']);
    expect(doc.pages[0].columns[0].sessions).toEqual([
      { startMin: 510, endMin: 550, primaryLabel: 'Math', secondaryLabel: 'Ms. Sample', roomName: null },
    ]);
    expect(doc.rangeStartMin).toBe(510);
    expect(doc.rangeEndMin).toBe(550);
  });

  it('keeps the order of the lists when asked', () => {
    const doc = scheduleDoc({ sessions, names, view: 'class', title: 'T', order: 'list' });
    expect(doc.pages.map((p) => p.title)).toEqual(['Grade 2', 'Grade 1']);
  });

  it('builds teacher pages with the class under each lesson', () => {
    const doc = scheduleDoc({ sessions, names, view: 'teacher', title: 'T', order: 'list' });
    expect(doc.pages.map((p) => p.title)).toEqual(['Mr. Test', 'Ms. Sample']);
    expect(doc.pages[0].columns.find((c) => c.label === 'Tuesday').sessions[0]).toMatchObject({
      primaryLabel: 'English', secondaryLabel: 'Grade 2', roomName: 'Room 1',
    });
  });

  it('builds room pages for the rooms in use', () => {
    const doc = scheduleDoc({ sessions, names, view: 'room', title: 'T' });
    expect(doc.pages.map((p) => p.title)).toEqual(['Room 1']);
    expect(doc.pages[0].columns.find((c) => c.label === 'Tuesday').sessions[0]).toMatchObject({
      primaryLabel: 'English', secondaryLabel: 'Grade 2 · Mr. Test', roomName: null,
    });
  });

  it('puts a combined lesson on each of its classes', () => {
    const together = [lesson({ classGroupIds: ['g1', 'g2'] })];
    const doc = scheduleDoc({ sessions: together, names, view: 'class', title: 'T', order: 'list' });
    expect(doc.pages.map((p) => p.title)).toEqual(['Grade 2', 'Grade 1']);
    expect(doc.pages[0].columns[0].sessions[0].secondaryLabel).toBe('Ms. Sample · with Grade 1');
    const byTeacher = scheduleDoc({ sessions: together, names, view: 'teacher', title: 'T' });
    expect(byTeacher.pages[0].columns[0].sessions[0].secondaryLabel).toBe('Grade 1 and Grade 2');
  });

  it('uses the lesson names and day labels it is given', () => {
    const doc = scheduleDoc({
      sessions: [lesson({ courseName: undefined })],
      names: {
        ...names,
        activities: [{ id: 'c-math', name: 'Numbers', groupIds: ['g1'] }],
        days: [{ iso: 1, label: 'Day 1' }, { iso: 2, label: 'Day 2' }],
      },
      view: 'class',
      title: 'T',
    });
    expect(doc.pages[0].columns.map((c) => c.label)).toEqual(['Day 1', 'Day 2']);
    expect(doc.pages[0].columns[0].sessions[0].primaryLabel).toBe('Numbers');
  });

  it('never names a stand-in teacher when there is no fallback name', () => {
    const doc = scheduleDoc({
      sessions: [lesson({ teacherId: 'nobody:c-math' })],
      names: { ...names, unknown: { person: null, group: null } },
      view: 'teacher',
      title: 'T',
    });
    expect(doc.pages).toEqual([]);
    const byClass = scheduleDoc({
      sessions: [lesson({ teacherId: 'nobody:c-math' })],
      names: { ...names, unknown: { person: null, group: null } },
      view: 'class',
      title: 'T',
    });
    expect(byClass.pages[0].columns[0].sessions[0].secondaryLabel).toBe('');
  });

  it('keeps the in-app fallbacks for names it does not know', () => {
    const doc = scheduleDoc({ sessions: [lesson({ teacherId: 'gone', classGroupId: 'gone' })], names, view: 'class', title: 'T' });
    expect(doc.pages[0].title).toBe('Unknown class');
    expect(doc.pages[0].columns[0].sessions[0].secondaryLabel).toBe('Unknown teacher');
  });

  it('says when the class or teacher asked for is not in the schedule', () => {
    expect(() => scheduleDoc({ sessions, names, view: 'teacher', filter: { teacherId: 'nope' }, title: 'T' }))
      .toThrow(new ScheduleExportError(404, 'Teacher not in this schedule'));
    expect(() => scheduleDoc({ sessions, names, view: 'class', filter: { classGroupId: 'nope' }, title: 'T' }))
      .toThrow(new ScheduleExportError(404, 'Class group not in this schedule'));
  });

  it('builds day pages with the classes as columns, in list order', () => {
    const doc = scheduleDoc({ sessions, names, view: 'day', title: 'T' });
    expect(doc.pages.map((p) => p.title)).toEqual(['Monday', 'Tuesday']);
    expect(doc.pages[0].columns.map((c) => c.label)).toEqual(['Grade 2', 'Grade 1']);
  });

  it('carries a footer only when one is given', () => {
    expect(scheduleDoc({ sessions, names, title: 'T' }).footer).toBeUndefined();
    expect(scheduleDoc({ sessions, names, title: 'T', footer: 'Made here' }).footer).toBe('Made here');
  });
});

describe('renderSchedulePdf', () => {
  it('prints a PDF from sessions alone, with JavaScript off and requests blocked before the content', async () => {
    const buffer = await renderSchedulePdf({ sessions, names, view: 'class', title: 'Option 1' });
    expect(Buffer.isBuffer(buffer) || buffer instanceof Uint8Array).toBe(true);
    expect(steps.slice(0, 4)).toEqual(['js:false', 'intercept:true', 'on:request', 'setContent']);
    expect(mockPage.pdf).toHaveBeenCalledWith(expect.objectContaining({ landscape: true, format: 'Letter' }));
  });

  it('lets through only data: and about: requests', async () => {
    await renderSchedulePdf({ sessions, names, title: 'T' });
    const request = (url) => ({ url: () => url, continue: jest.fn(async () => {}), abort: jest.fn(async () => {}) });
    const blocked = ['http://127.0.0.1:9/x.png', 'https://example.test/font.woff', 'file:///etc/passwd', 'ws://example.test', 'chrome://settings'];
    for (const url of blocked) {
      const r = request(url);
      handlers.request(r);
      expect(r.abort).toHaveBeenCalled();
      expect(r.continue).not.toHaveBeenCalled();
    }
    for (const url of ['data:image/png;base64,AAAA', 'about:blank']) {
      const r = request(url);
      handlers.request(r);
      expect(r.continue).toHaveBeenCalled();
      expect(r.abort).not.toHaveBeenCalled();
    }
  });

  it('escapes every name and title in the page', async () => {
    const evil = '<img src="http://127.0.0.1:9/x">';
    await renderSchedulePdf({
      sessions: [lesson({ courseName: `<script>alert(1)</script>`, roomId: 'r1' })],
      names: {
        groups: [{ id: 'g1', name: evil }],
        people: [{ id: 't1', name: `Ms. O'Sample & "Co" <b>` }],
        places: [{ id: 'r1', name: '</div><iframe src=x>' }],
        days: [{ iso: 1, label: '<u>Mon</u>' }],
      },
      title: '<h1>Title</h1>',
      schoolName: '<svg onload=alert(1)>',
      footer: '<a href="http://x">Made</a>',
    });
    const page = html();
    for (const raw of ['<script>', '<img', '<iframe', '<svg', '<u>', '<h1>', '<b>', '<a href']) expect(page).not.toContain(raw);
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page).toContain('Ms. O&#39;Sample &amp; &quot;Co&quot; &lt;b&gt;');
    expect(page).toContain('&lt;a href=&quot;http://x&quot;&gt;Made&lt;/a&gt;');
  });

  it('prints the footer on every page only when given one', async () => {
    await renderSchedulePdf({ sessions, names, title: 'T', footer: "Made with SchoolMule's free timetable generator" });
    const withFooter = html();
    expect(withFooter.match(/class="page-footer"/g)).toHaveLength(2);
    expect(withFooter).toContain('Made with SchoolMule&#39;s free timetable generator');
    await renderSchedulePdf({ sessions, names, title: 'T' });
    expect(html()).not.toContain('class="page-footer"');
  });
});

describe('the in-app export path', () => {
  const doc = () => scheduleDoc({ sessions, names, title: 'In-app', schoolName: 'Maple Grove Academy' });

  it('locks the page for a PDF and keeps its own footer (none)', async () => {
    const file = await renderScheduleExport(doc(), 'pdf', 'In-app');
    expect(file).toMatchObject({ contentType: 'application/pdf', filename: 'In-app.pdf', inline: true });
    expect(steps.slice(0, 4)).toEqual(['js:false', 'intercept:true', 'on:request', 'setContent']);
    expect(html()).not.toContain('page-footer"');
  });

  it('puts a combined lesson on each of its classes\' pages, pages sorted by name', async () => {
    // The planner's reads, in order: the schedule, then teachers, class
    // groups, rooms, day templates and the school's name.
    mockQueryResponse([{ schedule_id: 'sch-1', name: 'Fall timetable', sessions: [lesson({ classGroupIds: ['g1', 'g2'] })] }]);
    mockQueryResponse([{ planner_teacher_id: 't1', display_name: 'Ms. Sample' }]);
    mockQueryResponse([{ class_group_id: 'g2', name: 'Grade 2' }, { class_group_id: 'g1', name: 'Grade 1' }]);
    mockQueryResponse([]);
    mockQueryResponse([]);
    mockQueryResponse([{ name: 'Maple Grove Academy' }]);
    const res = { status: jest.fn(() => res), json: jest.fn(() => res), set: jest.fn(() => res), send: jest.fn(() => res) };
    await getSchedulePdf({ params: { scheduleId: 'sch-1' }, query: {}, user: { school: 'MGA' } }, res);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith(Buffer.from('%PDF-1.4 fake'));
    const pages = printedPages();
    expect(pages.map((p) => p.title)).toEqual(['Grade 1', 'Grade 2']);
    for (const page of pages) expect(page.body).toContain('Math');
    expect(pages[0].body).toContain('Ms. Sample · with Grade 2');
    expect(pages[1].body).toContain('Ms. Sample · with Grade 1');
    expect(html()).not.toContain('page-footer"');
  });

  it('never waits for the free tool\'s PDF slots', async () => {
    const finishers = [];
    const held = Array.from({ length: 6 }, () => publicPdf.run(() => new Promise((r) => finishers.push(r))));
    await new Promise((r) => setImmediate(r));
    expect(publicPdf.stats()).toEqual({ active: 2, waiting: 4 });
    await expect(renderScheduleExport(doc(), 'pdf', 'In-app')).resolves.toMatchObject({ contentType: 'application/pdf' });
    await expect(renderSchedulePdf({ sessions, names, title: 'In-app' })).resolves.toEqual(Buffer.from('%PDF-1.4 fake'));
    while (finishers.length) {
      finishers.shift()();
      await new Promise((r) => setImmediate(r));
    }
    await Promise.all(held);
  });

  it('locks every page of a PNG export too', async () => {
    await renderScheduleExport(doc(), 'png', 'In-app');
    expect(steps.filter((s) => s === 'setContent')).toHaveLength(2);
    expect(steps.filter((s) => s === 'js:false')).toHaveLength(2);
    expect(steps.filter((s) => s === 'intercept:true')).toHaveLength(2);
    expect(steps.indexOf('js:false')).toBeLessThan(steps.indexOf('setContent'));
  });
});
