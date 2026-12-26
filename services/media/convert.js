// services/media/convert.js
//
// Files in, files out: what ffmpeg makes of a video. Runs only in the media
// worker. Everything is on disk, two threads at most, and only the video's own
// format is opened (a playlist dressed up as a video could otherwise make
// ffmpeg read other files).

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const LONG = 1920;
const SHORT = 1080;
/** An original already at most this heavy per second is copied, not made again. */
const LIGHT_BITS = 8_000_000;
const THREADS = '2';
const FORMAT = { mp4: 'mov', m4v: 'mov', mov: 'mov', webm: 'matroska' };
const VIEW_EDGE = 1280;
const THUMB_EDGE = 400;

/** `final`: the file is to blame, so trying again gives the same. */
class ConvertError extends Error {
  constructor(reason, final = false, detail = '') {
    super(detail ? `${reason}: ${detail}` : reason);
    this.reason = reason;
    this.final = final;
  }
}

/** Runs a program to its end. Its output is capped, its paths never reach the message. */
function run(program, args, { signal, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let why = null;
    const stop = (reason) => { why = reason; child.kill('SIGKILL'); };
    const timer = setTimeout(() => stop('TIMEOUT'), timeoutMs);
    const abort = () => stop('STOPPED');
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (d) => { if (out.length < 1_000_000) out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-600); });
    const end = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    child.on('error', (e) => { end(); reject(new ConvertError('NO_PROGRAM', false, `${program} ${e.code}`)); });
    child.on('close', (code) => {
      end();
      if (why) reject(new ConvertError(why));
      else if (code !== 0) reject(new ConvertError('PROGRAM_FAILED', false, `${path.basename(program)} ${code} ${err.replace(/\/\S+/g, '…').replace(/\s+/g, ' ').trim()}`));
      else resolve(out);
    });
  });
}

const input = (file, ext) => ['-protocol_whitelist', 'file', '-f', FORMAT[ext], '-i', file];
const number = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const rate = (v) => { const [a, b] = String(v ?? '').split('/').map(Number); return a && b ? a / b : 0; };

/** "2026-12-05T09:30:00-0500" → the clock where it was filmed; a plain UTC time → that moment, no clock. */
function readWhen(tags = {}) {
  const local = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?([+-])(\d{2}):?(\d{2})$/.exec(tags['com.apple.quicktime.creationdate'] ?? '');
  if (local) return { takenAt: local[1], offset: (local[2] === '-' ? -1 : 1) * (Number(local[3]) * 60 + Number(local[4])) };
  const utc = new Date(tags.creation_time ?? NaN);
  // Cameras without a clock say 1904 or 1970.
  return Number.isNaN(utc.getTime()) || utc.getUTCFullYear() < 1980 ? null : { utc };
}

/** What is inside. Throws ConvertError('NOT_A_VIDEO') when there are no moving pictures. */
async function look(file, ext, signal) {
  let found;
  try {
    found = JSON.parse(await run('ffprobe', ['-v', 'error', ...input(file, ext), '-show_streams', '-show_format', '-of', 'json'], { signal }));
  } catch (err) {
    if (err instanceof ConvertError && err.reason !== 'PROGRAM_FAILED') throw err;
    throw new ConvertError('NOT_A_VIDEO', true);
  }
  const video = found.streams?.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video?.width || !video.height) throw new ConvertError('NOT_A_VIDEO', true);
  const audio = found.streams.find((s) => s.codec_type === 'audio' && s.codec_name && s.codec_name !== 'unknown' && s.channels);
  const turn = Math.abs(number(video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation) ?? 0) % 360;
  const sideways = turn === 90 || turn === 270;
  const seconds = number(found.format?.duration) ?? number(video.duration) ?? 0;
  return {
    width: sideways ? video.height : video.width,
    height: sideways ? video.width : video.height,
    turned: turn !== 0,
    seconds,
    bits: number(found.format?.bit_rate) ?? 0,
    fps: rate(video.avg_frame_rate),
    codec: video.codec_name,
    pixels: video.pix_fmt,
    hdr: ['arib-std-b67', 'smpte2084'].includes(video.color_transfer) ? video.color_transfer : null,
    square: !video.sample_aspect_ratio || ['1:1', '0:1'].includes(video.sample_aspect_ratio),
    audio: audio ? audio.codec_name : null,
    when: readWhen({ ...video.tags, ...found.format?.tags }),
  };
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
/** The size it is shown at: 1080p at most, whichever way it stands. */
function fit({ width, height }) {
  const scale = Math.min(1, LONG / Math.max(width, height), SHORT / Math.min(width, height));
  return { width: even(width * scale), height: even(height * scale) };
}

/** Plays everywhere as it is: only its wrapping has to change. */
const playsAsItIs = (info, ext) => ext !== 'webm' && info.codec === 'h264' && ['yuv420p', 'yuvj420p'].includes(info.pixels) && !info.turned && !info.hdr && info.square
  && [null, 'aac'].includes(info.audio) && Math.max(info.width, info.height) <= LONG && Math.min(info.width, info.height) <= SHORT
  && info.bits > 0 && info.bits <= LIGHT_BITS && info.fps <= 61;

// Bright HDR (an iPhone's default) comes out grey on an ordinary screen unless it is brought into range.
// The input's colours are named here, because some files leave part of them out.
const toSdr = (transfer) => `setparams=color_primaries=bt2020:color_trc=${transfer}:colorspace=bt2020nc:range=tv,zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv:d=error_diffusion`;

// Everything the file says about itself goes: the place, the phone, the date. Only picture and sound are taken over.
const BARE = ['-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1', '-sn', '-dn', '-movflags', '+faststart', '-f', 'mp4'];

async function playingCopy(file, ext, info, to, signal) {
  // A slow machine takes about as long as the video lasts; six times that is stuck.
  const timeoutMs = Math.min(5 * 60 * 60_000, 10 * 60_000 + info.seconds * 6000);
  const start = ['-v', 'error', '-y', '-nostdin', '-threads', THREADS];
  if (playsAsItIs(info, ext)) {
    await run('ffmpeg', [...start, ...input(file, ext), '-c', 'copy', ...BARE, to], { signal, timeoutMs });
    return { width: info.width, height: info.height };
  }
  const size = fit(info);
  const filters = [`scale=${size.width}:${size.height}`, 'setsar=1', ...(info.hdr ? [toSdr(info.hdr)] : []), 'format=yuv420p'];
  await run('ffmpeg', [
    ...start, ...input(file, ext), '-vf', filters.join(','), ...(info.fps > 31 ? ['-r', '30'] : []),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-maxrate', '5M', '-bufsize', '10M', '-profile:v', 'high', '-threads', THREADS,
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000', ...BARE, to,
  ], { signal, timeoutMs });
  return size;
}

/** One picture from near the start, in two sizes. The first moment is often black. */
async function stills(playing, seconds, view, thumb, signal) {
  const at = String(Math.min(1, seconds / 4));
  const size = (edge) => `scale='if(gt(iw,ih),min(${edge},iw),-2)':'if(gt(iw,ih),-2,min(${edge},ih))'`;
  await run('ffmpeg', ['-v', 'error', '-y', '-nostdin', '-ss', at, '-i', playing, '-frames:v', '1', '-vf', size(VIEW_EDGE), '-map_metadata', '-1', '-q:v', '4', view], { signal });
  await run('ffmpeg', ['-v', 'error', '-y', '-nostdin', '-i', view, '-frames:v', '1', '-vf', size(THUMB_EDGE), '-map_metadata', '-1', '-q:v', '5', thumb], { signal });
}

/** @returns {{ play, view, thumb, width, height, durationMs, when }}: three files in `dir`. */
async function convertVideo(file, ext, dir, signal) {
  const info = await look(file, ext, signal);
  const out = { play: path.join(dir, 'play.mp4'), view: path.join(dir, 'view.jpg'), thumb: path.join(dir, 'thumb.jpg') };
  const size = await playingCopy(file, ext, info, out.play, signal);
  // A cut-off recording can say one length and hold another.
  const made = await look(out.play, 'mp4', signal);
  await stills(out.play, made.seconds, out.view, out.thumb, signal);
  for (const f of Object.values(out)) if (!(await fs.promises.stat(f).catch(() => null))?.size) throw new ConvertError('EMPTY_COPY');
  return { ...out, ...size, durationMs: Math.round(made.seconds * 1000), when: info.when };
}

module.exports = { ConvertError, run, look, fit, playsAsItIs, readWhen, convertVideo };
