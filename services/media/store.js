// services/media/store.js
//
// The one place the Media Library talks to storage (a private Supabase bucket
// today). Everything else works with paths and tickets: to move the files to
// another store, rewrite this module and the clients' "send one object" step.
//
// Files go straight between the device and storage. Nothing here holds one in
// memory, and paths are ids only, so no name ever reaches a log.

const supabase = require('../../config/supabaseClient');

const BUCKET = 'media-library';
const HEAD_BYTES = 4096;
/** How long a browser may keep an object. A path is never written twice, so it can't go stale. */
const CACHE_SECONDS = 7 * 24 * 60 * 60;
const READY_FOR = 10 * 60 * 1000;
const NOT_READY_FOR = 60 * 1000;

const bucket = () => supabase.storage.from(BUCKET);
const text = (error) => `${error?.message ?? ''} ${error?.error ?? ''} ${error?.statusCode ?? ''}`;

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

async function remove(paths) {
  if (paths.length === 0) return;
  const { error } = await bucket().remove(paths);
  if (error) throw error;
}

module.exports = { BUCKET, ready, forgetReady, uploadTicket, readLinks, inspect, remove };
