// services/certificates/suggest.js
//
// "Design it for me": three certificate designs from a short description of
// the occasion. The model only chooses among the builder's own settings and
// writes the wording; every answer goes through normalizeDesign, so nothing
// it sends can reach the page as markup or CSS. Colours, paper and signers
// stay the school's (the design the builder had open).
//
// The model is told the school's name and the description, never a student.

const logger = require('../../logger');
const { openaiChat } = require('../openaiChat');
const { normalizeDesign, FRAMES, LETTERINGS } = require('./design');

const MAX_PROMPT = 200;
const COUNT = 3;

// The looks a set of three is spread over, so they never come back alike.
const LOOKS = [
  { name: 'Formal', frame: 'double', lettering: 'classic' },
  { name: 'Flourish', frame: 'corners', lettering: 'script' },
  { name: 'Bold', frame: 'band', lettering: 'modern' },
];

const SYSTEM_PROMPT = `You write the wording of school award certificates.
Answer with JSON only, in this shape:
{"designs":[{"title":"...","presented":"...","body":"...","showGrade":true,"showMetric":false}]}
Give exactly ${COUNT} designs for the award the user describes, each worded differently (formal, warm, short).
Rules:
- "title": the award's name as printed at the top, at most 40 characters, in title case. No school name, no year.
- "presented": the line above the student's name, lowercase, at most 60 characters, such as "is proudly presented to".
- "body": one sentence under the name saying what the award is for, at most 200 characters.
  It may use these blanks, which are filled in for each student: {student} {grade} {average} {school}.
  Use {average} only when the award is about marks. Never write a student's name or a made-up number.
- "showMetric": true only when the award is about marks or an average.
- "showGrade": true unless the award has nothing to do with a grade level.
- Canadian spelling. Plain, respectful language suitable for a school. No emoji.`;

const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/** The first JSON object in a model answer, or null. */
function parseJson(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Complete designs from the model's wording: each on one of LOOKS (or the
 * frame and lettering it named, when valid), over the school's base design.
 */
function toDesigns(answer, base) {
  const list = Array.isArray(answer?.designs) ? answer.designs : [];
  return list
    .filter((d) => d && typeof d === 'object' && clean(d.title))
    .slice(0, COUNT)
    .map((d, i) => {
      const look = LOOKS[i % LOOKS.length];
      return {
        name: look.name,
        design: normalizeDesign({
          ...base,
          frame: FRAMES.includes(d.frame) ? d.frame : look.frame,
          lettering: LETTERINGS.includes(d.lettering) ? d.lettering : look.lettering,
          title: clean(d.title).slice(0, 60),
          presented: clean(d.presented) || base.presented,
          body: clean(d.body),
          showGrade: typeof d.showGrade === 'boolean' ? d.showGrade : true,
          showMetric: typeof d.showMetric === 'boolean' ? d.showMetric : false,
        }),
      };
    });
}

/**
 * @param {{ prompt: string, schoolName: string, base: object }} p `base` is the design to build on
 * @returns {Promise<{ designs: { name: string, design: object }[], usage: object|null }|{ unavailable: true }>}
 */
async function suggestDesigns({ prompt, schoolName, base }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    logger.warn('OPENAI_API_KEY is not set on the backend: certificate designs are unavailable');
    return { unavailable: true };
  }
  const about = clean(prompt).slice(0, MAX_PROMPT);
  const response = await openaiChat(apiKey, {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `School: ${clean(schoolName).slice(0, 80)}\nAward: ${about}` },
    ],
    maxTokens: 700,
    temperature: 0.7,
    responseFormat: { type: 'json_object' },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`OpenAI returned ${response.status}: ${body.slice(0, 200)}`);
  }
  const data = await response.json();
  const designs = toDesigns(parseJson(data?.choices?.[0]?.message?.content), normalizeDesign(base));
  return { designs, usage: data?.usage || null };
}

module.exports = { suggestDesigns, toDesigns, parseJson, LOOKS, MAX_PROMPT };
