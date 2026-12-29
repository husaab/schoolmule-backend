// A share link's download when every PDF slot is taken: a plain 503 that says
// to try again, with Retry-After. The renderer is mocked; names are made up.

jest.mock('../../../services/scheduleExport', () => {
  const actual = jest.requireActual('../../../services/scheduleExport');
  return { ...actual, renderSchedulePdf: jest.fn() };
});

const { renderSchedulePdf } = require('../../../services/scheduleExport');
const { publicPdf } = require('../../../services/timetable/pdfSlots');
const { exportShared } = require('../../../controllers/timetableExport.controller');
const { birchSetup, birchWeek } = require('../services/timetable/setupFixtures');

const settle = () => new Promise((r) => setImmediate(r));

function makeRes() {
  const res = { statusCode: 200, headers: {}, body: undefined };
  res.status = jest.fn((code) => { res.statusCode = code; return res; });
  res.set = jest.fn((k, v) => { res.headers[k] = v; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  return res;
}

const req = () => ({
  query: { format: 'pdf', view: 'class' },
  shared: { title: 'Option 1', schoolName: 'Birch Lane School', setup: birchSetup(), sessions: birchWeek() },
});

it('answers 503 with Retry-After once two PDFs are rendering and four are waiting', async () => {
  const finishers = [];
  renderSchedulePdf.mockImplementation(() => new Promise((resolve) => finishers.push(resolve)));
  const busyRes = Array.from({ length: 6 }, makeRes);
  const pending = busyRes.map((res) => exportShared(req(), res));
  await settle();
  expect(publicPdf.stats()).toEqual({ active: 2, waiting: 4 });

  const res = makeRes();
  await exportShared(req(), res);
  expect(res.statusCode).toBe(503);
  expect(res.body).toEqual({ ok: false, message: 'Lots of people are downloading right now. Try again in a minute.' });
  expect(res.headers['Retry-After']).toBe('60');
  expect(res.headers).not.toHaveProperty('Content-Disposition');

  while (finishers.length) {
    finishers.shift()(Buffer.from('%PDF-1.4 fake'));
    await settle();
  }
  await Promise.all(pending);
  expect(busyRes.map((r) => r.statusCode)).toEqual(Array(6).fill(200));
  expect(publicPdf.stats()).toEqual({ active: 0, waiting: 0 });
});
