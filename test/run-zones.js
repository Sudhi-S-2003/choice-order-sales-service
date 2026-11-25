// npm run test:zones (P9, choice-doc plans/DATES-AND-TIME.md sections 8 and 12): the in-process suites under the five process
// zones. Every suite must pass in every zone, with the same count everywhere. Left out: test/reader-password-exercise.ts (zone-free,
// and failing on a clean 0.0.3, known issue 29) and test/allowance-concurrency.ts (needs a PostgreSQL; run it as its header says,
// with TZ set).
const { spawnSync } = require('child_process');

const ZONES = ['UTC', 'Asia/Kolkata', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'];
const SUITES = ['test/uuidv7-check.ts', 'test/dates-exercise.ts', 'test/query-register.ts', 'test/reader-views-exercise.ts', 'test/price-golden-exercise.ts', 'test/exercise.ts'];
const tsNode = require.resolve('ts-node/dist/bin.js');

const counts = new Map();
let failed = 0;
for (const zone of ZONES) {
  for (const suite of SUITES) {
    const run = spawnSync(process.execPath, [tsNode, suite], { env: { ...process.env, TZ: zone }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    const summary = (out.match(/^\d+ of \d+ checks passed.*$/m) ?? out.match(/^.*check passed$/m) ?? ['(no summary)'])[0];
    console.log(`${run.status === 0 ? 'PASS' : 'FAIL'}  ${zone.padEnd(20)} ${suite.padEnd(24)} ${summary}`);
    if (run.status !== 0) {
      failed += 1;
      console.log(out.split('\n').filter((line) => /^FAIL|Error|error/.test(line)).slice(0, 20).join('\n'));
    }
    if (!counts.has(suite)) counts.set(suite, new Set());
    counts.get(suite).add(summary);
  }
}
for (const [suite, seen] of counts) {
  if (seen.size > 1) {
    failed += 1;
    console.log(`FAIL  ${suite}: different results in different zones: ${[...seen].join(' | ')}`);
  }
}
console.log(failed ? `\n${failed} run(s) failed` : `\nEvery suite passed in all ${ZONES.length} zones`);
process.exitCode = failed ? 1 : 0;
