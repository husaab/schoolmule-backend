// services/listImport/rules.js
//
// Every limit of "Bring in your lists" in one place. What the owner may want
// to change without a deploy is a function that reads the environment on each
// call; the rest are constants.

const MAX_FILES = 6;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SHEETS = 5; // read from one workbook: its first ones that hold anything
const MAX_ROWS = 1000; // under the headings of one sheet
const MAX_COLUMNS = 100; // columns further right are left out
const MAX_CELL_CHARS = 2000;
const MAX_FILLED_CELLS = 60_000; // in one sheet: 1,000 rows of 60 full columns
const MAX_DROP_CHARS = 5_000_000; // of all the rows of a drop, as they are stored: a small .xlsx can repeat one long text thousands of times
const MAX_DROP_ROWS = Object.freeze({ students: 2000, staff: 300, parents: 2000, classes: 500 }); // of each kind, in all the sheets of a drop
const DROP_READ_MS = 45_000; // to read all its files, once its turn has come
const DROP_HELD_MINUTES = 5; // the longest a drop takes: four others read first, its own files, and the model. A server that stopped holds the school's place no longer
const MAX_PLACES = 100_000; // places in classes that one import fills: 2,000 students in 50 classes each
const MAX_OPEN_DRAFTS = 5; // of one school

const KEEP_ROWS_DAYS = 30; // then the stored rows are deleted; what the import created stays
const UNDO_DAYS = 30;
const BATCHES_LISTED = 20;

// What the model is sent of one sheet, besides its names and headings (mapper.js buildQuestion).
const SENT_ROWS = 25;
const SENT_CELL_CHARS = 200;
const MAX_SENT_CHARS = 40_000; // all of it; a very wide sheet sends fewer rows

const AI_FEATURE = 'list_import'; // services/aiUsage.js
const AI_TIMEOUT_MS = 30_000;
const DEFAULT_MODEL = 'gpt-6.2-sol';

const KINDS = Object.freeze(['students', 'staff', 'parents', 'classes', 'unknown', 'skip']);

/** The tool exists only where LIST_IMPORT is exactly `on`. */
const listImportOn = () => process.env.LIST_IMPORT === 'on';

/** The model that works out what a sheet's columns are. */
const aiModel = () => String(process.env.LIST_IMPORT_MODEL || '').trim() || DEFAULT_MODEL;

module.exports = {
  MAX_FILES, MAX_FILE_BYTES, MAX_SHEETS, MAX_ROWS, MAX_COLUMNS, MAX_CELL_CHARS, MAX_FILLED_CELLS,
  MAX_DROP_CHARS, MAX_DROP_ROWS, MAX_PLACES, DROP_READ_MS, DROP_HELD_MINUTES, MAX_OPEN_DRAFTS,
  KEEP_ROWS_DAYS, UNDO_DAYS, BATCHES_LISTED,
  SENT_ROWS, SENT_CELL_CHARS, MAX_SENT_CHARS, AI_FEATURE, AI_TIMEOUT_MS, DEFAULT_MODEL,
  KINDS, listImportOn, aiModel,
};
