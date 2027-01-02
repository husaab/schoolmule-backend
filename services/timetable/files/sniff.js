// What an uploaded file is, from its first bytes. The name and the declared
// type are never trusted. Pure.

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// ISO-BMFF brands of HEIC/HEIF photos (iPhones), not AVIF.
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1']);

/** 'pdf' | 'png' | 'jpeg' | 'webp' | 'heic' | null */
function sniffKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  // A PDF may have a little junk before its header; readers accept it within the first 1 KB.
  if (buf.subarray(0, 1024).includes('%PDF-', 0, 'latin1')) return 'pdf';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG)) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp' && HEIC_BRANDS.has(buf.toString('latin1', 8, 12))) return 'heic';
  return null;
}

module.exports = { sniffKind };
