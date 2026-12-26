// services/media/store.js
//
// The one place the Media Library talks to storage (a private Supabase bucket
// today). Everything else works with paths and tickets: to move the files to
// another store, rewrite this module and the clients' "send one object" step.
//
// Files go straight between the device and storage. Nothing here holds one in
// memory, and paths are ids only, so no name ever reaches a log.

const fs = require('fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { randomUUID } = require('crypto');
const supabase = require('../../config/supabaseClient');

const BUCKET = 'media-library';
const HEAD_BYTES = 4096;
/** How long a browser may keep an object. A path is never written twice, so it can't go stale. */
const CACHE_SECONDS = 7 * 24 * 60 * 60;
const READY_FOR = 10 * 60 * 1000;
const NOT_READY_FOR = 60 * 1000;

const bucket = () => supabase.storage.from(BUCKET);
const text = (error) => `${error?.message ?? ''} ${error?.error ?? ''} ${error?.statusCode ?? ''}`;

const MB = 1024 * 1024;
const LARGEST_FOR = 10 * 60 * 1000;
/** What the project's own limit may be, the most we want first; the last is what every project takes. */
const SIZES = [2048 * MB, 1024 * MB, 500 * MB, 100 * MB, 50 * MB];
let largestKnown = { bytes: 50 * MB, until: 0 };
let asking = null;
/**
 * The largest file storage takes now. The project's limit (Storage → Settings)
 * can't be read, so this starts an upload of that length, sends nothing and
 * gives it up: raising the limit is enough, nothing here has to be told.
 */
async function largest() {
  if (Date.now() < largestKnown.until) return largestKnown.bytes;
  asking ??= (async () => {
    let bytes = largestKnown.bytes;
    let known = false;
    try {
      const ticket = await uploadTicket(`limit/${randomUUID()}.mp4`, 'video/mp4');
      const { endpoint, headers, metadata } = ticket.resumable;
      const tus = { ...headers, 'Tus-Resumable': '1.0.0' };
      const meta = Object.entries(metadata).map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`).join(',');
      for (const size of SIZES) {
        const response = await fetch(endpoint, { method: 'POST', headers: { ...tus, 'Upload-Length': String(size), 'Upload-Metadata': meta } });
        await response.body?.cancel().catch(() => {});
        if (response.status === 201) {
          const place = response.headers.get('location');
          if (place) await fetch(new URL(place, endpoint), { method: 'DELETE', headers: tus }).catch(() => {});
          bytes = size;
          known = true;
          break;
        }
        if (response.status !== 413) break;
      }
    } catch {
      // Asked again soon; until then what was true last.
    }
    largestKnown = { bytes, until: Date.now() + (known ? LARGEST_FOR : NOT_READY_FOR) };
    return bytes;
  })().finally(() => { asking = null; });
  return asking;
}
const forgetLargest = () => { largestKnown = { bytes: 50 * MB, until: 0 }; };

let known = { ready: false, until: 0 };
/** Whether the bucket is there. Remembered for a while, so it costs nothing per request. */
async function ready() {
  if (Date.now() < known.until) return known.ready;
  let ok = false;
  try {
    const { data, error } = await supabase.storage.getBucket(BUCKET);
    ok = Boolean(data) && !error;
  } catch {
    ok = false;
  }
  known = { ready: ok, until: Date.now() + (ok ? READY_FOR : NOT_READY_FOR) };
  return ok;
}
const forgetReady = () => { known = { ready: false, until: 0 }; };

/**
 * What a device needs to send one object to one new path: a resumable upload
 * (`resumable`) or a single PUT (`put`). `{ stored: true }` when the object is
 * already there (an earlier try got through). Overwriting is off.
 */
async function uploadTicket(path, contentType) {
  const { data, error } = await bucket().createSignedUploadUrl(path);
  if (error) {
    if (/already exists|duplicate|409/i.test(text(error))) return { stored: true };
    throw error;
  }
  return {
    stored: false,
    resumable: {
      endpoint: `${process.env.SUPABASE_URL}/storage/v1/upload/resumable/sign`,
      headers: { 'x-signature': data.token },
      metadata: { bucketName: BUCKET, objectName: path, contentType, cacheControl: String(CACHE_SECONDS) },
      pieceBytes: 6 * 1024 * 1024,
    },
    put: { url: data.signedUrl, headers: { 'Content-Type': contentType, 'Cache-Control': `max-age=${CACHE_SECONDS}` } },
  };
}

/** Links to read objects: Map(path → url). A path that has none is left out. */
async function readLinks(paths, seconds) {
  const links = new Map();
  if (paths.length === 0) return links;
  const { data, error } = await bucket().createSignedUrls(paths, seconds);
  if (error) throw error;
  for (const row of data) if (row.signedUrl && !row.error) links.set(row.path, row.signedUrl);
  return links;
}

/** { size, head } of a stored object, or null when it isn't there. Reads its first 4 KB only. */
async function inspect(path) {
  const { data, error } = await bucket().createSignedUrl(path, 60);
  if (error) {
    if (/not.?found|404/i.test(text(error))) return null;
    throw error;
  }
  const response = await fetch(data.signedUrl, { headers: { Range: `bytes=0-${HEAD_BYTES - 1}` } });
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new Error(`Storage answered ${response.status} checking an upload`);
  const total = /\/(\d+)$/.exec(response.headers.get('content-range') || '')?.[1] ?? response.headers.get('content-length');
  const parts = [];
  let read = 0;
  const reader = response.body.getReader();
  while (read < HEAD_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value));
    read += value.length;
  }
  await reader.cancel().catch(() => {});
  return { size: Number(total), head: Buffer.concat(parts).subarray(0, HEAD_BYTES) };
}

/** For the worker: one object into a file on disk, never whole in memory. */
async function download(path, file, signal) {
  const { data, error } = await bucket().createSignedUrl(path, 6 * 60 * 60);
  if (error) throw error;
  const response = await fetch(data.signedUrl, { signal });
  if (!response.ok) throw new Error(`Storage answered ${response.status} fetching a file`);
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(file), { signal });
}

/** For the worker: a file on disk to a new path. */
async function upload(path, file, contentType, signal) {
  const ticket = await uploadTicket(path, contentType);
  if (ticket.stored) return;
  const { size } = await fs.promises.stat(file);
  const response = await fetch(ticket.put.url, {
    method: 'PUT', headers: { ...ticket.put.headers, 'Content-Length': String(size) }, body: Readable.toWeb(fs.createReadStream(file)), duplex: 'half', signal,
  });
  const answer = await response.text();
  if (!response.ok) throw new Error(`Storage answered ${response.status} keeping a copy: ${answer.slice(0, 200)}`);
}

async function remove(paths) {
  if (paths.length === 0) return;
  const { error } = await bucket().remove(paths);
  if (error) throw error;
}

module.exports = { BUCKET, ready, forgetReady, largest, forgetLargest, uploadTicket, readLinks, inspect, download, upload, remove };
