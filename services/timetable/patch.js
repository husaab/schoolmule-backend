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

module.exports = { applyPatch, PatchError };
