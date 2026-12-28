import assert from 'node:assert/strict';
import test from 'node:test';
import { formatComparisonTable, formatReportTable, runSuite } from './harness.ts';
import { allBenchmarks } from './run.ts';

test('all framework benchmarks run deterministically with stable checksums', async () => {
  const cases = allBenchmarks();
  assert.ok(cases.length >= 14);
  const first = await runSuite(cases, { quick: true });
  const second = await runSuite(cases, { quick: true });
  assert.equal(first.schema, 'weave.bench@1');
  assert.equal(first.results.length, cases.length);
  for (let i = 0; i < cases.length; i += 1) {
    const a = first.results[i]!;
    const b = second.results[i]!;
    assert.equal(a.id, b.id);
    assert.equal(a.checksum, b.checksum, `checksum drifted for ${a.id}`);
    assert.ok(a.medianMs >= 0);
    assert.ok(a.coldMs >= 0);
    assert.ok(a.unitsPerSec > 0);
  }
  const table = formatReportTable(first);
  assert.ok(table.includes('loom.pipeline.memory'));
  assert.ok(table.includes('gauge.evaluate.bootstrap'));
  const diff = formatComparisonTable(first, second);
  assert.ok(diff.includes('MATCH'));
  assert.ok(!diff.includes('MISMATCH'));
});
