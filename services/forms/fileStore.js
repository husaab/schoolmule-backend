// services/forms/fileStore.js
//
// The private `form-files` bucket. Families' files go straight from their
// device to Storage through a signed upload link; nothing here holds a whole
// file in memory. Names and contents never reach a log: paths are ids only.

const supabase = require('../../config/supabaseClient');

const BUCKET = 'form-files';
/** How long a staff link to one file works. */
const LINK_SECONDS = 5 * 60;
const HEAD_BYTES = 4096;

const bucket = () => supabase.storage.from(BUCKET);
const storageUrl = () => `${process.env.SUPABASE_URL}/storage/v1`;

/** The most one file may weigh. 50 MB is the Supabase Free plan's ceiling; the bucket has the same limit. */
const maxBytes = () => {
  const mb = Number(process.env.FORM_UPLOAD_MAX_MB);
  return Math.round((Number.isFinite(mb) && mb > 0 ? mb : 50) * 1024 * 1024);
};

/** What a browser needs to send one file to one path: resumable (`endpoint` + `token`) or a single PUT (`url`). */
async function uploadLink(path) {
  const { data, error } = await bucket().createSignedUploadUrl(path);
  if (error) throw error;
  return { endpoint: `${storageUrl()}/upload/resumable/sign`, bucket: BUCKET, path, token: data.token, url: data.signedUrl };
}

/** A short link to read one file. */
async function readLink(path, seconds = LINK_SECONDS) {
  const { data, error } = await bucket().createSignedUrl(path, seconds);
  if (error) throw error;
  return data.signedUrl;
}

/** { size, head } of a stored file, or null when it isn't there. */
async function inspect(path) {
  const { data, error } = await bucket().createSignedUrl(path, 60);
  if (error) {
    if (/not.?found/i.test(`${error.message} ${error.error || ''}`)) return null;
    throw error;
  }
  const response = await fetch(data.signedUrl, { headers: { Range: `bytes=0-${HEAD_BYTES - 1}` } });
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new Error(`Storage answered ${response.status} reading a form file`);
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

/** A stored file as a web stream, for the zip. */
async function openStream(path) {
  const response = await fetch(await readLink(path));
  if (!response.ok || !response.body) throw new Error(`Storage answered ${response.status} reading a form file`);
  return response.body;
}

async function remove(paths) {
  if (paths.length === 0) return;
  const { error } = await bucket().remove(paths);
  if (error) throw error;
}

module.exports = { BUCKET, LINK_SECONDS, maxBytes, uploadLink, readLink, inspect, openStream, remove };
