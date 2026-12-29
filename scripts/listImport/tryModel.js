// scripts/listImport/tryModel.js
//
// Asks the real AI model about the made-up lists in
// __tests__/fixtures/listImport/ and says how well it did. Touches no database
// and sends nothing but those made-up files: names, headings and first rows.
//
//   OPENAI_API_KEY=... node scripts/listImport/tryModel.js [part of a file name] [--json]
//
// --json also prints exactly what is sent for each sheet (to read it as a
// stranger would). Exits 1 when a sheet isn't understood as expected.

const { loadFixtures, differences } = require('../../__tests__/fixtures/listImport');
const { buildQuestion, mapSheet } = require('../../services/listImport/mapper');
const { describeSheet } = require('../../services/listImport/headings');
const { askModel } = require('../../services/listImport/model');
const { aiModel } = require('../../services/listImport/rules');

// Dollars for a million tokens (gpt-6.2-sol, 2026-12): input, cached input, output.
const PRICE = { input: 2, cached: 0.1, output: 10 };
const cost = ({ inputTokens = 0, cachedInputTokens = 0, outputTokens = 0 }) => ((inputTokens - cachedInputTokens) * PRICE.input + cachedInputTokens * PRICE.cached + outputTokens * PRICE.output) / 1e6;

async function main() {
  // The rule for this script: no database module may even be loaded.
  if (Object.keys(require.cache).some((file) => /[\\/]config[\\/]database\.js$/.test(file))) throw new Error('A database module was loaded. Stop.');
  if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not set.');

  const args = process.argv.slice(2);
  const only = args.find((a) => !a.startsWith('--'));
  const fixtures = (await loadFixtures()).filter((f) => !only || f.name.includes(only));
  console.log(`Asking ${aiModel()} about ${fixtures.length} sheets\n`);

  const total = { right: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, slowest: 0 };
  const results = await Promise.all(fixtures.map(async (f) => ({ ...f, got: await mapSheet(f.sheet, { ask: askModel }) })));
  for (const { name, sheet, expected, got } of results) {
    const wrong = got.ai.used ? differences(expected, got) : [`the model was not used: ${got.ai.reason}${got.ai.detail ? ` (${got.ai.detail})` : ''}`];
    if (!wrong.length) total.right += 1;
    for (const key of ['inputTokens', 'cachedInputTokens', 'outputTokens']) total[key] += got.ai[key] || 0;
    total.slowest = Math.max(total.slowest, got.ai.ms || 0);

    console.log(`${wrong.length ? 'NOT AS EXPECTED' : 'ok             '}  ${name}: ${got.kind}, headings in row ${got.headerRow}, ${got.rowCount} rows`);
    for (const line of wrong) console.log(`    ! ${line}`);
    console.log(`    ${Object.entries(got.mapping).map(([i, field]) => `${i}:${field}(${got.columns.find((c) => c.index === Number(i))?.confidence ?? '-'})`).join('  ') || 'no mapping'}`);
    if (got.nameOrder) console.log(`    names: ${got.nameOrder}`);
    if (Object.keys(got.valueMaps).length) console.log(`    ${JSON.stringify(got.valueMaps)}`);
    if (got.ai.notes) console.log(`    note: ${got.ai.notes}`);
    console.log(`    ${got.ai.model || '-'}  in ${got.ai.inputTokens || 0} (${got.ai.cachedInputTokens || 0} cached)  out ${got.ai.outputTokens || 0}  ${got.ai.ms || 0} ms  $${cost(got.ai).toFixed(4)}`);
    if (args.includes('--json')) console.log(`    sent: ${buildQuestion(sheet, describeSheet(sheet.rows)).user}`);
  }
  console.log(`\n${total.right} of ${results.length} as expected. ${total.inputTokens} tokens in (${total.cachedInputTokens} cached), ${total.outputTokens} out, about $${cost(total).toFixed(3)}. Slowest ${total.slowest} ms.`);
  if (total.right < results.length) process.exitCode = 1;
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
