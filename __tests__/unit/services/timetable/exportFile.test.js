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
