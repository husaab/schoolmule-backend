#!/usr/bin/env node
// Try the timetable reader on a file, with the real model: for tuning the
// read prompt (services/timetable/ai/readPrompt.js) by hand. It runs the
// same read path as POST /api/timetable/read (services/timetable/ai/read.js)
// and prints what came back: the setup, the questions, the assumptions, what
// it couldn't use, and the quick check.
//
//   OPENAI_API_KEY=<your key> node scripts/timetable/tryRead.js <file> [--template school|camp|event|league] [--json]
//
// <file> is a text file (pasted words, up to 8,000 characters), a PDF, or a
// photo (JPEG, PNG or WebP; HEIC is refused, as on the site). What it is
// comes from its first bytes, as on the site. --json prints the whole
// ReadResult instead, to compare two prompt versions.
//
// This sends the file to OpenAI and costs money: it is for the owner to run
// with their own key. The key comes from the environment only. No .env file
// is ever read (the backend's .env points at production), and OPENAI_MODEL
// picks the model as it does on the server. Nothing is saved.

const fs = require('fs');
const path = require('path');

const USAGE = 'Usage: OPENAI_API_KEY=<your key> node scripts/timetable/tryRead.js <file> [--template school|camp|event|league] [--json]';
const NO_KEY =
  "OPENAI_API_KEY isn't set. This script reads your file with the real model, so it needs your own key " +
  'in the environment, for example: OPENAI_API_KEY=<your key> node scripts/timetable/tryRead.js my-school.txt';

const TEMPLATE_NAMES = ['school', 'camp', 'event', 'league'];

function parseArgs(argv) {
  const out = { file: null, template: 'school', json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') out.json = true;
    else if (arg === '--template') {
      out.template = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--template=')) out.template = arg.slice('--template='.length);
    else if (arg === '--help' || arg === '-h') return { help: true };
    else if (arg.startsWith('--')) return { error: `Unknown option ${arg}.` };
    else if (out.file) return { error: 'Give one file.' };
    else out.file = arg;
  }
  if (!out.file) return { error: 'Give a file to read.' };
  if (!TEMPLATE_NAMES.includes(out.template)) return { error: 'Pick a template: school, camp, event or league.' };
  return out;
}

const clock = (min) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
const span = (r) => `${clock(r.startMin)}-${clock(r.endMin)}`;
const sourceLine = (source) => {
  if (!source) return '';
  if ('assumed' in source) return `assumed: ${source.assumed}`;
  const where = [source.file, source.page ? `page ${source.page}` : null].filter(Boolean).join(', ');
  return `from: "${source.quote}"${where ? ` (${where})` : ''}`;
};

/** The ReadResult as plain lines. */
function describe(result) {
  const { setup } = result;
  const lines = [];
  const say = (text = '') => lines.push(text);
  const nameOf = (list) => new Map((setup[list] || []).map((x) => [x.id, x.name]));
  const groups = nameOf('groups');
  const people = nameOf('people');
  const places = nameOf('places');
  const names = (ids, map) => (ids || []).map((id) => map.get(id) || id).join(', ');

  say(`Summary: ${result.summary}`);
  say();
  say(`The week (${setup.template}, lessons ${setup.defaultMinutes} min)`);
  for (const d of setup.days) {
    const hours = d.ranges.length ? d.ranges.map(span).join(', ') : 'closed';
    const breaks = d.breaks.length ? `; breaks: ${d.breaks.map((b) => `${b.label} ${span(b)}`).join(', ')}` : '';
    say(`  ${d.label}: ${hours}${breaks}`);
  }
  say(`Groups (${setup.groups.length}): ${setup.groups.map((g) => g.name).join(', ')}`);
  say(`People (${setup.people.length}): ${setup.people.map((p) => (p.role ? `${p.name} (${p.role})` : p.name)).join(', ')}`);
  say(`Places (${setup.places.length}): ${setup.places.map((p) => p.name).join(', ')}`);
  say(`Lessons (${setup.activities.length}):`);
  for (const a of setup.activities) {
    const bits = [`${a.perWeek} a week`, names(a.groupIds, groups) || 'no group', names(a.peopleIds, people) || 'nobody yet'];
    if (a.placeId) bits.push(`in ${places.get(a.placeId) || a.placeId}`);
    if (a.minutes) bits.push(`${a.minutes} min`);
    if (a.maxPerDay) bits.push(`at most ${a.maxPerDay} a day`);
    if (a.parallelGroup) bits.push(`split lesson ${a.parallelGroup}`);
    say(`  ${a.name}: ${bits.join('; ')}`);
  }
  say(`Rules (${setup.rules.length}):`);
  for (const r of setup.rules) {
    say(`  [${r.strength === 'must' ? 'Must' : 'Prefer'}] ${r.text} (${r.kind})`);
    say(`      ${sourceLine(r.source)}`);
  }
  if (setup.pairings) say(`Round robin: ${names(setup.pairings.groupIds, groups)}, ${setup.pairings.perPair} per pair`);
  say();
  say(`Questions (${result.questions.length}):`);
  result.questions.forEach((q, i) => {
    say(`  ${i + 1}. ${q.text}`);
    q.options.forEach((o, j) => say(`     ${String.fromCharCode(97 + j)}) ${o.label}`));
  });
  say(`Assumptions (${result.assumptions.length}):`);
  for (const a of result.assumptions) say(`  - ${a.text}`);
  say(`Couldn't use (${result.unhandled.length}):`);
  for (const u of result.unhandled) say(`  - ${u.quote ? `"${u.quote}": ` : ''}${u.reason}`);
  say();
  say(`Quick check: ${result.quickCheck.fits ? 'it fits' : "it doesn't fit"}`);
  for (const item of result.quickCheck.items) say(`  ${item.ok ? 'ok' : 'NO'}  ${item.text}`);
  return lines.join('\n');
}

/** What the file is: an upload for the reader (a PDF or photo), or pasted text. */
function asInput(buffer, file, sniffKind) {
  const kind = sniffKind(buffer);
  if (kind) return { files: [{ buffer, originalname: path.basename(file) }], text: '', kind };
  return { files: [], text: buffer.toString('utf8'), kind: 'text' };
}

/**
 * Runs the script. `out` and `err` take one string each; returns the exit
 * code (0 read, 1 refused or failed, 2 asked wrongly).
 */
async function main(argv, { out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`) } = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    out(USAGE);
    return 0;
  }
  if (args.error) {
    err(`${args.error}\n${USAGE}`);
    return 2;
  }
  if (!process.env.OPENAI_API_KEY) {
    err(NO_KEY);
    return 1;
  }

  let buffer;
  try {
    buffer = fs.readFileSync(args.file);
  } catch {
    err(`Can't open ${args.file}.`);
    return 1;
  }

  // Loaded only now, so the quiet log level below applies to them.
  if (!process.env.LOG_LEVEL) process.env.LOG_LEVEL = 'warn';
  if (!process.env.OBSERVE_DISABLED) process.env.OBSERVE_DISABLED = 'true';
  /* eslint-disable global-require */
  const LIMITS = require('../../config/timetableLimits');
  const { AI_MODEL } = require('../../services/openaiChat');
  const { sniffKind } = require('../../services/timetable/files/sniff');
  const { readSchool } = require('../../services/timetable/ai/read');
  const { ReaderError } = require('../../services/timetable/ai/errors');
  /* eslint-enable global-require */

  const input = asInput(buffer, args.file, sniffKind);
  if (input.kind === 'text' && input.text.length > LIMITS.MAX_TEXT_CHARS) {
    err(`Paste up to ${LIMITS.MAX_TEXT_CHARS.toLocaleString('en-US')} characters. This file has ${input.text.length.toLocaleString('en-US')}.`);
    return 1;
  }

  const usage = [];
  let result;
  try {
    result = await readSchool({
      text: input.text,
      files: input.files,
      template: args.template,
      ctx: { onUsage: (u) => usage.push(u) },
    });
  } catch (e) {
    if (e instanceof ReaderError) {
      err(e.message);
      return 1;
    }
    throw e;
  }

  if (args.json) {
    out(JSON.stringify(result, null, 2));
    return 0;
  }
  out(`Read ${path.basename(args.file)} (${input.kind}) with ${AI_MODEL}, template ${args.template}.`);
  out('');
  out(describe(result));
  if (usage.length) {
    const sum = (k) => usage.reduce((n, u) => n + u[k], 0);
    out('');
    out(`Model calls: ${usage.length}. Tokens: ${sum('inputTokens')} in (${sum('cachedInputTokens')} cached), ${sum('outputTokens')} out.`);
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`${(e && e.stack) || e}\n`);
      process.exit(1);
    },
  );
}

module.exports = { main, parseArgs, describe, NO_KEY, USAGE };
