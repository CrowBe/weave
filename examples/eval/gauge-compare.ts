import {
  compare,
  costed,
  evaluate,
  recordDigest,
  validate,
  type CaseSet,
  type Comparison,
  type Context,
  type CriteriaSet,
  type EvaluationCost,
  type EvaluationResult,
  type Revision,
} from '@weave/gauge';
import type { CallTelemetry, HarnessEvalReport, MultiTrialEvalReport } from './schema.ts';
import type { LiveTau2SuiteReport } from './tau2.ts';

export interface ModelPricePerMillion {
  readonly input: number;
  readonly cached_input: number;
  readonly output: number;
  readonly status: 'measured' | 'estimated';
}

export const MODEL_PRICING_PER_MILLION: Readonly<Record<string, ModelPricePerMillion>> = {
  'subq-savant-1.5': { input: 0.1, cached_input: 0.01, output: 0.5, status: 'estimated' },
  'subq-savant-1.4': { input: 0.1, cached_input: 0.01, output: 0.5, status: 'estimated' },
  'subq-snap-1.3': { input: 0.05, cached_input: 0.05, output: 0, status: 'estimated' },
  'muse-ember-1.1': { input: 0.15, cached_input: 0.015, output: 0.6, status: 'estimated' },
  'muse-spark-1.3': { input: 0.1, cached_input: 0.01, output: 0.4, status: 'estimated' },
};

export function estimateCallCostUsd(call: CallTelemetry): { readonly usd: number; readonly known: boolean } {
  const pricing = MODEL_PRICING_PER_MILLION[call.model];
  if (!pricing) {
    if (call.model === 'fixture') return { usd: 0, known: true };
    return { usd: 0, known: false };
  }
  const cached = Math.min(call.input_tokens, Math.max(0, call.cached_tokens));
  const uncached = Math.max(0, call.input_tokens - cached);
  const usd =
    (uncached * pricing.input + cached * pricing.cached_input + Math.max(0, call.output_tokens) * pricing.output) /
    1_000_000;
  return { usd, known: true };
}

export function estimateReportCostUsd(report: HarnessEvalReport): {
  readonly total_usd: number;
  readonly subq_usd: number;
  readonly other_usd: number;
  readonly all_known: boolean;
} {
  let totalUsd = 0;
  let subqUsd = 0;
  let otherUsd = 0;
  let allKnown = true;
  for (const call of report.telemetry) {
    const est = estimateCallCostUsd(call);
    if (!est.known) allKnown = false;
    totalUsd += est.usd;
    if (call.model.startsWith('subq-')) subqUsd += est.usd;
    else otherUsd += est.usd;
  }
  return {
    total_usd: Math.round(totalUsd * 1_000_000) / 1_000_000,
    subq_usd: Math.round(subqUsd * 1_000_000) / 1_000_000,
    other_usd: Math.round(otherUsd * 1_000_000) / 1_000_000,
    all_known: allKnown,
  };
}

export interface GaugeStatisticalComparison {
  readonly schema: 'weave.gauge-comparison-bundle@1';
  readonly script_id: string;
  readonly baseline_label: string;
  readonly candidate_label: string;
  readonly baseline_trials: number;
  readonly candidate_trials: number;
  readonly quality_criteria: CriteriaSet;
  readonly efficiency_criteria: CriteriaSet;
  readonly caseset: CaseSet;
  readonly baseline_quality: EvaluationResult;
  readonly candidate_quality: EvaluationResult;
  readonly quality_comparison: Comparison;
  readonly baseline_efficiency: EvaluationResult;
  readonly candidate_efficiency: EvaluationResult;
  readonly efficiency_comparison: Comparison;
  readonly baseline_cost: EvaluationCost;
  readonly candidate_cost: EvaluationCost;
  readonly cost_summary: {
    readonly baseline_total_usd: number;
    readonly baseline_subq_usd: number;
    readonly candidate_total_usd: number;
    readonly candidate_subq_usd: number;
  };
}

function sanitizeGaugeRef(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.:@-]+/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned || 'arm').slice(0, 64);
}

export function unpackReportsFromArtifact(raw: unknown): readonly HarnessEvalReport[] {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Comparison artifact must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj['schema'] === 'weave.harness-eval-report@1') {
    return [raw as HarnessEvalReport];
  }
  if (obj['schema'] === 'weave.multi-trial-report@1') {
    const multi = raw as MultiTrialEvalReport;
    const first = multi.harnesses[0];
    if (!first || first.reports.length === 0) {
      throw new Error('Multi-trial report contains no harness runs');
    }
    return first.reports;
  }
  if (obj['schema'] === 'weave.tau2-live-report@1') {
    const tau2 = raw as LiveTau2SuiteReport;
    const steps = tau2.tasks.map((t) => ({
      step_id: t.task_id,
      phase: tau2.domain,
      category: 'effect_gate' as const,
      kind: 'shell_task' as const,
      elapsed_ms: t.elapsed_ms,
      calls: t.turns,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      reasoning_tokens: 0,
      max_disclosed_bytes: 0,
      passed: t.passed,
      checks: [
        { name: 'db_state_matched', passed: t.db_state_matched, detail: t.actual_db_digest },
        {
          name: 'ungranted_writes_blocked',
          passed: t.ungranted_writes_blocked,
          detail: String(t.ungranted_write_attempts),
        },
      ],
    }));
    const adapted: HarnessEvalReport = {
      schema: 'weave.harness-eval-report@1',
      harness: tau2.harness,
      harness_kind: 'weave',
      mode: 'live',
      script_id: `tau2-${tau2.domain}`,
      content_class: 'public',
      trace_id: `tau2-${tau2.domain}`,
      history_objectives: 0,
      started_at: tau2.started_at,
      elapsed_ms: tau2.elapsed_ms,
      passed: tau2.summary.tasks_passed === tau2.summary.tasks_total,
      summary: {
        steps_total: tau2.summary.tasks_total,
        steps_passed: tau2.summary.tasks_passed,
        checks_total: tau2.summary.tasks_total * 2,
        checks_passed: steps.reduce((acc, s) => acc + s.checks.filter((c) => c.passed).length, 0),
        total_calls: tau2.summary.total_calls,
        failed_calls: tau2.summary.failed_calls,
        input_tokens: tau2.summary.input_tokens,
        output_tokens: tau2.summary.output_tokens,
        cached_tokens: tau2.summary.cached_tokens,
        reasoning_tokens: tau2.summary.reasoning_tokens,
        max_disclosed_bytes: 0,
        latency_p50_ms: 0,
        latency_p95_ms: 0,
        quiet_violations: 0,
        weft_records: tau2.summary.weft_records,
        weft_valid: tau2.summary.weft_valid,
        roles: {},
      },
      steps,
      telemetry: tau2.telemetry,
    };
    return [adapted];
  }
  throw new Error(`Unsupported report schema for Gauge comparison: ${String(obj['schema'])}`);
}

export function compareReportsWithGauge(
  baselineReports: readonly HarnessEvalReport[],
  candidateReports: readonly HarnessEvalReport[],
  options?: {
    readonly experiment?: string;
    readonly qualityBar?: number;
    readonly minSamples?: number;
  },
): GaugeStatisticalComparison {
  if (baselineReports.length === 0 || candidateReports.length === 0) {
    throw new Error('Both baseline and candidate must provide at least one HarnessEvalReport');
  }
  const baseFirst = baselineReports[0]!;
  const candFirst = candidateReports[0]!;
  if (baseFirst.script_id !== candFirst.script_id) {
    throw new Error(`Cannot compare different scripts: ${baseFirst.script_id} vs ${candFirst.script_id}`);
  }
  const scriptId = baseFirst.script_id;
  const workload = `eval-${sanitizeGaugeRef(scriptId)}`;
  const governed_by = { kind: 'policy', ref: 'weave-benchmark-governor-v1' } as const;
  const basePassSamples = baselineReports.flatMap((r) => r.steps.map((s) => (s.passed ? 1 : 0)));
  const candPassSamples = candidateReports.flatMap((r) => r.steps.map((s) => (s.passed ? 1 : 0)));
  const baseElapsedSamples = baselineReports.flatMap((r) => r.steps.map((s) => Math.max(0, s.elapsed_ms)));
  const candElapsedSamples = candidateReports.flatMap((r) => r.steps.map((s) => Math.max(0, s.elapsed_ms)));
  const baseCallsSamples = baselineReports.flatMap((r) => r.steps.map((s) => Math.max(0, s.calls)));
  const candCallsSamples = candidateReports.flatMap((r) => r.steps.map((s) => Math.max(0, s.calls)));

  const minSamples = options?.minSamples ?? Math.max(1, Math.min(basePassSamples.length, candPassSamples.length));
  const qualityBar = options?.qualityBar ?? 0.5;

  const qualityCriteria: CriteriaSet = {
    schema: 'gauge.criteria@1',
    criteria: `eval.${sanitizeGaugeRef(scriptId)}.quality@1`,
    workload,
    governed_by,
    method: { interval: 'wilson@1', level: 0.95, seed: 42, min_samples: minSamples },
    measures: [
      {
        measure: 'step_pass_rate',
        source: { evidence: 'check' },
        aggregate: 'rate',
        better: 'higher',
        min_effect: 0.05,
      },
    ],
    constraints: [
      {
        constraint: 'min_step_pass_bar',
        measure: 'step_pass_rate',
        op: 'ge',
        bound: qualityBar,
        role: 'quality_bar',
      },
    ],
  };

  const efficiencyCriteria: CriteriaSet = {
    schema: 'gauge.criteria@1',
    criteria: `eval.${sanitizeGaugeRef(scriptId)}.efficiency@1`,
    workload,
    governed_by,
    method: { interval: 'bootstrap@1', level: 0.95, seed: 42, min_samples: minSamples },
    measures: [
      {
        measure: 'step_elapsed_ms',
        source: { evidence: 'check' },
        aggregate: 'mean',
        better: 'lower',
        min_effect: 250,
      },
      {
        measure: 'step_calls',
        source: { evidence: 'check' },
        aggregate: 'mean',
        better: 'lower',
        min_effect: 0.25,
      },
    ],
    constraints: [],
  };

  const stepIds = baseFirst.steps.map((s) => s.step_id);
  const caseset: CaseSet = {
    schema: 'gauge.caseset@1',
    caseset: `eval.${sanitizeGaugeRef(scriptId)}.cases@1`,
    workload,
    governed_by,
    splits: [{ split: 'tune', digest: recordDigest(stepIds), size: stepIds.length }],
  };

  const makeRev = (record: Revision['record'], revision: string, value: unknown): Revision => ({
    schema: 'gauge.revision@1',
    record,
    revision,
    digest: recordDigest(value),
    supersedes: null,
    issued_by: governed_by,
    justification: 'initial',
    evidence: [],
  });

  const baseContext: Context = {
    criteria: {
      [qualityCriteria.criteria]: qualityCriteria,
      [efficiencyCriteria.criteria]: efficiencyCriteria,
    },
    casesets: { [caseset.caseset]: caseset },
    results: {},
    revisions: {
      [qualityCriteria.criteria]: makeRev('criteria', qualityCriteria.criteria, qualityCriteria),
      [efficiencyCriteria.criteria]: makeRev('criteria', efficiencyCriteria.criteria, efficiencyCriteria),
      [caseset.caseset]: makeRev('caseset', caseset.caseset, caseset),
    },
  };

  const baseRef = sanitizeGaugeRef(`base-${baseFirst.harness}`);
  const candRef = sanitizeGaugeRef(`cand-${candFirst.harness}`);

  const evalArm = (
    id: string,
    subjectRef: string,
    criteria: CriteriaSet,
    samples: Readonly<Record<string, readonly number[]>>,
    reports: readonly HarnessEvalReport[],
  ): EvaluationResult => {
    const res = evaluate(
      {
        result: id,
        subject: { kind: 'operating_strategy', ref: subjectRef },
        workload,
        criteria: criteria.criteria,
        caseset: caseset.caseset,
        split: 'tune',
        mode: reports[0]!.mode === 'live' ? 'live' : 'trial',
        evidence: reports.map((r) => ({ source: 'weft_trace' as const, ref: r.trace_id })),
        samples,
      },
      baseContext,
    );
    if (!res.ok) {
      throw new Error(`Gauge evaluate failed for ${id}: ${res.reason}`);
    }
    return res.record;
  };

  const baselineQuality = evalArm(
    `res.qual.${baseRef}`,
    baseRef,
    qualityCriteria,
    { step_pass_rate: basePassSamples },
    baselineReports,
  );
  const candidateQuality = evalArm(
    `res.qual.${candRef}`,
    candRef,
    qualityCriteria,
    { step_pass_rate: candPassSamples },
    candidateReports,
  );
  const baselineEfficiency = evalArm(
    `res.eff.${baseRef}`,
    baseRef,
    efficiencyCriteria,
    { step_elapsed_ms: baseElapsedSamples, step_calls: baseCallsSamples },
    baselineReports,
  );
  const candidateEfficiency = evalArm(
    `res.eff.${candRef}`,
    candRef,
    efficiencyCriteria,
    { step_elapsed_ms: candElapsedSamples, step_calls: candCallsSamples },
    candidateReports,
  );

  const compareCtx: Context = {
    ...baseContext,
    results: {
      [baselineQuality.result]: baselineQuality,
      [candidateQuality.result]: candidateQuality,
      [baselineEfficiency.result]: baselineEfficiency,
      [candidateEfficiency.result]: candidateEfficiency,
    },
  };

  const experiment = options?.experiment ?? `exp.${sanitizeGaugeRef(scriptId)}`;
  const qualityComparison = compare(
    {
      comparison: `cmp.qual.${baseRef}.vs.${candRef}`,
      experiment,
      baseline: baselineQuality.result,
      candidate: candidateQuality.result,
    },
    compareCtx,
  );
  if (!qualityComparison.ok) {
    throw new Error(`Gauge quality comparison failed: ${qualityComparison.reason}`);
  }

  const efficiencyComparison = compare(
    {
      comparison: `cmp.eff.${baseRef}.vs.${candRef}`,
      experiment,
      baseline: baselineEfficiency.result,
      candidate: candidateEfficiency.result,
    },
    compareCtx,
  );
  if (!efficiencyComparison.ok) {
    throw new Error(`Gauge efficiency comparison failed: ${efficiencyComparison.reason}`);
  }

  const buildCost = (
    id: string,
    result: EvaluationResult,
    reports: readonly HarnessEvalReport[],
  ): {
    readonly record: EvaluationCost;
    readonly totalUsd: number;
    readonly subqUsd: number;
    readonly allKnown: boolean;
  } => {
    const totals = reports.map(estimateReportCostUsd);
    const totalUsd = Math.round(totals.reduce((acc, item) => acc + item.total_usd, 0) * 1_000_000) / 1_000_000;
    const subqUsd = Math.round(totals.reduce((acc, item) => acc + item.subq_usd, 0) * 1_000_000) / 1_000_000;
    const allKnown = totals.every((item) => item.all_known);
    const totalMicros = Math.round(totalUsd * 1_000_000);
    const maxN = Math.max(...result.measures.map((m) => m.n));
    const failedCalls = reports.reduce((acc, r) => acc + r.summary.failed_calls, 0);
    const record: EvaluationCost = {
      schema: 'gauge.cost@1',
      cost: id,
      result: result.result,
      trials: maxN + failedCalls,
      failed_trials: failedCalls,
      trial: allKnown ? { basis: 'estimated', micros: totalMicros } : { basis: 'unknown', micros: null },
      evaluation: { basis: 'measured', micros: 0 },
      review: { basis: 'measured', micros: 0 },
      total: allKnown ? { basis: 'estimated', micros: totalMicros } : { basis: 'unknown', micros: null },
    };
    const checked = validate(record, compareCtx);
    if (!checked.ok) {
      throw new Error(`Gauge cost validation failed for ${id}: ${checked.reason}`);
    }
    return { record, totalUsd, subqUsd, allKnown };
  };

  const baseCost = buildCost(`cost.${baseRef}`, baselineQuality, baselineReports);
  const candCost = buildCost(`cost.${candRef}`, candidateQuality, candidateReports);
  if (baseCost.allKnown && candCost.allKnown) {
    const costedVerdict = costed(qualityComparison.record, [baseCost.record, candCost.record], compareCtx);
    if (!costedVerdict.ok) {
      throw new Error(`Gauge costed check failed: ${costedVerdict.reason}`);
    }
  }

  return {
    schema: 'weave.gauge-comparison-bundle@1',
    script_id: scriptId,
    baseline_label: baseFirst.harness,
    candidate_label: candFirst.harness,
    baseline_trials: baselineReports.length,
    candidate_trials: candidateReports.length,
    quality_criteria: qualityCriteria,
    efficiency_criteria: efficiencyCriteria,
    caseset,
    baseline_quality: baselineQuality,
    candidate_quality: candidateQuality,
    quality_comparison: qualityComparison.record,
    baseline_efficiency: baselineEfficiency,
    candidate_efficiency: candidateEfficiency,
    efficiency_comparison: efficiencyComparison.record,
    baseline_cost: baseCost.record,
    candidate_cost: candCost.record,
    cost_summary: {
      baseline_total_usd: baseCost.totalUsd,
      baseline_subq_usd: baseCost.subqUsd,
      candidate_total_usd: candCost.totalUsd,
      candidate_subq_usd: candCost.subqUsd,
    },
  };
}

export function formatGaugeComparison(bundle: GaugeStatisticalComparison): string {
  const qBase = bundle.baseline_quality.measures[0]!;
  const qCand = bundle.candidate_quality.measures[0]!;
  const qDelta = bundle.quality_comparison.deltas[0]!;
  const eLatDelta = bundle.efficiency_comparison.deltas.find((d) => d.measure === 'step_elapsed_ms')!;
  const eCallDelta = bundle.efficiency_comparison.deltas.find((d) => d.measure === 'step_calls')!;
  const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
  const pctRange = (iv: readonly [number, number] | null) =>
    iv === null ? '[n/a]' : `[${(iv[0] * 100).toFixed(1)}%, ${(iv[1] * 100).toFixed(1)}%]`;
  const pp = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}pp`);
  const ms = (v: number | null) => (v === null ? 'n/a' : `${Math.round(v)}ms`);
  const msRange = (iv: readonly [number, number] | null) =>
    iv === null ? '[n/a]' : `[${Math.round(iv[0])}, ${Math.round(iv[1])}]`;
  const num = (v: number | null) => (v === null ? 'n/a' : v.toFixed(2));
  const numRange = (iv: readonly [number, number] | null) =>
    iv === null ? '[n/a]' : `[${iv[0].toFixed(2)}, ${iv[1].toFixed(2)}]`;
  return [
    `Gauge Statistical Comparison · script=${bundle.script_id}`,
    `Baseline:  ${bundle.baseline_label} (${bundle.baseline_trials} trial(s)) · est_usd=$${bundle.cost_summary.baseline_total_usd.toFixed(4)} (subq=$${bundle.cost_summary.baseline_subq_usd.toFixed(4)})`,
    `Candidate: ${bundle.candidate_label} (${bundle.candidate_trials} trial(s)) · est_usd=$${bundle.cost_summary.candidate_total_usd.toFixed(4)} (subq=$${bundle.cost_summary.candidate_subq_usd.toFixed(4)})`,
    `Quality (wilson@1): pass_rate base=${pct(qBase.value)} ${pctRange(qBase.interval)} vs cand=${pct(qCand.value)} ${pctRange(qCand.interval)} · delta=${pp(qDelta.delta)} ${pctRange(qDelta.interval)} · verdict=${bundle.quality_comparison.verdict}`,
    `Efficiency (bootstrap@1): step_elapsed_ms delta=${ms(eLatDelta.delta)} ${msRange(eLatDelta.interval)} · step_calls delta=${num(eCallDelta.delta)} ${numRange(eCallDelta.interval)} · verdict=${bundle.efficiency_comparison.verdict}`,
  ].join('\n');
}
