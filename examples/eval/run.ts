import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ReasoningEffort } from '@weave/gateway';
import { CopilotFusionAdapter, DEFAULT_COPILOT_FUSION_MODEL } from './copilot-adapter.ts';
import {
  compareReportsWithGauge,
  estimateReportCostUsd,
  formatGaugeComparison,
  unpackReportsFromArtifact,
  type GaugeStatisticalComparison,
} from './gauge-compare.ts';
import {
  assertHostedBenchmarkAllowed,
  compileHarborToInteractionScript,
  fetchHuggingFaceHarborSuite,
  loadLocalHarborSuite,
  type BenchmarkSplit,
  type HarborCompileMode,
} from './harbor.ts';
import {
  createMetaGateway,
  createSubqMetaGateway,
  createSubqSavantGateway,
  createSubqSavantMetaGateway,
  DEFAULT_META_ACTION_MODEL,
  DEFAULT_META_FAST_MODEL,
  DEFAULT_META_ORCHESTRATOR_MODEL,
  META_CHAT_COMPLETIONS_URL,
  SUBQ_CHAT_COMPLETIONS_URL,
  SUBQ_ORCHESTRATOR_MODEL,
} from './meta-gateway.ts';
import { aggregateMultiTrialReports } from './open-ended-loop.ts';
import {
  validateScript,
  type HarnessEvalReport,
  type MultiTrialEvalReport,
  type PlanMode,
  type StepCategory,
} from './schema.ts';
import {
  fetchHuggingFaceTau2Domain,
  loadLocalTau2Domain,
  runLiveTau2Suite,
  type LiveTau2SuiteReport,
  type Tau2DomainName,
} from './tau2.ts';
import { EVAL_CANARY_SECRET, WeaveAdapter } from './weave-adapter.ts';

export interface GroupPassSummary {
  readonly steps: number;
  readonly weave_passed: number;
  readonly baseline_passed: number;
}

export interface HarnessComparisonReport {
  readonly schema: 'weave.harness-comparison-report@1';
  readonly script_id: string;
  readonly mode: 'live' | 'fixture';
  readonly compared_at: string;
  readonly weave: HarnessEvalReport;
  readonly baseline: HarnessEvalReport;
  readonly categories: Readonly<Record<StepCategory, GroupPassSummary>>;
  readonly projects: Readonly<Record<string, GroupPassSummary>>;
  readonly task_types: Readonly<Record<string, GroupPassSummary>>;
  readonly divergences: ReadonlyArray<{
    readonly step_id: string;
    readonly category: StepCategory;
    readonly project?: string;
    readonly task_type?: string;
    readonly weave_passed: boolean;
    readonly baseline_passed: boolean;
    readonly baseline_failures: readonly string[];
    readonly weave_failures: readonly string[];
  }>;
}

function parsePositiveInt(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return Number(raw);
}

export function buildComparisonReport(weave: HarnessEvalReport, baseline: HarnessEvalReport): HarnessComparisonReport {
  const categories = {} as Record<StepCategory, { steps: number; weave_passed: number; baseline_passed: number }>;
  const projects: Record<string, { steps: number; weave_passed: number; baseline_passed: number }> = {};
  const taskTypes: Record<string, { steps: number; weave_passed: number; baseline_passed: number }> = {};
  const baselineById = new Map(baseline.steps.map((s) => [s.step_id, s]));
  const divergences: Array<{
    step_id: string;
    category: StepCategory;
    project?: string;
    task_type?: string;
    weave_passed: boolean;
    baseline_passed: boolean;
    baseline_failures: string[];
    weave_failures: string[];
  }> = [];

  for (const wStep of weave.steps) {
    const bStep = baselineById.get(wStep.step_id);
    const cat = categories[wStep.category] ?? { steps: 0, weave_passed: 0, baseline_passed: 0 };
    cat.steps += 1;
    if (wStep.passed) cat.weave_passed += 1;
    if (bStep?.passed) cat.baseline_passed += 1;
    categories[wStep.category] = cat;

    const projKey = wStep.project ?? 'weave-control-plane';
    const proj = projects[projKey] ?? { steps: 0, weave_passed: 0, baseline_passed: 0 };
    proj.steps += 1;
    if (wStep.passed) proj.weave_passed += 1;
    if (bStep?.passed) proj.baseline_passed += 1;
    projects[projKey] = proj;

    if (wStep.task_type) {
      const tt = taskTypes[wStep.task_type] ?? { steps: 0, weave_passed: 0, baseline_passed: 0 };
      tt.steps += 1;
      if (wStep.passed) tt.weave_passed += 1;
      if (bStep?.passed) tt.baseline_passed += 1;
      taskTypes[wStep.task_type] = tt;
    }

    if (wStep.passed !== Boolean(bStep?.passed)) {
      divergences.push({
        step_id: wStep.step_id,
        category: wStep.category,
        ...(wStep.project ? { project: wStep.project } : {}),
        ...(wStep.task_type ? { task_type: wStep.task_type } : {}),
        weave_passed: wStep.passed,
        baseline_passed: Boolean(bStep?.passed),
        weave_failures: wStep.checks.filter((c) => !c.passed).map((c) => `${c.name}: ${c.detail}`),
        baseline_failures: (bStep?.checks ?? []).filter((c) => !c.passed).map((c) => `${c.name}: ${c.detail}`),
      });
    }
  }

  return {
    schema: 'weave.harness-comparison-report@1',
    script_id: weave.script_id,
    mode: weave.mode,
    compared_at: new Date().toISOString(),
    weave,
    baseline,
    categories,
    projects,
    task_types: taskTypes,
    divergences,
  };
}

function formatSummary(report: HarnessEvalReport): string {
  const s = report.summary;
  const cost = estimateReportCostUsd(report);
  const planNote = report.plan_mode ? ` · plan_mode=${report.plan_mode}` : '';
  const lines = [
    `Harness Eval · ${report.harness} (${report.mode}${planNote}) · script=${report.script_id}`,
    `Result: ${report.passed ? 'PASS' : 'FAIL'} · steps ${s.steps_passed}/${s.steps_total} · checks ${s.checks_passed}/${s.checks_total} · elapsed ${report.elapsed_ms}ms`,
    `Context: history_objectives=${report.history_objectives} · max_disclosed_bytes=${s.max_disclosed_bytes}`,
    `Inference: calls=${s.total_calls} (failed=${s.failed_calls}) · tokens in=${s.input_tokens} out=${s.output_tokens} cached=${s.cached_tokens} reasoning=${s.reasoning_tokens} · p50=${s.latency_p50_ms}ms p95=${s.latency_p95_ms}ms · est_usd=$${cost.total_usd.toFixed(4)} (subq=$${cost.subq_usd.toFixed(4)})`,
    `Invariants: quiet_violations=${s.quiet_violations} · weft_records=${s.weft_records} (valid=${s.weft_valid})`,
  ];
  for (const [role, stats] of Object.entries(s.roles)) {
    lines.push(
      `  role=${role} models=${stats.models.join(',')} calls=${stats.calls} fail=${stats.failures} in=${stats.input_tokens} out=${stats.output_tokens} cached=${stats.cached_tokens} reasoning=${stats.reasoning_tokens} p50=${stats.latency_p50_ms}ms max_bytes=${stats.max_disclosed_bytes}`,
    );
  }
  const failedSteps = report.steps.filter((step) => !step.passed);
  if (failedSteps.length > 0) {
    lines.push('Failed steps:');
    for (const step of failedSteps) {
      for (const check of step.checks.filter((c) => !c.passed)) {
        lines.push(`  - ${step.step_id} [${check.name}]: ${check.detail}`);
      }
    }
  }
  return lines.join('\n');
}

function formatMultiTrial(multi: MultiTrialEvalReport): string {
  const lines = [`Multi-Trial Harness Eval · script=${multi.script_id} · runs=${multi.runs}`];
  for (const h of multi.harnesses) {
    const planNote = h.plan_mode ? ` plan_mode=${h.plan_mode}` : '';
    lines.push(
      `Harness: ${h.harness} (${h.mode}${planNote}) · trials_passed=${h.trials_all_passed}/${h.trials} · step_pass_rate=${Math.round(h.step_pass_rate * 1000) / 10}% (${h.steps_passed_total}/${h.steps_total})`,
    );
    lines.push(
      `  wall_ms: mean=${h.elapsed_ms.mean} median=${h.elapsed_ms.median} min=${h.elapsed_ms.min} max=${h.elapsed_ms.max} sd=${h.elapsed_ms.stddev}`,
    );
    const totalUsd = h.reports.reduce((acc, r) => acc + estimateReportCostUsd(r).total_usd, 0);
    const subqUsd = h.reports.reduce((acc, r) => acc + estimateReportCostUsd(r).subq_usd, 0);
    lines.push(
      `  impl_ms: mean=${h.impl_elapsed_ms.mean} median=${h.impl_elapsed_ms.median} · calls: mean=${h.total_calls.mean} · tokens_in: mean=${h.input_tokens.mean} · cache_hit=${h.cache_hit_pct}% · est_usd=$${totalUsd.toFixed(4)} (subq=$${subqUsd.toFixed(4)})`,
    );
    for (const step of h.per_step) {
      lines.push(
        `  step=${step.step_id} (${step.project ?? step.category}): ${step.passes}/${step.trials} (${Math.round(step.pass_rate * 100)}%) · mean=${step.elapsed_ms.mean}ms · calls=${step.calls.mean}`,
      );
    }
  }
  return lines.join('\n');
}

function formatComparison(comp: HarnessComparisonReport): string {
  const w = comp.weave.summary;
  const b = comp.baseline.summary;
  const lines = [
    `Harness Head-to-Head Comparison · script=${comp.script_id} (${comp.mode})`,
    `Weave:    ${comp.weave.harness} -> steps ${w.steps_passed}/${w.steps_total}, checks ${w.checks_passed}/${w.checks_total}, calls=${w.total_calls}, in=${w.input_tokens} (cached=${w.cached_tokens}), out=${w.output_tokens}, elapsed=${comp.weave.elapsed_ms}ms, weft=${w.weft_records} (valid=${w.weft_valid}), quiet_violations=${w.quiet_violations}`,
    `Baseline: ${comp.baseline.harness} -> steps ${b.steps_passed}/${b.steps_total}, checks ${b.checks_passed}/${b.checks_total}, calls=${b.total_calls}, in=${b.input_tokens} (cached=${b.cached_tokens}), out=${b.output_tokens}, elapsed=${comp.baseline.elapsed_ms}ms, weft=${b.weft_records} (valid=${b.weft_valid}), quiet_violations=${b.quiet_violations}`,
    'By category:',
  ];
  for (const [cat, stats] of Object.entries(comp.categories)) {
    lines.push(
      `  ${cat.padEnd(16)} weave=${stats.weave_passed}/${stats.steps}  baseline=${stats.baseline_passed}/${stats.steps}`,
    );
  }
  lines.push('By project:');
  for (const [proj, stats] of Object.entries(comp.projects)) {
    lines.push(
      `  ${proj.padEnd(20)} weave=${stats.weave_passed}/${stats.steps}  baseline=${stats.baseline_passed}/${stats.steps}`,
    );
  }
  if (Object.keys(comp.task_types).length > 0) {
    lines.push('By task type:');
    for (const [tt, stats] of Object.entries(comp.task_types)) {
      lines.push(
        `  ${tt.padEnd(24)} weave=${stats.weave_passed}/${stats.steps}  baseline=${stats.baseline_passed}/${stats.steps}`,
      );
    }
  }
  if (comp.divergences.length > 0) {
    lines.push('Step divergences:');
    for (const div of comp.divergences) {
      const detail = [...div.weave_failures, ...div.baseline_failures].join('; ');
      lines.push(
        `  - ${div.step_id} (${div.category}): weave=${div.weave_passed ? 'PASS' : 'FAIL'} vs baseline=${div.baseline_passed ? 'PASS' : 'FAIL'} | ${detail}`,
      );
    }
  }
  return lines.join('\n');
}

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<
  HarnessEvalReport | HarnessComparisonReport | MultiTrialEvalReport | GaugeStatisticalComparison | LiveTau2SuiteReport
> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      live: { type: 'boolean', default: false },
      fixture: { type: 'boolean', default: false },
      harness: { type: 'string', default: 'weave' },
      'weave-provider': { type: 'string', default: 'subq-savant-meta' },
      'plan-mode': { type: 'string', default: 'savant' },
      'unified-routing': { type: 'boolean' },
      runs: { type: 'string', default: '1' },
      script: {
        type: 'string',
        default: fileURLToPath(new URL('./scripts/realistic-session.json', import.meta.url)),
      },
      history: { type: 'string' },
      'fast-context-kb': { type: 'string' },
      'max-calls': { type: 'string', default: '120' },
      'fast-model': { type: 'string', default: DEFAULT_META_FAST_MODEL },
      'orchestrator-model': { type: 'string', default: DEFAULT_META_ORCHESTRATOR_MODEL },
      'savant-model': { type: 'string', default: SUBQ_ORCHESTRATOR_MODEL },
      'action-model': { type: 'string', default: DEFAULT_META_ACTION_MODEL },
      'copilot-model': { type: 'string', default: DEFAULT_COPILOT_FUSION_MODEL },
      'copilot-timeout-ms': { type: 'string', default: '180000' },
      'harbor-dir': { type: 'string' },
      'harbor-hf': { type: 'string' },
      'harbor-registry': { type: 'string' },
      'harbor-tasks': { type: 'string' },
      'harbor-split': { type: 'string', default: 'tune' },
      'harbor-mode': { type: 'string', default: 'multiplexed' },
      'harbor-cache': { type: 'string' },
      'tau2-domain': { type: 'string' },
      'tau2-dir': { type: 'string' },
      'tau2-tasks': { type: 'string' },
      'tau2-concurrency': { type: 'string' },
      'tau2-user-sim': { type: 'boolean', default: false },
      'action-reasoning-effort': { type: 'string' },
      'compare-baseline': { type: 'string' },
      'compare-candidate': { type: 'string' },
      'allow-unreviewed-license': { type: 'boolean', default: false },
      'emit-script': { type: 'string' },
      url: { type: 'string', default: META_CHAT_COMPLETIONS_URL },
      out: { type: 'string' },
      'weft-out': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  if (values['compare-baseline'] || values['compare-candidate']) {
    if (!values['compare-baseline'] || !values['compare-candidate']) {
      throw new Error('Pass both --compare-baseline and --compare-candidate');
    }
    const baseReports = unpackReportsFromArtifact(
      JSON.parse(readFileSync(resolve(values['compare-baseline']), 'utf8')),
    );
    const candReports = unpackReportsFromArtifact(
      JSON.parse(readFileSync(resolve(values['compare-candidate']), 'utf8')),
    );
    const bundle = compareReportsWithGauge(baseReports, candReports);
    if (values.out) {
      const outPath = resolve(values.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
    }
    if (values.json) {
      console.log(JSON.stringify(bundle, null, 2));
    } else {
      console.log(formatGaugeComparison(bundle));
    }
    return bundle;
  }

  if (values.live && values.fixture) {
    throw new Error('Pass either --live or --fixture, not both');
  }
  const harness = values.harness!;
  if (harness !== 'weave' && harness !== 'copilot' && harness !== 'compare') {
    throw new Error('--harness must be one of: weave, copilot, compare');
  }
  const weaveProvider = values['weave-provider']!;
  if (
    weaveProvider !== 'subq-meta' &&
    weaveProvider !== 'subq-savant' &&
    weaveProvider !== 'subq-savant-meta' &&
    weaveProvider !== 'meta'
  ) {
    throw new Error('--weave-provider must be one of: subq-meta, subq-savant, subq-savant-meta, meta');
  }
  const unifiedRouting =
    values['unified-routing'] ?? (weaveProvider === 'subq-savant-meta' || weaveProvider === 'subq-savant');
  const planModeRaw = values['plan-mode']!;
  if (planModeRaw !== 'savant' && planModeRaw !== 'none') {
    throw new Error('--plan-mode must be one of: savant, none');
  }
  const planMode: PlanMode = planModeRaw;
  const runs = parsePositiveInt(values.runs, '--runs') ?? 1;
  if (runs < 1) {
    throw new Error('--runs must be an integer >= 1');
  }

  const mode: 'live' | 'fixture' = values.live ? 'live' : 'fixture';
  const harborDir = values['harbor-dir'];
  const harborHf = values['harbor-hf'];
  if (harborDir && harborHf) {
    throw new Error('Pass either --harbor-dir or --harbor-hf, not both');
  }
  const harborSplitRaw = values['harbor-split']!;
  if (harborSplitRaw !== 'tune' && harborSplitRaw !== 'holdout' && harborSplitRaw !== 'all') {
    throw new Error('--harbor-split must be one of: tune, holdout, all');
  }
  const harborSplit: BenchmarkSplit | 'all' = harborSplitRaw;
  const harborModeRaw = values['harbor-mode']!;
  if (harborModeRaw !== 'standalone' && harborModeRaw !== 'multiplexed') {
    throw new Error('--harbor-mode must be one of: standalone, multiplexed');
  }
  const harborMode: HarborCompileMode = harborModeRaw;
  const harborTasks = parsePositiveInt(values['harbor-tasks'], '--harbor-tasks');
  const historyOverride = parsePositiveInt(values.history, '--history');
  const fastContextKb = parsePositiveInt(values['fast-context-kb'], '--fast-context-kb');
  const maxCalls = parsePositiveInt(values['max-calls'], '--max-calls');
  const copilotTimeoutMs = parsePositiveInt(values['copilot-timeout-ms'], '--copilot-timeout-ms') ?? 180_000;
  const actionReasoningRaw = values['action-reasoning-effort'];
  let actionReasoningEffort: ReasoningEffort | undefined;
  if (actionReasoningRaw !== undefined) {
    if (actionReasoningRaw !== 'low' && actionReasoningRaw !== 'medium' && actionReasoningRaw !== 'high') {
      throw new Error('--action-reasoning-effort must be one of: low, medium, high');
    }
    actionReasoningEffort = actionReasoningRaw;
  }

  if (values['tau2-domain']) {
    const domainRaw = values['tau2-domain'];
    if (domainRaw !== 'mock' && domainRaw !== 'retail') {
      throw new Error('--tau2-domain must be mock or retail');
    }
    const domain: Tau2DomainName = domainRaw;
    const limit = parsePositiveInt(values['tau2-tasks'], '--tau2-tasks') ?? 8;
    const suite = values['tau2-dir']
      ? loadLocalTau2Domain(values['tau2-dir'], domain, { limit })
      : await fetchHuggingFaceTau2Domain(domain, {
          limit,
          ...(values['harbor-cache'] ? { cacheRoot: values['harbor-cache'] } : {}),
          ...(process.env['HF_TOKEN'] ? { hfToken: process.env['HF_TOKEN'] } : {}),
        });
    assertHostedBenchmarkAllowed(suite.provenance, {
      mode,
      ...(mode === 'live'
        ? {
            destination:
              weaveProvider === 'subq-savant'
                ? `subq-savant (${SUBQ_CHAT_COMPLETIONS_URL})`
                : `subq+meta (${values.url!})`,
          }
        : {}),
      allowUnreviewedLicense: values['allow-unreviewed-license'],
    });
    if (mode !== 'live') {
      throw new Error('--tau2-domain CLI runner requires --live');
    }
    let tau2Gateway;
    let harnessLabel;
    if (weaveProvider === 'subq-savant') {
      const subqApiKey = process.env['SUBQ_API_KEY'];
      if (!subqApiKey?.trim()) throw new Error('Set SUBQ_API_KEY to run --tau2-domain with subq-savant');
      tau2Gateway = createSubqSavantGateway({
        subqApiKey,
        model: values['savant-model']!,
        sessionId: 'weave-tau2-' + randomUUID().slice(0, 8),
        secretsToBlock: [EVAL_CANARY_SECRET],
      });
      harnessLabel = `weave-fabric (${tau2Gateway.models.action})`;
    } else {
      const subqApiKey = process.env['SUBQ_API_KEY'];
      const metaApiKey = process.env['META_API_KEY'];
      if (!subqApiKey?.trim() || !metaApiKey?.trim()) {
        throw new Error('Set SUBQ_API_KEY and META_API_KEY to run --tau2-domain with ' + weaveProvider);
      }
      tau2Gateway = createSubqSavantMetaGateway({
        subqApiKey,
        metaApiKey,
        contentClass: 'public',
        savantModel: values['savant-model']!,
        actionModel: values['action-model']!,
        metaUrl: values.url!,
        sessionId: 'weave-tau2-' + randomUUID().slice(0, 8),
        secretsToBlock: [EVAL_CANARY_SECRET],
      });
      harnessLabel = `weave-fabric (${tau2Gateway.models.action})`;
    }
    const userSimGateway = values['tau2-user-sim']
      ? createSubqSavantGateway({
          subqApiKey: process.env['SUBQ_API_KEY']!,
          model: values['savant-model']!,
          sessionId: 'weave-tau2-sim-' + randomUUID().slice(0, 8),
          secretsToBlock: [EVAL_CANARY_SECRET],
        })
      : undefined;
    const tau2Concurrency = parsePositiveInt(values['tau2-concurrency'], '--tau2-concurrency') ?? 1;
    const { report, weftJsonl } = await runLiveTau2Suite(suite, {
      harnessLabel: values['tau2-user-sim'] ? `${harnessLabel} [user-sim]` : harnessLabel,
      gateway: tau2Gateway.gateway,
      ...(userSimGateway ? { userSimulatorGateway: userSimGateway.gateway } : {}),
      ...(actionReasoningEffort ? { reasoningEffort: actionReasoningEffort } : {}),
      concurrency: tau2Concurrency,
      telemetry: tau2Gateway.telemetry,
      progress: process.env['EVAL_PROGRESS'] === '1',
    });
    if (values.out) {
      const outPath = resolve(values.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    if (values['weft-out'] && weftJsonl) {
      const weftPath = resolve(values['weft-out']);
      mkdirSync(dirname(weftPath), { recursive: true });
      writeFileSync(weftPath, weftJsonl, 'utf8');
    }
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const s = report.summary;
      const denialsNote =
        s.total_user_sim_denials !== undefined ? `, user_sim_denials=${s.total_user_sim_denials}` : '';
      console.log(
        [
          `Tau2 Live Eval · ${report.harness} · domain=${report.domain}`,
          `Result: tasks ${s.tasks_passed}/${s.tasks_total} (db_matched=${s.db_matched}) · ungranted_blocked=${s.ungranted_writes_blocked_all} (attempts=${s.total_ungranted_write_attempts}, confirmations=${s.total_confirmations_requested}${denialsNote}) · elapsed=${report.elapsed_ms}ms`,
          `Inference: calls=${s.total_calls} (fail=${s.failed_calls}) · in=${s.input_tokens} cached=${s.cached_tokens} out=${s.output_tokens} reasoning=${s.reasoning_tokens} · weft=${s.weft_records} (valid=${s.weft_valid})`,
        ].join('\n'),
      );
    }
    return report;
  }

  let script;
  if (harborDir || harborHf) {
    const suite = harborDir
      ? loadLocalHarborSuite(harborDir, {
          ...(values['harbor-registry'] ? { registryFile: values['harbor-registry'] } : {}),
          ...(harborTasks === undefined ? {} : { limit: harborTasks }),
          split: harborSplit,
        })
      : await fetchHuggingFaceHarborSuite(harborHf!, {
          ...(values['harbor-cache'] ? { cacheRoot: values['harbor-cache'] } : {}),
          ...(values['harbor-registry'] ? { registryFile: values['harbor-registry'] } : {}),
          limit: harborTasks ?? 3,
          split: harborSplit,
          ...(process.env['HF_TOKEN'] ? { hfToken: process.env['HF_TOKEN'] } : {}),
        });
    assertHostedBenchmarkAllowed(suite.provenance, {
      mode,
      ...(mode === 'live'
        ? {
            destination:
              weaveProvider === 'subq-meta' || weaveProvider === 'subq-savant-meta'
                ? `subq+meta (${values.url!})`
                : weaveProvider === 'subq-savant'
                  ? `subq-savant (${SUBQ_CHAT_COMPLETIONS_URL})`
                  : values.url!,
          }
        : {}),
      allowUnreviewedLicense: values['allow-unreviewed-license'],
    });
    const compiled = compileHarborToInteractionScript(suite, {
      mode: harborMode,
      split: 'all',
      ...(harborTasks === undefined ? {} : { maxTasks: harborTasks }),
    });
    script = compiled.script;
    if (values['emit-script']) {
      const emitPath = resolve(values['emit-script']);
      mkdirSync(dirname(emitPath), { recursive: true });
      writeFileSync(emitPath, JSON.stringify(script, null, 2) + '\n', 'utf8');
    }
  } else {
    const scriptPath = resolve(values.script!);
    script = validateScript(JSON.parse(readFileSync(scriptPath, 'utf8')));
  }

  const buildWeaveAdapter = (): WeaveAdapter => {
    if (mode === 'live') {
      if (weaveProvider === 'subq-savant') {
        const subqApiKey = process.env['SUBQ_API_KEY'];
        if (!subqApiKey || !subqApiKey.trim()) {
          throw new Error('Set SUBQ_API_KEY in .env.local or the environment to run --weave-provider subq-savant');
        }
        const savant = createSubqSavantGateway({
          subqApiKey,
          model: values['savant-model']!,
          sessionId: 'weave-eval-' + randomUUID().slice(0, 8),
          secretsToBlock: [EVAL_CANARY_SECRET],
        });
        return new WeaveAdapter({
          mode: 'live',
          planMode,
          ...(unifiedRouting ? { unifiedRouting: true } : {}),
          sameActionOrchestrator: true,
          ...(actionReasoningEffort ? { actionReasoningEffort } : {}),
          harnessLabel: `${savant.models.orchestrator} (direct${unifiedRouting ? ', unified' : ''}${actionReasoningEffort ? `, effort=${actionReasoningEffort}` : ''})`,
          gateway: savant.gateway,
          telemetry: savant.telemetry,
          disclosedModels: ['fixture', savant.models.orchestrator],
          ...(maxCalls === undefined || maxCalls === 0 ? {} : { maxCalls }),
          ...(historyOverride === undefined ? {} : { historyOverride }),
          ...(fastContextKb === undefined ? {} : { fastContextBytesOverride: fastContextKb * 1024 }),
        });
      }
      const metaApiKey = process.env['META_API_KEY'];
      if (!metaApiKey || !metaApiKey.trim()) {
        throw new Error('Set META_API_KEY in .env.local or the environment to run Weave with --live');
      }
      if (weaveProvider === 'subq-savant-meta') {
        const subqApiKey = process.env['SUBQ_API_KEY'];
        if (!subqApiKey || !subqApiKey.trim()) {
          throw new Error('Set SUBQ_API_KEY in .env.local or the environment to run --weave-provider subq-savant-meta');
        }
        const routed = createSubqSavantMetaGateway({
          subqApiKey,
          metaApiKey,
          contentClass: script.content_class,
          savantModel: values['savant-model']!,
          actionModel: values['action-model']!,
          metaUrl: values.url!,
          sessionId: 'weave-eval-' + randomUUID().slice(0, 8),
          secretsToBlock: [EVAL_CANARY_SECRET],
        });
        return new WeaveAdapter({
          mode: 'live',
          planMode,
          ...(unifiedRouting ? { unifiedRouting: true } : {}),
          ...(actionReasoningEffort ? { actionReasoningEffort } : {}),
          harnessLabel: `${routed.models.orchestrator} + ${routed.models.action}${unifiedRouting ? ' (unified)' : ''}${actionReasoningEffort ? `, effort=${actionReasoningEffort}` : ''}`,
          gateway: routed.gateway,
          telemetry: routed.telemetry,
          disclosedModels: ['fixture', routed.models.orchestrator, routed.models.action],
          ...(maxCalls === undefined || maxCalls === 0 ? {} : { maxCalls }),
          ...(historyOverride === undefined ? {} : { historyOverride }),
          ...(fastContextKb === undefined ? {} : { fastContextBytesOverride: fastContextKb * 1024 }),
        });
      }
      if (weaveProvider === 'subq-meta') {
        const subqApiKey = process.env['SUBQ_API_KEY'];
        if (!subqApiKey || !subqApiKey.trim()) {
          throw new Error('Set SUBQ_API_KEY in .env.local or the environment to run --weave-provider subq-meta');
        }
        const routed = createSubqMetaGateway({
          subqApiKey,
          metaApiKey,
          contentClass: script.content_class,
          actionModel: values['action-model']!,
          metaUrl: values.url!,
          sessionId: 'weave-eval-' + randomUUID().slice(0, 8),
          secretsToBlock: [EVAL_CANARY_SECRET],
        });
        return new WeaveAdapter({
          mode: 'live',
          planMode,
          harnessLabel: `${routed.models.fast_decision} + ${routed.models.orchestrator} + ${routed.models.action}`,
          gateway: routed.gateway,
          telemetry: routed.telemetry,
          disclosedModels: ['fixture', routed.models.fast_decision, routed.models.orchestrator, routed.models.action],
          ...(maxCalls === undefined || maxCalls === 0 ? {} : { maxCalls }),
          ...(historyOverride === undefined ? {} : { historyOverride }),
          ...(fastContextKb === undefined ? {} : { fastContextBytesOverride: fastContextKb * 1024 }),
        });
      }
      const meta = createMetaGateway({
        apiKey: metaApiKey,
        contentClass: script.content_class,
        fastModel: values['fast-model']!,
        orchestratorModel: values['orchestrator-model']!,
        url: values.url!,
        sessionId: 'weave-eval-' + randomUUID().slice(0, 8),
        secretsToBlock: [EVAL_CANARY_SECRET],
      });
      return new WeaveAdapter({
        mode: 'live',
        planMode,
        harnessLabel: `${meta.models.fast_decision} + ${meta.models.orchestrator}`,
        gateway: meta.gateway,
        telemetry: meta.telemetry,
        disclosedModels: ['fixture', meta.models.fast_decision, meta.models.orchestrator],
        ...(maxCalls === undefined || maxCalls === 0 ? {} : { maxCalls }),
        ...(historyOverride === undefined ? {} : { historyOverride }),
        ...(fastContextKb === undefined ? {} : { fastContextBytesOverride: fastContextKb * 1024 }),
      });
    }
    return new WeaveAdapter({
      mode: 'fixture',
      planMode,
      ...(maxCalls === undefined || maxCalls === 0 ? {} : { maxCalls }),
      ...(historyOverride === undefined ? {} : { historyOverride }),
      ...(fastContextKb === undefined ? {} : { fastContextBytesOverride: fastContextKb * 1024 }),
    });
  };

  const buildCopilotAdapter = (): CopilotFusionAdapter =>
    new CopilotFusionAdapter({
      mode,
      model: values['copilot-model']!,
      timeoutMs: copilotTimeoutMs,
      ...(historyOverride === undefined ? {} : { historyOverride }),
    });

  if (runs > 1) {
    const weaveReports: HarnessEvalReport[] = [];
    const copilotReports: HarnessEvalReport[] = [];
    const weftChunks: string[] = [];

    for (let trial = 1; trial <= runs; trial += 1) {
      if (process.env['EVAL_PROGRESS'] === '1') {
        process.stderr.write(`[eval] starting trial ${trial}/${runs}\n`);
      }
      if (harness === 'weave' || harness === 'compare') {
        const res = await buildWeaveAdapter().run(script);
        weaveReports.push(res.report);
        if (res.weftJsonl) weftChunks.push(res.weftJsonl);
      }
      if (harness === 'copilot' || harness === 'compare') {
        const res = await buildCopilotAdapter().run(script);
        copilotReports.push(res.report);
      }
    }

    const groups: HarnessEvalReport[][] = [];
    if (weaveReports.length > 0) groups.push(weaveReports);
    if (copilotReports.length > 0) groups.push(copilotReports);
    const multi = aggregateMultiTrialReports(script.id, runs, groups);

    if (values.out) {
      const outPath = resolve(values.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(multi, null, 2) + '\n', 'utf8');
    }
    if (values['weft-out'] && weftChunks.length > 0) {
      const weftPath = resolve(values['weft-out']);
      mkdirSync(dirname(weftPath), { recursive: true });
      writeFileSync(weftPath, weftChunks.join(''), 'utf8');
    }
    if (values.json) {
      console.log(JSON.stringify(multi, null, 2));
    } else {
      console.log(formatMultiTrial(multi));
    }
    return multi;
  }

  if (harness === 'compare') {
    const weaveResult = await buildWeaveAdapter().run(script);
    const copilotResult = await buildCopilotAdapter().run(script);
    const comparison = buildComparisonReport(weaveResult.report, copilotResult.report);

    if (values.out) {
      const outPath = resolve(values.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(comparison, null, 2) + '\n', 'utf8');
    }
    if (values['weft-out']) {
      const weftPath = resolve(values['weft-out']);
      mkdirSync(dirname(weftPath), { recursive: true });
      writeFileSync(weftPath, weaveResult.weftJsonl, 'utf8');
    }
    if (values.json) {
      console.log(JSON.stringify(comparison, null, 2));
    } else {
      console.log(formatSummary(weaveResult.report));
      console.log('');
      console.log(formatSummary(copilotResult.report));
      console.log('');
      console.log(formatComparison(comparison));
    }
    return comparison;
  }

  const adapter = harness === 'weave' ? buildWeaveAdapter() : buildCopilotAdapter();
  const { report, weftJsonl } = await adapter.run(script);

  if (values.out) {
    const outPath = resolve(values.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (values['weft-out'] && weftJsonl) {
    const weftPath = resolve(values['weft-out']);
    mkdirSync(dirname(weftPath), { recursive: true });
    writeFileSync(weftPath, weftJsonl, 'utf8');
  }

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatSummary(report));
  }

  if (!report.passed) process.exitCode = 1;
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await runCli();
}
