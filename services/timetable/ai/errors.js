// The reader's refusals. Each carries the HTTP status and the plain message
// the person sees; the routes pass both through as they are.

const { MAX_FILES, MAX_FILE_BYTES, MAX_PDF_PAGES } = require('../../../config/timetableLimits');

class ReaderError extends Error {
  constructor(message, status) {
    super(message);
    this.name = this.constructor.name;
    this.status = status;
  }
}

/** An upload the reader won't take: too many, too big, too long, or unreadable. */
class UploadError extends ReaderError {
  constructor(message) {
    super(message, 400);
  }
}

/** OpenAI failed, timed out or answered with something that isn't JSON, twice. */
class ReaderUnavailable extends ReaderError {
  constructor() {
    super("The reader isn't available right now. Try again in a minute, or start from a blank form.", 502);
  }
}

/** Two revise replies in a row didn't make a change that applies. */
class ReviseFailed extends ReaderError {
  constructor() {
    super("We couldn't make that change. Try saying it another way.", 422);
  }
}

const UPLOAD_MESSAGES = Object.freeze({
  tooMany: `Add up to ${MAX_FILES} files.`,
  tooBig: `Each file can be up to ${Math.round(MAX_FILE_BYTES / (1024 * 1024))} MB.`,
  tooLong: `Up to ${MAX_PDF_PAGES} pages per PDF.`,
  unreadable: "This file is empty or can't be read.",
  wrongType: 'Add PDFs or photos (JPEG, PNG, HEIC or WebP).',
  heic: "We can't read this HEIC photo. Save it as a JPEG or PNG and try again.",
  photo: "This photo can't be read. Try a JPEG or PNG.",
  pdfTooBig: 'This PDF is too big to read once opened. Try a smaller PDF or a photo of the page.',
});

module.exports = { ReaderError, UploadError, ReaderUnavailable, ReviseFailed, UPLOAD_MESSAGES };
