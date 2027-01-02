// One of a free workspace's timetables as a file to download:
//
//   exportFile({ format, view, title, schoolName, setup, sessions })
//     -> { buffer, contentType, filename }, or throws ExportError (400) for a
//        format other than pdf|xlsx or a view other than class|teacher|room.
//
// PDF: the in-app planner's renderer (services/scheduleExport.js
// renderSchedulePdf), one page per class, teacher or room, with the free
// tool's footer. It waits for one of the process's few PDF slots
// (services/timetable/pdfSlots.js); when they're all taken, ExportError 503.
// Excel: services/timetable/exportXlsx.js. Both are drawn
// from the timetable's own lessons and the setup it was built from, so they
// work whether or not any free timetables are left.
// The file is named from the title and the view, in plain ASCII:
// "Option 1: Fewest gaps", class -> option-1-fewest-gaps-class.pdf.

const { renderSchedulePdf } = require('../scheduleExport');
const { timetableXlsx } = require('./exportXlsx');
const { exportArgs } = require('./share');
const { publicPdf, SlotsBusy, BUSY } = require('./pdfSlots');

const FOOTER = "Made with SchoolMule's free timetable generator";
const FORMATS = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const VIEWS = ['class', 'teacher', 'room'];
const MESSAGES = {
  format: 'We make PDF and Excel files. Pick one of those.',
  view: 'Pick a view by class, teacher or room.',
  busy: BUSY,
};
const MAX_NAME = 80;

class ExportError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ExportError';
    this.status = status;
  }
}

/** "<title>-<view>.<ext>": lower case ASCII letters, digits and dashes. */
function fileName(title, view, ext) {
  const base = String(title || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NAME)
    .replace(/-+$/, '');
  return `${base || 'timetable'}-${view}.${ext}`;
}

/** The PDF, once a slot is free; all taken (or too long a wait) -> ExportError 503. */
async function pdf(args) {
  try {
    return await publicPdf.run(() => renderSchedulePdf({ ...exportArgs(args), footer: FOOTER }));
  } catch (err) {
    if (err instanceof SlotsBusy) throw new ExportError(MESSAGES.busy, 503);
    throw err;
  }
}

async function exportFile({ format, view, title, schoolName, setup, sessions }) {
  if (typeof format !== 'string' || !Object.prototype.hasOwnProperty.call(FORMATS, format)) throw new ExportError(MESSAGES.format);
  if (typeof view !== 'string' || !VIEWS.includes(view)) throw new ExportError(MESSAGES.view);
  const buffer = format === 'pdf'
    ? await pdf({ title, schoolName, setup, sessions, view })
    : await timetableXlsx({ title, schoolName, setup, sessions, view });
  return { buffer: Buffer.from(buffer), contentType: FORMATS[format], filename: fileName(title, view, format) };
}

module.exports = { exportFile, fileName, ExportError, FOOTER, MESSAGES, VIEWS };
