// qa/shop/lib/report.js
//
// PASS / FAIL / SKIPPED lines, a summary, and a copy of it all in out/.

const fs = require('fs');
const path = require('path');

class Skip extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'Skip';
  }
}

class CheckFailed extends Error {}

const useColour = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text) => (useColour ? `\x1b[${code}m${text}\x1b[0m` : text);

/** Throws a plain sentence when `cond` is false. */
function expect(cond, what) {
  if (!cond) throw new CheckFailed(what);
}

/** Throws "what: expected X, got Y" unless equal (JSON-compared). */
function expectEqual(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new CheckFailed(`${what}: expected ${e}, got ${a}`);
}

class Report {
  constructor(name, outDir) {
    this.name = name;
    this.outDir = outDir;
    this.lines = [];
    this.counts = { PASS: 0, FAIL: 0, SKIPPED: 0 };
    this.failures = [];
    this.currentSection = '';
    this.startedAt = Date.now();
  }

  write(line) {
    console.log(line);
    this.lines.push(line.replace(/\x1b\[[0-9;]*m/g, ''));
  }

  section(title) {
    this.currentSection = title;
    this.write(`\n${paint('1', `── ${title} ──`)}`);
  }

  record(result, name, detail) {
    this.counts[result] += 1;
    const tag = { PASS: paint('32', 'PASS   '), FAIL: paint('31', 'FAIL   '), SKIPPED: paint('33', 'SKIPPED') }[result];
    this.write(`${tag} ${name}${detail ? `  (${detail})` : ''}`);
    if (result === 'FAIL') this.failures.push(`[${this.currentSection}] ${name}: ${detail}`);
  }

  pass(name, detail) { this.record('PASS', name, detail); }

  fail(name, detail) { this.record('FAIL', name, detail); }

  skip(name, reason) { this.record('SKIPPED', name, reason); }

  /** Runs one check. The function returns an optional detail, or throws (Skip for SKIPPED). */
  async check(name, fn) {
    try {
      const detail = await fn();
      this.pass(name, typeof detail === 'string' ? detail : undefined);
      return true;
    } catch (error) {
      if (error instanceof Skip) this.skip(name, error.message);
      else this.fail(name, error instanceof CheckFailed ? error.message : `${error.message}${error.stack && !(error instanceof CheckFailed) ? ` @ ${String(error.stack).split('\n')[1]?.trim()}` : ''}`);
      return false;
    }
  }

  /** Prints the summary, saves the report, and answers the exit code (1 on any failure). */
  finish(extra = []) {
    const secs = Math.round((Date.now() - this.startedAt) / 1000);
    this.write(`\n${paint('1', `── Summary: ${this.name} ──`)}`);
    this.write(`${paint('32', `PASS ${this.counts.PASS}`)}   ${paint('31', `FAIL ${this.counts.FAIL}`)}   ${paint('33', `SKIPPED ${this.counts.SKIPPED}`)}   (${secs}s)`);
    if (this.failures.length) {
      this.write('\nWhat failed:');
      for (const f of this.failures) this.write(`  - ${f}`);
    }
    for (const line of extra) this.write(line);
    fs.mkdirSync(this.outDir, { recursive: true });
    const file = path.join(this.outDir, `${this.name}-results.txt`);
    fs.writeFileSync(file, `${this.name} — ${new Date().toString()}\n${this.lines.join('\n')}\n`);
    console.log(`\nSaved: ${file}`);
    return this.counts.FAIL > 0 ? 1 : 0;
  }
}

module.exports = { Report, Skip, CheckFailed, expect, expectEqual };
