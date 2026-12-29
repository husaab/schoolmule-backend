// How big a PDF gets once opened, worked out before PDF.js reads it. A small
// PDF can hold a compressed stream that opens up to gigabytes (a "Flate
// bomb"); this inflates every stream as it goes, keeping nothing, and stops
// as soon as the total passes the limit. It runs only in the PDF reader's
// child process (pdfChild.js), under its memory cap and time limit.
//
//   decodedSize(buffer, limit) -> bytes, or Infinity when the file is refused:
//     past `limit` opened, past MAX_STREAMS compressed streams, or once it
//     has made zlib read WORK_FACTOR times the file's size.
//
// It reads the raw bytes, not the PDF's structure (pdf-lib would itself open
// object streams without a limit), and finds streams the way PDF.js does:
//   - after each "stream" keyword (not "endstream"), the data starts past the
//     first CR, LF or CR LF, whatever comes before it (PDF.js skipToNextLine);
//   - a zlib header is what PDF.js accepts: deflate, a good check byte, no
//     preset dictionary; the window size is not judged, as PDF.js doesn't;
//   - the deflate data after the 2-byte header is inflated raw, and zlib finds
//     where it ends, so neither /Length nor the word "endstream" (which the
//     compressed bytes may contain) is trusted.
// Candidates can overlap (a stream inside another's data), so the bytes zlib
// reads in all are capped too. A stream behind another filter is skipped: the
// child's memory cap is the guard for those.

const zlib = require('zlib');

// Far more compressed streams than a 10-page PDF has.
const MAX_STREAMS = 5000;
// zlib reads each real stream once; overlapping candidates read the same bytes again.
const WORK_FACTOR = 4;

const CR = 0x0d;
const LF = 0x0a;

// PDF.js's own check on a zlib header, without the window size.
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
