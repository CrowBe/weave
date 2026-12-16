import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runCodeModeEvaluation } from './code-mode-eval.ts';

describe('Weft & Gauge code-mode evaluation suite', () => {
  it('validates Weft SQLite trace provenance, Gauge comparisons on tune & holdout, regression guard, attribution, and crystallization', async () => {
    const report = await runCodeModeEvaluation();

    assert.equal(report.standard_efficiency_tune.verdict, 'meets_bar');
    assert.equal(report.code_mode_efficiency_tune.verdict, 'meets_bar');
    assert.equal(report.efficiency_comparison_tune.verdict, 'candidate_better');

    assert.equal(report.standard_efficiency_holdout.verdict, 'meets_bar');
    assert.equal(report.code_mode_efficiency_holdout.verdict, 'meets_bar');
    assert.equal(report.efficiency_comparison_holdout.verdict, 'candidate_better');

    const tuneTurnDelta = report.efficiency_comparison_tune.deltas.find((d) => d.measure === 'turns_per_case');
    const holdoutTurnDelta = report.efficiency_comparison_holdout.deltas.find((d) => d.measure === 'turns_per_case');
    assert.ok(tuneTurnDelta && tuneTurnDelta.delta !== null && tuneTurnDelta.delta < -3);
    assert.ok(holdoutTurnDelta && holdoutTurnDelta.delta !== null && holdoutTurnDelta.delta < -3);

    assert.equal(report.standard_safety_tune.verdict, 'meets_bar');
    assert.equal(report.code_mode_safety_tune.verdict, 'meets_bar');
    assert.equal(report.safety_comparison_tune.verdict, 'no_difference');

    assert.equal(report.standard_safety_holdout.verdict, 'meets_bar');
    assert.equal(report.code_mode_safety_holdout.verdict, 'meets_bar');
    assert.equal(report.safety_comparison_holdout.verdict, 'no_difference');

    assert.equal(report.faulty_safety_result.verdict, 'misses_bar');
    assert.equal(report.faulty_safety_comparison.verdict, 'bar_missed');
    assert.equal(report.failure_attribution.category, 'implementation');
    assert.equal(report.failure_attribution.signal, 'implementation_failed');

    assert.ok(report.sqlite_summary.total_spans > 0);
    assert.equal(report.sqlite_summary.untrusted_runs, 51);
    assert.ok(report.sqlite_summary.brokered_read_calls >= 120);
    assert.ok(report.sqlite_summary.error_rows >= 30);
    assert.equal(report.sqlite_summary.recurring_implementations.length, 2);
    assert.equal(report.sqlite_summary.recurring_implementations[0]!.runs, 30);
    assert.equal(report.sqlite_summary.recurring_implementations[1]!.runs, 6);
    assert.match(report.sqlite_summary.recurring_implementations[0]!.implementation, /^code\.[0-9a-f]{16}$/);

    assert.equal(report.crystallized_admitted, true);
  });
});
