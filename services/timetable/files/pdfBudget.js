// A fast early refusal for ordinary Flate bombs: before PDF.js reads an
// upload, every zlib stream in it is inflated as it goes, keeping nothing,
// and the file is refused once the total passes the limit. It runs only in
// the PDF reader's child process (pdfChild.js).
//
// It is only a fast path, not the guarantee. zlib is stricter than PDF.js's
// own inflate (PDF.js accepts, on purpose, things zlib calls errors, such as
// an empty stored block written LEN=0/NLEN=0), so a stream can count as
// nothing here and still open up to gigabytes in PDF.js. What keeps the API
// safe is the child: its heap cap, its RSS watchdog and the kill on timeout
// (extractPdfText.js, pdfChild.js). This count just turns the common bomb
// into a quick, plain refusal instead of a killed reader.
//
//   decodedSize(buffer, limit) -> bytes, or Infinity when the file is refused:
//     past `limit` opened, past MAX_STREAMS zlib streams, or once it has made
//     zlib read WORK_FACTOR times the file's size.
//
// How it looks for streams: it reads the raw bytes, not the PDF's structure
// (pdf-lib would itself open object streams without a limit). After each
// "stream" keyword (not "endstream"), the data starts past the first CR, LF or
// CR LF. Data that starts with a zlib header (deflate, a good check byte, no
// preset dictionary; the window size isn't judged) is inflated raw after the
// header, and zlib finds where it ends, so neither /Length nor the word
// "endstream" is trusted. Candidates can overlap (a stream inside another's
// data), so the bytes zlib reads in all are capped too. A stream behind
// another filter is skipped.

const zlib = require('zlib');

// Far more compressed streams than a 10-page PDF has.
const MAX_STREAMS = 5000;
// zlib reads each real stream once; overlapping candidates read the same bytes again.
const WORK_FACTOR = 4;

const CR = 0x0d;
const LF = 0x0a;

// A zlib header: deflate, a good check byte, no preset dictionary. The window size isn't judged.
const flateHeader = (buf, at) =>
  at + 2 <= buf.length && (buf[at] & 0x0f) === 8 && ((buf[at] << 8) | buf[at + 1]) % 31 === 0 && !(buf[at + 1] & 0x20);

/**
 * Bytes raw deflate `data` opens up to, up to `room` (Infinity past it), and
 * the bytes zlib read. zlib stops at the end of its own stream; a stream that
 * is cut short or goes wrong counts as far as it went.
 */
function inflated(data, room) {
  return new Promise((resolve) => {
    const inflate = zlib.createInflateRaw({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
    let size = 0;
    let done = false;
    const finish = (over) => {
      if (done) return;
      done = true;
      const used = inflate.bytesWritten;
      inflate.removeAllListeners('data');
      inflate.destroy();
      resolve({ size: over ? Infinity : size, used });
    };
    inflate.on('data', (chunk) => {
      size += chunk.length;
      if (size > room) finish(true);
    });
    inflate.on('end', () => finish(false));
    inflate.on('error', () => finish(false));
    inflate.end(data);
  });
}

async function decodedSize(buffer, limit) {
  const text = buffer.toString('latin1');
  const keyword = /stream/g;
  let total = 0;
  let streams = 0;
  let work = WORK_FACTOR * buffer.length;
  // The next CR or LF at or after a point. Keywords come in order, so this only moves forward.
  let eol = -1;
  const lineEnd = (from) => {
    if (eol < from) {
      eol = from;
      while (eol < buffer.length && buffer[eol] !== CR && buffer[eol] !== LF) eol += 1;
    }
    return eol;
  };
  let m;
  while ((m = keyword.exec(text))) {
    if (m.index >= 3 && text.startsWith('end', m.index - 3)) continue;
    const at = lineEnd(m.index + m[0].length);
    if (at >= buffer.length) break; // no line end after it: no more stream data
    const start = at + (buffer[at] === CR && buffer[at + 1] === LF ? 2 : 1);
    if (!flateHeader(buffer, start)) continue;
    streams += 1;
    if (streams > MAX_STREAMS) return Infinity;
    const { size, used } = await inflated(buffer.subarray(start + 2, start + 2 + work), limit - total);
    if (size === Infinity) return Infinity;
    total += size;
    work -= used + 2;
    if (work <= 0) return Infinity;
  }
  return total;
}

module.exports = { decodedSize, MAX_STREAMS, WORK_FACTOR };
