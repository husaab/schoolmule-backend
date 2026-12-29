// How big a PDF gets once opened, worked out before PDF.js sees it. A small
// PDF can hold a compressed stream that opens up to gigabytes (a "Flate
// bomb"); this inflates every stream as it goes, keeping nothing, and stops
// as soon as the total passes the limit.
//
//   decodedSize(buffer, limit) -> bytes, or Infinity past `limit` (or past MAX_STREAMS streams)
//
// It reads the raw bytes, not the PDF's structure (pdf-lib would itself open
// object streams without a limit). Every "stream" keyword starts a candidate;
// zlib finds where the compressed data ends, so neither /Length nor the word
// "endstream" (which the compressed bytes may contain) is trusted. A stream it
// can't inflate on its own (another filter first, or not Flate at all) is
// skipped: the reader's memory cap (extractPdfText.js) is the guard for those.

const zlib = require('zlib');

// Far more compressed streams than a 10-page PDF has: past it, the file is refused as too big.
const MAX_STREAMS = 5000;

// A zlib header: deflate, a window PDF.js accepts, and the header check.
const looksZlib = (data) => data.length >= 2 && (data[0] & 0x0f) === 8 && (data[0] >> 4) <= 7 && ((data[0] << 8) | data[1]) % 31 === 0;

/**
 * Bytes the zlib data at the start of `data` inflates to, up to `room`
 * (Infinity past it); -1 when it isn't zlib data. zlib stops at the end of
 * its own stream and ignores what follows.
 */
function inflatedSize(data, room) {
  return new Promise((resolve) => {
    // A stream cut short still opens as far as it goes.
    const inflate = zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
    let size = 0;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      inflate.removeAllListeners('data');
      inflate.destroy();
      resolve(value);
    };
    inflate.on('data', (chunk) => {
      size += chunk.length;
      if (size > room) finish(Infinity);
    });
    inflate.on('end', () => finish(size));
    inflate.on('error', () => finish(size > 0 ? size : -1));
    inflate.end(data);
  });
}

async function decodedSize(buffer, limit) {
  const text = buffer.toString('latin1');
  const keyword = /stream\r?\n/g;
  let total = 0;
  let streams = 0;
  let m;
  while ((m = keyword.exec(text))) {
    if (text.slice(Math.max(0, m.index - 3), m.index) === 'end') continue;
    // Everything after the keyword; zlib reads only as far as its stream goes.
    const data = buffer.subarray(m.index + m[0].length);
    if (!looksZlib(data)) continue;
    streams += 1;
    if (streams > MAX_STREAMS) return Infinity;
    const size = await inflatedSize(data, limit - total);
    if (size === Infinity) return Infinity;
    if (size > 0) total += size;
    // The scan goes on from just after the keyword: skipping ahead by a length
    // the file gives could step over a real stream.
  }
  return total;
}

module.exports = { decodedSize };
