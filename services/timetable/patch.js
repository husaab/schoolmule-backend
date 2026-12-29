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

/**
 * rebasePatch(patch, base, current) -> SetupPatch | null
 *
 * A patch made for `base` (a question's answer, made for the setup a read
 * returned), rewritten to apply to `current` (that setup after other answers).
 * Pure; never mutates. The web's rebasePatch is the same, with the same test
 * vectors: keep the two in step.
 *
 * Steps are followed in order, with a running `b` (base) and `c` (current).
 * Each step's path is walked through both:
 *   - an array index (0, 1, ...) is moved to where the same item now is in
 *     `c`: matched by `id` when the item is an object with a string id,
 *     otherwise the first item with the same JSON. No match: null.
 *     An index equal to the base array's length (an add at the end) becomes
 *     the current array's length. "-" stays.
 *   - an object key passes through. Missing in `c`: null, unless it is the
 *     last key of an add.
 * Then the original step is applied to `b` and the rewritten one to `c`.
 * A path applyPatch refuses (a bad path, a key into the prototype) throws its
 * PatchError.
 */
function rebasePatch(patch, base, current) {
  let b = base;
  let c = current;
  const out = [];
  for (const step of patch) {
    const keys = parse(step.path);
    const moved = [];
    let bNode = b;
    let cNode = c;
    for (let k = 0; k < keys.length; k += 1) {
      const key = keys[k];
      const last = k === keys.length - 1;
      if (Array.isArray(bNode) && /^(0|[1-9]\d*)$/.test(key)) {
        if (!Array.isArray(cNode)) return null;
        const i = Number(key);
        if (i === bNode.length) {
          moved.push(String(cNode.length));
          bNode = undefined;
          cNode = undefined;
          continue;
        }
        const item = bNode[i];
        const j = isContainer(item) && typeof item.id === 'string'
          ? cNode.findIndex((x) => isContainer(x) && x.id === item.id)
          : cNode.findIndex((x) => JSON.stringify(x) === JSON.stringify(item));
        if (j < 0) return null;
        moved.push(String(j));
        bNode = item;
        cNode = cNode[j];
        continue;
      }
      // "-", a key, or an index applyPatch will refuse.
      moved.push(key);
      if (Array.isArray(bNode)) {
        bNode = undefined;
        cNode = undefined;
        continue;
      }
      const missing = !isContainer(cNode) || !(key in cNode);
      if (missing && !(last && step.op === 'add')) return null;
      bNode = isContainer(bNode) ? bNode[key] : undefined;
      cNode = isContainer(cNode) ? cNode[key] : undefined;
    }
    const next = { ...step, path: `/${moved.map(escape).join('/')}` };
    b = applyPatch(b, [step]);
    c = applyPatch(c, [next]);
    out.push(next);
  }
  return out;
}

module.exports = { applyPatch, PatchError, rebasePatch };
