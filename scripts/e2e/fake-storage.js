#!/usr/bin/env node
/**
 * A stand-in for the Supabase Storage REST API, for local end-to-end runs.
 * Stores objects under ROOT/<bucket>/<path>. Handles what supabase-js uses:
 *   POST|PUT /storage/v1/object/<bucket>/<path>        upload (upsert)
 *   POST     /storage/v1/object/sign/<bucket>/<path>   signed URL
 *   GET      /storage/v1/object/sign/<bucket>/<path>   fetch via signed URL
 *   GET      /storage/v1/object/(authenticated|public)/<bucket>/<path>, and /<bucket>/<path>
 *   DELETE   /storage/v1/object/<bucket>                remove { prefixes }
 *   POST     /storage/v1/object/upload/sign/<bucket>/<path>   signed upload link; PUT to it uploads
 *   POST|HEAD|PATCH /storage/v1/upload/resumable/sign[/<id>]  resumable (TUS) upload
 *   GET      /storage/v1/bucket/<bucket>                is the bucket there (every one is, unless FAKE_STORAGE_NO_BUCKET names it)
 * As the real one: an upload link can't overwrite an object, and an upload's
 * cache time (metadata.cacheControl or the Cache-Control header) comes back on reads.
 * Set FAKE_STORAGE_MAX_MB for the project's file size limit (2048), and=n to drop every nth resumable chunk (tests retry).
 * Usage: node fake-storage.js <port> <root>
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const port = Number(process.argv[2] || 54329);
const root = process.argv[3] || path.join(require('os').tmpdir(), 'schoolmule-e2e-storage');
fs.mkdirSync(root, { recursive: true });

const safe = (p) => path.join(root, path.normalize(decodeURIComponent(p)).replace(/^(\.\.[/\\])+/, ''));
const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(body));
};
const read = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
const mime = (f) => ({
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.webp': 'image/webp', '.gif': 'image/gif', '.heic': 'image/heic', '.heif': 'image/heif',
  '.mp4': 'video/mp4', '.m4v': 'video/x-m4v', '.mov': 'video/quicktime', '.webm': 'video/webm',
})[path.extname(f).toLowerCase()] || 'application/octet-stream';

const isStored = (file) => fs.existsSync(file) && !fs.existsSync(`${file}.tus`);
const keepCache = (file, value) => { if (value) fs.writeFileSync(`${file}.cache`, value); };
const cacheOf = (file) => (fs.existsSync(`${file}.cache`) ? fs.readFileSync(`${file}.cache`, 'utf8') : 'no-cache');
const taken = (res) => json(res, 400, { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' });

const TUS = '/storage/v1/upload/resumable/sign';
const tusHeaders = {
  'Access-Control-Allow-Origin': '*', 'Tus-Resumable': '1.0.0', 'Cache-Control': 'no-store',
  'Access-Control-Allow-Headers': '*, authorization, x-signature, x-upsert, tus-resumable, upload-length, upload-metadata, upload-offset, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, HEAD, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'Location, Upload-Offset, Upload-Length, Tus-Resumable',
};
// The project's own file size limit.
const maxBytes = Number(process.env.FAKE_STORAGE_MAX_MB || 2048) * 1024 * 1024;
const failEvery = Number(process.env.FAKE_STORAGE_FAIL_EVERY || 0);
let chunks = 0;

/** Resumable uploads: the object is written as it arrives, its length kept beside it. */
async function tus(req, res, url) {
  const done = (code, headers = {}) => { res.writeHead(code, { ...tusHeaders, ...headers }); res.end(); };
  if (!req.headers['x-signature']) return done(403);
  if (req.method === 'POST') {
    const meta = Object.fromEntries((req.headers['upload-metadata'] || '').split(',').map((kv) => kv.trim().split(' ')).map(([k, v]) => [k, Buffer.from(v || '', 'base64').toString()]));
    const key = `${meta.bucketName}/${meta.objectName}`;
    const file = safe(key);
    if (isStored(file)) return done(409);
    if (Number(req.headers['upload-length']) > maxBytes) return done(413);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, await read(req));
    if (fs.statSync(file).size < Number(req.headers['upload-length'])) fs.writeFileSync(`${file}.tus`, req.headers['upload-length']);
    else fs.rmSync(`${file}.tus`, { force: true });
    keepCache(file, meta.cacheControl && `max-age=${meta.cacheControl}`);
    return done(201, { Location: `http://${req.headers.host}${TUS}/${Buffer.from(key).toString('base64url')}`, 'Upload-Offset': fs.statSync(file).size });
  }
  const file = safe(Buffer.from(url.pathname.slice(TUS.length + 1), 'base64url').toString());
  if (!fs.existsSync(`${file}.tus`)) return done(404);
  const length = fs.readFileSync(`${file}.tus`, 'utf8');
  if (req.method === 'DELETE') { for (const end of ['', '.tus', '.cache']) fs.rmSync(`${file}${end}`, { force: true }); return done(204); }
  if (req.method === 'HEAD') return done(200, { 'Upload-Offset': fs.statSync(file).size, 'Upload-Length': length });
  const body = await read(req);
  chunks += 1;
  if (failEvery && chunks % failEvery === 0) return done(500);
  if (Number(req.headers['upload-offset']) !== fs.statSync(file).size) return done(409);
  fs.appendFileSync(file, body);
  const size = fs.statSync(file).size;
  if (size >= Number(length)) fs.rmSync(`${file}.tus`);
  return done(204, { 'Upload-Offset': size });
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') { res.writeHead(200, tusHeaders); return res.end(); }
    if (url.pathname.startsWith(TUS)) return tus(req, res, url);
    if (url.pathname.startsWith('/storage/v1/bucket/')) {
      const id = url.pathname.split('/').pop();
      return id === process.env.FAKE_STORAGE_NO_BUCKET ? json(res, 404, { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' }) : json(res, 200, { id, name: id, public: false });
    }
    const p = url.pathname.replace(/^\/storage\/v1\/object\//, '');
    try {
      if (p.startsWith('upload/sign/')) {
        const key = p.slice('upload/sign/'.length);
        const file = safe(key);
        if (isStored(file)) return taken(res);
        if (req.method === 'POST') return json(res, 200, { url: `/object/upload/sign/${key}?token=fake-upload` });
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, await read(req));
        fs.rmSync(`${file}.tus`, { force: true });
        keepCache(file, req.headers['cache-control']);
        return json(res, 200, { Key: key });
      }
      if (p.startsWith('sign/') && req.method === 'POST') {
        const key = p.slice(5);
        const body = JSON.parse((await read(req)).toString() || '{}');
        if (Array.isArray(body.paths)) {
          return json(res, 200, body.paths.map((k) => ({ path: k, signedURL: `/object/sign/${url.pathname.split('/sign/')[1].split('/')[0]}/${k}?token=fake`, error: null })));
        }
        return json(res, 200, { signedURL: `/object/sign/${key}?token=fake` });
      }
      if (req.method === 'GET') {
        const key = p.replace(/^(sign|authenticated|public)\//, '');
        const file = safe(key);
        if (!isStored(file)) return json(res, 404, { statusCode: '404', error: 'not_found', message: 'Object not found' });
        // Ranges, as the real storage answers them: an audio element seeks with them.
        const size = fs.statSync(file).size;
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        const head = { 'Content-Type': mime(file), 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes', 'Cache-Control': cacheOf(file) };
        // ?download=name: saved rather than shown, as Supabase does.
        const saveAs = new URL(req.url, 'http://x').searchParams.get('download');
        if (saveAs !== null) head['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(saveAs)}`;
        if (range && (range[1] || range[2])) {
          const start = range[1] ? Number(range[1]) : size - Number(range[2]);
          const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
          res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
          return fs.createReadStream(file, { start, end }).pipe(res);
        }
        res.writeHead(200, { ...head, 'Content-Length': size });
        return fs.createReadStream(file).pipe(res);
      }
      if (req.method === 'POST' || req.method === 'PUT') {
        const file = safe(p);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, await read(req));
        console.log(`stored ${p}`);
        return json(res, 200, { Id: p, Key: p });
      }
      if (req.method === 'DELETE') {
        const bucket = p.split('/')[0];
        const body = JSON.parse((await read(req)).toString() || '{}');
        for (const k of body.prefixes || []) for (const end of ['', '.tus', '.cache']) fs.rmSync(safe(`${bucket}/${k}${end}`), { force: true });
        return json(res, 200, (body.prefixes || []).map((k) => ({ name: k })));
      }
      json(res, 404, { message: 'unsupported' });
    } catch (e) {
      json(res, 500, { message: e.message });
    }
  })
  .listen(port, () => console.log(`fake storage on ${port} → ${root}`));
