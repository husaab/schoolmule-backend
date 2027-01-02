// SetupPatch: an RFC 6902 subset (add, replace, remove) with JSON-pointer
// paths into a TimetableSetup. Pure.
//
// This is the web's applyPatch (schoolmule src/lib/timetable/patch.ts) line
// for line, plus one guard (FORBIDDEN_KEYS), and both run the same test
// cases, so the web and the backend agree on every patch. Keep the two in step.

class PatchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PatchError';
  }
}

const unescape = (s) => s.replace(/~1/g, '/').replace(/~0/g, '~');
const escape = (s) => s.replace(/~/g, '~0').replace(/\//g, '~1');

// The one addition to the web's version: patches reach the server from the AI
// and from users, so a key that walks into Object.prototype is refused.
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const parse = (path) => {
  if (path === '') return [];
  if (typeof path !== 'string' || !path.startsWith('/')) throw new PatchError(`Bad path "${path}"`);
  const keys = path.slice(1).split('/').map(unescape);
  if (keys.some((k) => FORBIDDEN_KEYS.has(k))) throw new PatchError(`Bad path "${path}"`);
  return keys;
};

const isContainer = (v) => typeof v === 'object' && v !== null;

const index = (key, length, allowEnd, path) => {
  if (allowEnd && key === '-') return length;
  if (!/^(0|[1-9]\d*)$/.test(key)) throw new PatchError(`Bad index in "${path}"`);
  const i = Number(key);
  if (i > length || (i === length && !allowEnd)) throw new PatchError(`Nothing at "${path}"`);
  return i;
};

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** Applies the patch to a copy. Never mutates its input; throws PatchError on a bad path. */
function applyPatch(setup, patch) {
  const doc = clone(setup);
  for (const step of patch) {
    const keys = parse(step.path);
    if (keys.length === 0) throw new PatchError('Cannot change the whole setup');
    let parent = doc;
    for (const key of keys.slice(0, -1)) {
      if (!isContainer(parent)) throw new PatchError(`Nothing at "${step.path}"`);
      const next = Array.isArray(parent) ? parent[index(key, parent.length, false, step.path)] : parent[key];
      if (next === undefined) throw new PatchError(`Nothing at "${step.path}"`);
      parent = next;
    }
    const last = keys[keys.length - 1];
    if (!isContainer(parent)) throw new PatchError(`Nothing at "${step.path}"`);
    const value = clone(step.value);

    if (Array.isArray(parent)) {
      if (step.op === 'add') {
        if (value === undefined) throw new PatchError(`Missing value for "${step.path}"`);
        parent.splice(index(last, parent.length, true, step.path), 0, value);
      } else if (step.op === 'replace') {
        if (value === undefined) throw new PatchError(`Missing value for "${step.path}"`);
        parent[index(last, parent.length, false, step.path)] = value;
      } else if (step.op === 'remove') {
        parent.splice(index(last, parent.length, false, step.path), 1);
      } else throw new PatchError(`Unknown op "${String(step.op)}"`);
    } else if (step.op === 'add') {
      if (value === undefined) throw new PatchError(`Missing value for "${step.path}"`);
      parent[last] = value;
    } else if (step.op === 'replace') {
      if (value === undefined) throw new PatchError(`Missing value for "${step.path}"`);
      if (!(last in parent)) throw new PatchError(`Nothing at "${step.path}"`);
      parent[last] = value;
    } else if (step.op === 'remove') {
      if (!(last in parent)) throw new PatchError(`Nothing at "${step.path}"`);
      delete parent[last];
    } else throw new PatchError(`Unknown op "${String(step.op)}"`);
  }
  return doc;
}

const INDEX = /^(0|[1-9]\d*)$/;
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasOwn = (o, key) => Object.prototype.hasOwnProperty.call(o, key);

/** Where `item` (from the base's array) sits in the current array: by its id, else by its value. */
function find(item, list) {
  if (isObject(item) && typeof item.id === 'string') return list.findIndex((x) => isObject(x) && x.id === item.id);
  const json = JSON.stringify(item);
  return list.findIndex((x) => JSON.stringify(x) === json);
}

/**
 * Moves a patch worked out against `base` onto `current`, which may have changed since (by hand, or by
 * other answers). Each array index is swapped for where the same item (same id, else same value) is in
 * `current`; an index at the end of the base's array stays at the end; "-" stays; object keys pass
 * through. Steps are lined up one after another: each is applied to both documents before the next.
 * Returns null when something the patch points at is no longer there. Never mutates its inputs; throws
 * PatchError on a malformed or forbidden path, as applyPatch does.
 *
 * This is the web's rebasePatch (schoolmule src/lib/timetable/patch.ts) line for line, and both run
 * the same test vectors (patch.test.js "rebasePatch (the web's edge cases)"): keep the two in step.
 */
function rebasePatch(patch, base, current) {
  // Every path is parsed first, so a malformed or forbidden one throws before anything is rebased.
  const steps = patch.map((op) => ({ op, keys: parse(op.path) }));
  let b = base;
  let c = current;
  const out = [];
  for (const { op, keys } of steps) {
    if (keys.length === 0) throw new PatchError('Cannot change the whole setup');
    let bAt = b;
    let cAt = c;
    const rewritten = [];
    for (let n = 0; n < keys.length; n += 1) {
      const key = keys[n];
      const last = n === keys.length - 1;
      if (Array.isArray(bAt)) {
        if (!Array.isArray(cAt)) return null;
        if (key === '-') {
          rewritten.push(key);
          bAt = undefined;
          cAt = undefined;
          continue;
        }
        if (!INDEX.test(key)) return null;
        const i = Number(key);
        if (i === bAt.length) {
          // An add at the end of the base's list goes at the end of the current one.
          rewritten.push(String(cAt.length));
          bAt = undefined;
          cAt = undefined;
          continue;
        }
        if (i > bAt.length) return null;
        const j = find(bAt[i], cAt);
        if (j < 0) return null;
        rewritten.push(String(j));
        bAt = bAt[i];
        cAt = cAt[j];
      } else if (isObject(bAt) || isObject(cAt)) {
        if (!isObject(cAt) || (!hasOwn(cAt, key) && !(last && op.op === 'add'))) return null;
        rewritten.push(key);
        bAt = isObject(bAt) ? bAt[key] : undefined;
        cAt = cAt[key];
      } else {
        return null;
      }
    }
    const moved = { ...op, path: `/${rewritten.map(escape).join('/')}` };
    try {
      b = applyPatch(b, [op]);
      c = applyPatch(c, [moved]);
    } catch (err) {
      if (err instanceof PatchError) return null;
      throw err;
    }
    out.push(moved);
  }
  return out;
}

module.exports = { applyPatch, PatchError, rebasePatch };
