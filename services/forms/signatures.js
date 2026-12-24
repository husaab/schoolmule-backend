// services/forms/signatures.js
//
// Reading a signature a family gave, and the wording it is a signature to.
// A drawing is kept as pen strokes (numbers), never as an uploaded image.

const crypto = require('crypto');

const LIMITS = { name: 200, points: 20000, strokes: 1000, side: 4000 };

/**
 * The form as the family sees it: its title, text and every question. This is
 * what a signature is kept with, so it must hold everything that was on the
 * page. `fields` are the public form's (prices and taxes included).
 */
function formWording({ title, description, schoolName, fields }) {
  return {
    title,
    schoolName,
    description: description || null,
    fields: fields.map((f) => ({
      fieldId: f.fieldId,
      type: f.fieldType,
      label: f.label,
      helpText: f.helpText || null,
      required: Boolean(f.isRequired),
      options: f.options || null,
      payment: f.payment || null,
    })),
  };
}

const wordingHash = (wording) => crypto.createHash('sha256').update(JSON.stringify(wording)).digest('hex');

/** { value: { name, method, drawing } }, { value: null } when not signed, or { error }. */
function readSignature(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return { value: null };
  const name = String(raw.name ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  if (!name) return { error: 'Type your full name beside your signature.' };
  if (name.length > LIMITS.name) return { error: 'That name is too long.' };
  if (raw.method === 'typed') return { value: { name, method: 'typed', drawing: null } };
  if (raw.method !== 'drawn') return { value: null };

  const { width, height, strokes } = raw.drawing || {};
  const side = (n) => Number.isFinite(n) && n > 0 && n <= LIMITS.side;
  const bad = { error: 'Your signature didn’t come through. Clear it and sign again.' };
  if (!side(width) || !side(height) || !Array.isArray(strokes) || strokes.length === 0 || strokes.length > LIMITS.strokes) return bad;
  let points = 0;
  let ink = 0;
  const clean = [];
  for (const stroke of strokes) {
    if (!Array.isArray(stroke) || stroke.length < 2 || stroke.length % 2 !== 0) return bad;
    points += stroke.length / 2;
    if (points > LIMITS.points || stroke.some((n) => !Number.isFinite(n))) return bad;
    const line = stroke.map((n, i) => Math.round(Math.min(Math.max(n, 0), i % 2 === 0 ? width : height) * 10) / 10);
    for (let i = 2; i < line.length; i += 2) ink += Math.hypot(line[i] - line[i - 2], line[i + 1] - line[i - 1]);
    clean.push(line);
  }
  // A stray tap is not a signature.
  if (ink < width * 0.05) return { error: 'Sign in the box, or type your name instead.' };
  return { value: { name, method: 'drawn', drawing: { width, height, strokes: clean } } };
}

module.exports = { formWording, wordingHash, readSignature, LIMITS };
