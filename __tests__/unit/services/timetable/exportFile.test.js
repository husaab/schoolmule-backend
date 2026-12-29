// One free timetable as a file: PDF (the shared schedule renderer, with the free
// tool's footer) or Excel. The PDF renderer is mocked: it is handed the
// lessons and names, never a schedule id.

jest.mock('../../../../services/scheduleExport', () => {
  const actual = jest.requireActual('../../../../services/scheduleExport');
  return { ...actual, renderSchedulePdf: jest.fn(async () => Buffer.from('%PDF-1.4 fake')) };
});

const ExcelJS = require('exceljs');
const { renderSchedulePdf } = require('../../../../services/scheduleExport');
const { exportFile, fileName, ExportError, FOOTER, MESSAGES } = require('../../../../services/timetable/exportFile');
const { publicPdf } = require('../../../../services/timetable/pdfSlots');
const { birchSetup, birchWeek, leagueSetup } = require('./setupFixtures');

const base = (o = {}) => ({
  format: 'pdf', view: 'class', title: 'Option 1: Fewest gaps', schoolName: 'Birch Lane School',
  setup: birchSetup(), sessions: birchWeek(), ...o,
});

describe('exportFile', () => {
  it('prints a PDF from the lessons and the setup\'s names, with the free tool\'s footer', async () => {
    const file = await exportFile(base());
    expect(file).toEqual({
      buffer: Buffer.from('%PDF-1.4 fake'),
      contentType: 'application/pdf',
      filename: 'option-1-fewest-gaps-class.pdf',
    });
    expect(renderSchedulePdf).toHaveBeenCalledTimes(1);
    const args = renderSchedulePdf.mock.calls[0][0];
    expect(args).not.toHaveProperty('scheduleId');
    expect(args).toMatchObject({
      view: 'class', title: 'Option 1: Fewest gaps', schoolName: 'Birch Lane School', order: 'list',
      footer: "Made with SchoolMule's free timetable generator",
      range: { startMin: 510, endMin: 790 },
    });
    expect(FOOTER).toBe("Made with SchoolMule's free timetable generator");
    expect(args.sessions).toHaveLength(8);
    expect(args.names.groups).toEqual([{ id: 'g4', name: 'Grade 4' }]);
    expect(args.names.people.map((p) => p.name)).toEqual(['Mr. Patel', 'Test Teacher']);
    expect(args.names.days.map((d) => [d.iso, d.label])).toEqual([[1, 'Monday'], [2, 'Tuesday'], [3, 'Wednesday']]);
    expect(args.names.unknown).toEqual({ person: null, group: null });
  });

  it('passes the teacher and room views through', async () => {
    await exportFile(base({ view: 'teacher' }));
    await exportFile(base({ view: 'room' }));
    expect(renderSchedulePdf.mock.calls.map(([a]) => a.view)).toEqual(['teacher', 'room']);
  });

  it('numbers a labelled template\'s days the way the build did', async () => {
    await exportFile(base({ setup: leagueSetup(), sessions: [] }));
    expect(renderSchedulePdf.mock.calls[0][0].names.days.map((d) => [d.iso, d.label])).toEqual([[1, 'Saturday'], [2, 'Sunday']]);
  });

  it('makes an Excel file', async () => {
    const file = await exportFile(base({ format: 'xlsx', view: 'teacher' }));
    expect(file.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(file.filename).toBe('option-1-fewest-gaps-teacher.xlsx');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(file.buffer);
    expect(book.worksheets.map((s) => s.name)).toEqual(['All', 'Mr. Patel', 'Test Teacher']);
    expect(renderSchedulePdf).not.toHaveBeenCalled();
  });

  it('refuses a format or view it does not make, in plain words', async () => {
    await expect(exportFile(base({ format: 'docx' }))).rejects.toEqual(new ExportError(MESSAGES.format));
    await expect(exportFile(base({ format: undefined }))).rejects.toEqual(new ExportError(MESSAGES.format));
    await expect(exportFile(base({ view: 'day' }))).rejects.toEqual(new ExportError(MESSAGES.view));
    await expect(exportFile(base({ view: ['class'] }))).rejects.toEqual(new ExportError(MESSAGES.view));
    expect(new ExportError(MESSAGES.view).status).toBe(400);
    expect(MESSAGES.format).not.toMatch(/—/);
    expect(renderSchedulePdf).not.toHaveBeenCalled();
  });
});

describe('exportFile and the PDF slots', () => {
  const settle = () => new Promise((r) => setImmediate(r));
  const BUSY = 'Lots of people are downloading right now. Try again in a minute.';
  afterEach(() => {
    renderSchedulePdf.mockImplementation(async () => Buffer.from('%PDF-1.4 fake'));
  });

  it('refuses a PDF with a 503 when two are rendering and four are waiting', async () => {
    const finishers = [];
    renderSchedulePdf.mockImplementation(() => new Promise((resolve) => finishers.push(resolve)));
    const downloads = Array.from({ length: 6 }, () => exportFile(base()));
    await settle();
    expect(renderSchedulePdf).toHaveBeenCalledTimes(2);
    expect(publicPdf.stats()).toEqual({ active: 2, waiting: 4 });

    const refused = await exportFile(base()).catch((e) => e);
    expect(refused).toBeInstanceOf(ExportError);
    expect(refused).toMatchObject({ status: 503, message: BUSY });
    expect(MESSAGES.busy).toBe(BUSY);
    expect(renderSchedulePdf).toHaveBeenCalledTimes(2);

    // An Excel file never waits for a PDF slot.
    await expect(exportFile(base({ format: 'xlsx' }))).resolves.toMatchObject({ filename: 'option-1-fewest-gaps-class.xlsx' });

    while (finishers.length) {
      finishers.shift()(Buffer.from('%PDF-1.4 fake'));
      await settle();
    }
    await expect(Promise.all(downloads)).resolves.toHaveLength(6);
    expect(renderSchedulePdf).toHaveBeenCalledTimes(6);
    expect(publicPdf.stats()).toEqual({ active: 0, waiting: 0 });
  });

  it('frees the slot when the renderer throws', async () => {
    renderSchedulePdf.mockRejectedValueOnce(new Error('Chromium crashed'));
    renderSchedulePdf.mockRejectedValueOnce(new Error('Chromium crashed'));
    await expect(exportFile(base())).rejects.toThrow('Chromium crashed');
    await expect(exportFile(base())).rejects.toThrow('Chromium crashed');
    expect(publicPdf.stats()).toEqual({ active: 0, waiting: 0 });
    await expect(exportFile(base())).resolves.toMatchObject({ contentType: 'application/pdf' });
  });
});

describe('fileName', () => {
  it('is the title and view, safe and ASCII', () => {
    expect(fileName('Option 1: Fewest gaps', 'class', 'pdf')).toBe('option-1-fewest-gaps-class.pdf');
    expect(fileName('École Sainte-Thérèse "été"', 'room', 'xlsx')).toBe('ecole-sainte-therese-ete-room.xlsx');
    expect(fileName('../../etc/passwd\r\nX-Evil: 1', 'teacher', 'pdf')).toBe('etc-passwd-x-evil-1-teacher.pdf');
    expect(fileName('', 'class', 'pdf')).toBe('timetable-class.pdf');
    expect(fileName('日本語', 'class', 'pdf')).toBe('timetable-class.pdf');
    expect(fileName('x'.repeat(200), 'class', 'pdf').length).toBeLessThanOrEqual(90);
  });
});
