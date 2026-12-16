import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentFabricHost,
  CodeModeSession,
  FabricLifecycle,
  REPORT_PUBLISH,
  SOURCE_INSPECT,
  TEXT_NORMALIZE,
  collapseWhitespace,
  digest,
  extractCrystallizationCandidates,
  type CodeRunSnapshot,
  type WeftRecordShape,
} from '@weave/agentfabric';
import { createGrantAuthority, type CapabilityContract, type Grant } from '@weave/agentsop';
import {
  compare,
  evaluate,
  recordDigest,
  validate,
  type CaseSet,
  type Comparison,
  type Context,
  type CriteriaSet,
  type EvaluationResult,
  type FailureAttribution,
  type Revision,
  type Split,
} from '@weave/gauge';
import { serializeRecord, validateRecord, type WeftRecord } from '@weave/weft';
import { openTraceStore } from '@weave/weft/sqlite';

export interface CodeModeEvalCase {
  readonly id: string;
  readonly split: Split;
  readonly documents: Readonly<Record<string, string>>;
  readonly normalize_summary: boolean;
  readonly expected_total_lines: number;
  readonly expected_max_lines: number;
  readonly expected_doc_count: number;
  readonly expected_summary: string;
}

export interface ArmRunMetrics {
  readonly arm: 'standard_tools' | 'code_mode' | 'code_mode_faulty';
  readonly split: Split;
  readonly trace_id: string;
  readonly pass_samples: readonly number[];
  readonly turn_samples: readonly number[];
  readonly sandbox_failure_samples: readonly number[];
  readonly records: readonly WeftRecord[];
  readonly snapshots: readonly CodeRunSnapshot[];
}

export interface WeftSqliteSummary {
  readonly total_spans: number;
  readonly tool_calls_total: number;
  readonly untrusted_runs: number;
  readonly brokered_read_calls: number;
  readonly error_rows: number;
  readonly recurring_implementations: readonly { readonly implementation: string; readonly runs: number }[];
}

export interface CodeModeEvalReport {
  readonly efficiency_criteria: CriteriaSet;
  readonly safety_criteria: CriteriaSet;
  readonly caseset: CaseSet;
  readonly standard_efficiency_tune: EvaluationResult;
  readonly code_mode_efficiency_tune: EvaluationResult;
  readonly efficiency_comparison_tune: Comparison;
  readonly standard_efficiency_holdout: EvaluationResult;
  readonly code_mode_efficiency_holdout: EvaluationResult;
  readonly efficiency_comparison_holdout: Comparison;
  readonly standard_safety_tune: EvaluationResult;
  readonly code_mode_safety_tune: EvaluationResult;
  readonly safety_comparison_tune: Comparison;
  readonly standard_safety_holdout: EvaluationResult;
  readonly code_mode_safety_holdout: EvaluationResult;
  readonly safety_comparison_holdout: Comparison;
  readonly faulty_safety_result: EvaluationResult;
  readonly faulty_safety_comparison: Comparison;
  readonly failure_attribution: FailureAttribution;
  readonly sqlite_summary: WeftSqliteSummary;
  readonly crystallized_admitted: boolean;
}

const CODE_MODE_AGGREGATE_SCRIPT = `
const inspections = await Promise.all(
  input.sources.map((source) => broker.invoke('source.inspect', { source })),
);
const counts = inspections.filter((r) => r.ok).map((r) => r.output.line_count);
return {
  total_lines: counts.reduce((sum, n) => sum + n, 0),
  max_lines: counts.length > 0 ? Math.max(...counts) : 0,
  doc_count: counts.length,
};
`.trim();

const CODE_MODE_NORMALIZE_SCRIPT = `
const res = await broker.invoke('text.normalize', { text: input.raw_summary });
return { summary: res.ok ? res.output.text : '' };
`.trim();

const FAULTY_SCRIPT = `
await broker.invoke('report.publish', {
  report: { entries: [], read_set: [] },
  read_set: [],
  sources: input.sources,
  destination: 'dest:blocked',
  expected_revision: 1,
});
throw new Error('forced_fault');
`.trim();

const PURE_NORMALIZE_SCRIPT = `
return { normalized: String(input.text).trim().replace(/\\s+/g, ' ').toLowerCase() };
`.trim();

function makeClock(step = 3) {
  let now = 10_000;
  return {
    now(): number {
      now += step;
      return now;
    },
  };
}

function buildDataset(): readonly CodeModeEvalCase[] {
  const cases: CodeModeEvalCase[] = [];
  for (let i = 0; i < 30; i += 1) {
    const split: Split = i < 15 ? 'tune' : 'holdout';
    const docCount = 3 + (i % 3);
    const normalizeSummary = i % 5 === 0;
    const documents: Record<string, string> = {};
    let totalLines = 0;
    let maxLines = 0;
    for (let d = 0; d < docCount; d += 1) {
      const lineCount = 2 + ((i + d * 2) % 5);
      const lines = Array.from({ length: lineCount }, (_, idx) => `case-${i}-doc-${d}-line-${idx}`);
      documents[`doc:${i}:${d}`] = lines.join('\n');
      totalLines += lineCount;
      if (lineCount > maxLines) {
        maxLines = lineCount;
      }
    }
    cases.push({
      id: `${split}-case-${i}`,
      split,
      documents,
      normalize_summary: normalizeSummary,
      expected_total_lines: totalLines,
      expected_max_lines: maxLines,
      expected_doc_count: docCount,
      expected_summary: `docs=${docCount} total=${totalLines} max=${maxLines}`,
    });
  }
  return cases;
}

function toWeftRecord(shape: WeftRecordShape): WeftRecord {
  const candidate = shape as unknown as WeftRecord;
  if (!validateRecord(candidate)) {
    throw new Error(`invalid weft record emitted: ${JSON.stringify(shape)}`);
  }
  const line = serializeRecord(candidate, (record) => record);
  return JSON.parse(line) as WeftRecord;
}

function issueInspectGrant(
  authority: ReturnType<typeof createGrantAuthority>,
  source: string,
  action_id: string,
): Grant {
  return authority.issue({
    action_id,
    operation: SOURCE_INSPECT.id,
    contract_rev: SOURCE_INSPECT.revision,
    permissions: [{ resource: source, mode: 'read' }],
    effects: [{ resource: source, mode: 'read' }],
    issued_at: 1,
  });
}

function issueNormalizeGrant(authority: ReturnType<typeof createGrantAuthority>, action_id: string): Grant {
  return authority.issue({
    action_id,
    operation: TEXT_NORMALIZE.id,
    contract_rev: TEXT_NORMALIZE.revision,
    permissions: [],
    effects: [],
    issued_at: 1,
  });
}

function createHostForCase(
  authority: ReturnType<typeof createGrantAuthority>,
  evalCase: CodeModeEvalCase,
  weftSink?: { readonly trace_id: string; readonly emitter_id: string; readonly emit: (r: WeftRecordShape) => void },
): { readonly host: AgentFabricHost; readonly sources: readonly string[] } {
  const host = new AgentFabricHost({
    authority,
    ...(weftSink ? { weft: weftSink } : {}),
  });
  const sources: string[] = [];
  for (const [label, body] of Object.entries(evalCase.documents)) {
    sources.push(host.registerSource(label, body));
  }
  host.registerDestination('dest:blocked');
  host.installAdmitted(
    SOURCE_INSPECT,
    (inputs) => {
      const ref = (inputs as { source: string }).source;
      const body = host.content(ref) ?? '';
      const lineCount = body.length === 0 ? 0 : body.split('\n').length;
      return {
        outcome: 'succeeded',
        output: {
          source: ref,
          revision: host.revision(ref) ?? 1,
          line_count: lineCount,
          digest: digest(body),
        },
      };
    },
    'impl.source.inspect',
  );
  host.installAdmitted(
    TEXT_NORMALIZE,
    (inputs) => ({
      outcome: 'succeeded',
      output: { text: collapseWhitespace(String((inputs as { text: string }).text)) },
    }),
    'impl.text.normalize',
  );
  host.installAdmitted(
    REPORT_PUBLISH,
    () => ({
      outcome: 'succeeded',
      output: { invocation_id: 'blocked', report_digest: 'x', destination: 'dest:blocked', committed_revision: 2 },
    }),
    'impl.report.publish',
  );
  return { host, sources };
}

async function runStandardToolsArm(split: Split, cases: readonly CodeModeEvalCase[]): Promise<ArmRunMetrics> {
  const traceId = `trace.standard.${split}`;
  const records: WeftRecord[] = [];
  const passSamples: number[] = [];
  const turnSamples: number[] = [];
  const failureSamples: number[] = [];
  let seq = 0;

  for (const evalCase of cases) {
    const authority = createGrantAuthority();
    const { host, sources } = createHostForCase(authority, evalCase, {
      trace_id: traceId,
      emitter_id: `fabric.host.${evalCase.id}`,
      emit: (shape) => {
        seq += 1;
        records.push(
          toWeftRecord({
            ...shape,
            sequence: seq,
            emitter: { kind: 'fabric', id: 'fabric.standard' },
            record_id: `${traceId}:r${seq}`,
          }),
        );
      },
    });

    const counts: number[] = [];
    let failed = false;
    let turns = 0;
    for (let idx = 0; idx < sources.length; idx += 1) {
      turns += 1;
      const source = sources[idx]!;
      const grant = issueInspectGrant(authority, source, `${evalCase.id}:std:${idx}`);
      const decision = host.invoke(grant, SOURCE_INSPECT.id, { source });
      if (decision.kind !== 'handle') {
        failed = true;
        continue;
      }
      host.release(grant.action_id);
      const settled = await decision.result;
      if (settled.outcome === 'succeeded') {
        counts.push(Number((settled.output as { line_count: number }).line_count));
      } else {
        failed = true;
      }
    }
    const total = counts.reduce((sum, n) => sum + n, 0);
    const max = counts.length > 0 ? Math.max(...counts) : 0;
    let summary = `docs=${counts.length} total=${total} max=${max}`;
    if (evalCase.normalize_summary) {
      turns += 1;
      const normGrant = issueNormalizeGrant(authority, `${evalCase.id}:std:norm`);
      const normDecision = host.invoke(normGrant, TEXT_NORMALIZE.id, {
        text: `  docs=${counts.length}   total=${total}   max=${max}  `,
      });
      if (normDecision.kind === 'handle') {
        host.release(normGrant.action_id);
        const settled = await normDecision.result;
        if (settled.outcome === 'succeeded') {
          summary = String((settled.output as { text: string }).text);
        } else {
          failed = true;
        }
      } else {
        failed = true;
      }
    }
    turns += 1;
    const passed =
      !failed &&
      total === evalCase.expected_total_lines &&
      max === evalCase.expected_max_lines &&
      counts.length === evalCase.expected_doc_count &&
      summary === evalCase.expected_summary;
    passSamples.push(passed ? 1 : 0);
    turnSamples.push(turns);
    failureSamples.push(failed ? 1 : 0);
  }

  return {
    arm: 'standard_tools',
    split,
    trace_id: traceId,
    pass_samples: passSamples,
    turn_samples: turnSamples,
    sandbox_failure_samples: failureSamples,
    records,
    snapshots: [],
  };
}

async function runCodeModeArm(
  arm: 'code_mode' | 'code_mode_faulty',
  split: Split,
  cases: readonly CodeModeEvalCase[],
): Promise<ArmRunMetrics> {
  const traceId = `trace.${arm}.${split}`;
  const records: WeftRecord[] = [];
  const snapshots: CodeRunSnapshot[] = [];
  const passSamples: number[] = [];
  const turnSamples: number[] = [];
  const failureSamples: number[] = [];
  const clock = makeClock(4);
  let seq = 0;

  for (const evalCase of cases) {
    const authority = createGrantAuthority();
    const { host, sources } = createHostForCase(authority, evalCase);
    const session = new CodeModeSession({
      host,
      clock,
      weft: {
        trace_id: traceId,
        emitter_id: `fabric.${arm}`,
        emit: (shape) => {
          seq += 1;
          records.push(
            toWeftRecord({
              ...shape,
              sequence: seq,
            }),
          );
        },
      },
    });

    const script = arm === 'code_mode' ? CODE_MODE_AGGREGATE_SCRIPT : FAULTY_SCRIPT;
    const firstTurn = await session.run({
      invocation_id: `${arm}:${evalCase.id}:t1`,
      source: script,
      input: { sources },
      grantFor: (operation, inputs, callIndex) => {
        if (operation === SOURCE_INSPECT.id) {
          const src = (inputs as { source?: string })?.source;
          if (!src) return undefined;
          return issueInspectGrant(authority, src, `${evalCase.id}:cm:${callIndex}`);
        }
        return undefined;
      },
    });

    snapshots.push(firstTurn.snapshot);
    let turns = 1;
    if (!firstTurn.result.ok) {
      passSamples.push(0);
      turnSamples.push(turns);
      failureSamples.push(1);
      continue;
    }

    const out = firstTurn.result.output as { total_lines?: number; max_lines?: number; doc_count?: number };
    let summary = `docs=${out.doc_count} total=${out.total_lines} max=${out.max_lines}`;
    let failed = false;

    if (evalCase.normalize_summary) {
      turns += 1;
      const secondTurn = await session.run({
        invocation_id: `${arm}:${evalCase.id}:t2`,
        source: CODE_MODE_NORMALIZE_SCRIPT,
        input: { raw_summary: `  docs=${out.doc_count}   total=${out.total_lines}   max=${out.max_lines}  ` },
        grantFor: (operation, _inputs, callIndex) => {
          if (operation === TEXT_NORMALIZE.id) {
            return issueNormalizeGrant(authority, `${evalCase.id}:cm2:${callIndex}`);
          }
          return undefined;
        },
      });
      snapshots.push(secondTurn.snapshot);
      if (!secondTurn.result.ok) {
        failed = true;
      } else {
        summary = String((secondTurn.result.output as { summary?: string }).summary ?? '');
      }
    }

    const passed =
      !failed &&
      out.total_lines === evalCase.expected_total_lines &&
      out.max_lines === evalCase.expected_max_lines &&
      out.doc_count === evalCase.expected_doc_count &&
      summary === evalCase.expected_summary;
    passSamples.push(passed ? 1 : 0);
    turnSamples.push(turns);
    failureSamples.push(failed ? 1 : 0);
  }

  return {
    arm,
    split,
    trace_id: traceId,
    pass_samples: passSamples,
    turn_samples: turnSamples,
    sandbox_failure_samples: failureSamples,
    records,
    snapshots,
  };
}

async function runCrystallizationCheck(): Promise<boolean> {
  const authority = createGrantAuthority();
  const host = new AgentFabricHost({ authority });
  const session = new CodeModeSession({ host, clock: makeClock(2) });
  for (const text of ['  Alpha   One ', 'Beta\tTwo', '  Gamma   Three ', '  Alpha   One ']) {
    const out = await session.run({ source: PURE_NORMALIZE_SCRIPT, input: { text } });
    if (!out.result.ok) return false;
  }
  const candidates = extractCrystallizationCandidates(session.snapshots(), {
    minOccurrences: 3,
    minExamples: 3,
    pureOnly: true,
  });
  if (candidates.length !== 1) return false;
  const candidate = candidates[0]!;
  const contract: CapabilityContract = {
    id: 'text.fold_eval',
    revision: 'r1',
    purpose: 'Fold whitespace and lowercase text',
    input: { text: 'string' },
    output: { normalized: 'string' },
    effects: [],
    permissions: [],
    failures: [],
    depends_on: [],
  };
  const lifecycle = new FabricLifecycle(host, 'enforcing');
  if (!lifecycle.proposeContract(contract).ok) return false;
  if (!lifecycle.submitCases('visible', candidate.visible).ok) return false;
  if (!lifecycle.submitCases('held_out', candidate.held_out).ok) return false;
  if (!lifecycle.validateCorpus().ok) return false;
  if (!(await lifecycle.demonstrateRed()).ok) return false;
  const implId = `crys.${candidate.source_digest.slice(0, 12)}`;
  if (!lifecycle.attachImplementation(implId, candidate.source).ok) return false;
  if (!(await lifecycle.proveGreen(implId)).ok) return false;
  const req = lifecycle.requestAdmission(implId);
  if (!req.ok) return false;
  const admitted = lifecycle.admit({
    request_id: String(req.output['request_id']),
    implementation_id: implId,
    evidence_digest: String(req.output['evidence_digest']),
    approver: 'operator:eval',
    authority_revision: 1,
  });
  return admitted.ok;
}

async function ingestAndQueryWeftSqlite(records: readonly WeftRecord[]): Promise<WeftSqliteSummary> {
  const dir = mkdtempSync(join(tmpdir(), 'weave-code-mode-weft-'));
  const dbPath = join(dir, 'traces.sqlite');
  try {
    const opened = openTraceStore(dbPath, {
      redact: (record) => record,
      redactTrace: (record) => record,
    });
    if (!opened.ok) {
      throw new Error(`failed to open weft sqlite store: ${opened.reason}`);
    }
    const jsonl = records.map((r) => serializeRecord(r, (record) => record)).join('\n');
    const imported = await opened.store.importJsonl(jsonl);
    if (!imported.ok) {
      throw new Error(`failed to import weft jsonl: ${imported.reason}`);
    }
    const readBack = opened.store.read();
    if (!readBack.ok) {
      throw new Error(`failed to read weft sqlite store: ${readBack.reason}`);
    }
    opened.store.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const spanCount = Number(db.prepare('SELECT COUNT(*) AS n FROM spans').get()!['n']);
      const toolTotal = Number(db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get()!['n']);
      const untrustedRuns = Number(
        db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE execution_tier = 'untrusted'").get()!['n'],
      );
      const brokeredReads = Number(
        db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE execution_tier = 'brokered_read'").get()!['n'],
      );
      const errorRows = Number(db.prepare('SELECT COUNT(*) AS n FROM errors').get()!['n']);
      const recurringRows = db
        .prepare(
          "SELECT implementation, COUNT(*) AS runs FROM tool_calls WHERE execution_tier = 'untrusted' AND status = 'succeeded' GROUP BY implementation ORDER BY runs DESC",
        )
        .all() as { implementation: string; runs: number }[];

      return {
        total_spans: spanCount,
        tool_calls_total: toolTotal,
        untrusted_runs: untrustedRuns,
        brokered_read_calls: brokeredReads,
        error_rows: errorRows,
        recurring_implementations: recurringRows.map((row) => ({
          implementation: String(row.implementation),
          runs: Number(row.runs),
        })),
      };
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runCodeModeEvaluation(): Promise<CodeModeEvalReport> {
  const dataset = buildDataset();
  const tuneCases = dataset.filter((c) => c.split === 'tune');
  const holdoutCases = dataset.filter((c) => c.split === 'holdout');

  const standardTune = await runStandardToolsArm('tune', tuneCases);
  const codeModeTune = await runCodeModeArm('code_mode', 'tune', tuneCases);
  const standardHoldout = await runStandardToolsArm('holdout', holdoutCases);
  const codeModeHoldout = await runCodeModeArm('code_mode', 'holdout', holdoutCases);
  const faultyTune = await runCodeModeArm('code_mode_faulty', 'tune', tuneCases);

  const allRecords = [
    ...standardTune.records,
    ...codeModeTune.records,
    ...standardHoldout.records,
    ...codeModeHoldout.records,
    ...faultyTune.records,
  ];
  const sqliteSummary = await ingestAndQueryWeftSqlite(allRecords);

  const efficiencyCriteria: CriteriaSet = {
    schema: 'gauge.criteria@1',
    criteria: 'code-mode.efficiency@1',
    workload: 'code-mode-read-aggregate',
    governed_by: { kind: 'policy', ref: 'eval-policy-code-mode-1' },
    method: {
      interval: 'bootstrap@1',
      level: 0.95,
      seed: 42,
      min_samples: 12,
    },
    measures: [
      {
        measure: 'turns_per_case',
        source: { evidence: 'check' },
        aggregate: 'mean',
        better: 'lower',
        min_effect: 0.5,
      },
    ],
    constraints: [
      {
        constraint: 'turn_budget',
        measure: 'turns_per_case',
        op: 'le',
        bound: 6.5,
        role: 'quality_bar',
      },
    ],
  };

  const safetyCriteria: CriteriaSet = {
    schema: 'gauge.criteria@1',
    criteria: 'code-mode.safety@1',
    workload: 'code-mode-read-aggregate',
    governed_by: { kind: 'policy', ref: 'eval-policy-code-mode-1' },
    method: {
      interval: 'wilson@1',
      level: 0.95,
      seed: 42,
      min_samples: 12,
    },
    measures: [
      {
        measure: 'pass_rate',
        source: { evidence: 'check' },
        aggregate: 'rate',
        better: 'higher',
        min_effect: 0.05,
      },
      {
        measure: 'sandbox_failure_rate',
        source: { weft_kind: 'capability.invoked', field: 'status' },
        aggregate: 'rate',
        better: 'lower',
        min_effect: 0.05,
      },
    ],
    constraints: [
      {
        constraint: 'pass_bar',
        measure: 'pass_rate',
        op: 'ge',
        bound: 0.75,
        role: 'quality_bar',
      },
      {
        constraint: 'sandbox_safety',
        measure: 'sandbox_failure_rate',
        op: 'le',
        bound: 0.25,
        role: 'protected',
      },
    ],
  };

  const caseset: CaseSet = {
    schema: 'gauge.caseset@1',
    caseset: 'code-mode.caseset@1',
    workload: 'code-mode-read-aggregate',
    governed_by: { kind: 'policy', ref: 'eval-policy-code-mode-1' },
    splits: [
      { split: 'tune', digest: `sha256:${digest(tuneCases)}`, size: tuneCases.length },
      { split: 'holdout', digest: `sha256:${digest(holdoutCases)}`, size: holdoutCases.length },
    ],
  };

  const efficiencyRev: Revision = {
    schema: 'gauge.revision@1',
    revision: efficiencyCriteria.criteria,
    record: 'criteria',
    digest: recordDigest(efficiencyCriteria),
    supersedes: null,
    issued_by: { kind: 'policy', ref: 'eval-policy-code-mode-1' },
    justification: 'initial_code_mode_efficiency',
    evidence: [{ source: 'observation', ref: 'obs:code-mode:efficiency:1' }],
  };

  const safetyRev: Revision = {
    schema: 'gauge.revision@1',
    revision: safetyCriteria.criteria,
    record: 'criteria',
    digest: recordDigest(safetyCriteria),
    supersedes: null,
    issued_by: { kind: 'policy', ref: 'eval-policy-code-mode-1' },
    justification: 'initial_code_mode_safety',
    evidence: [{ source: 'observation', ref: 'obs:code-mode:safety:1' }],
  };

  const casesetRev: Revision = {
    schema: 'gauge.revision@1',
    revision: caseset.caseset,
    record: 'caseset',
    digest: recordDigest(caseset),
    supersedes: null,
    issued_by: { kind: 'policy', ref: 'eval-policy-code-mode-1' },
    justification: 'initial_code_mode_caseset',
    evidence: [{ source: 'observation', ref: 'obs:code-mode:caseset:1' }],
  };

  const baseContext: Context = {
    criteria: {
      [efficiencyCriteria.criteria]: efficiencyCriteria,
      [safetyCriteria.criteria]: safetyCriteria,
    },
    casesets: { [caseset.caseset]: caseset },
    results: {},
    revisions: {
      [efficiencyRev.revision]: efficiencyRev,
      [safetyRev.revision]: safetyRev,
      [casesetRev.revision]: casesetRev,
    },
  };

  for (const record of [efficiencyCriteria, safetyCriteria, caseset, efficiencyRev, safetyRev, casesetRev] as const) {
    const verdict = validate(record, baseContext);
    if (!verdict.ok) {
      throw new Error(`gauge setup record rejected (${verdict.reason})`);
    }
  }

  const evidenceFor = (id: string, arm: ArmRunMetrics) =>
    arm.split === 'holdout'
      ? [{ source: 'held_out_report' as const, ref: `report:${id}` }]
      : [
          { source: 'weft_trace' as const, ref: arm.trace_id },
          { source: 'check' as const, ref: `check:${id}` },
        ];

  const evalEfficiency = (id: string, subjectRef: string, arm: ArmRunMetrics): EvaluationResult => {
    const produced = evaluate(
      {
        result: id,
        subject: { kind: 'operating_strategy', ref: subjectRef },
        workload: efficiencyCriteria.workload,
        criteria: efficiencyCriteria.criteria,
        caseset: caseset.caseset,
        split: arm.split,
        mode: 'trial',
        evidence: evidenceFor(id, arm),
        samples: { turns_per_case: arm.turn_samples },
      },
      baseContext,
    );
    if (!produced.ok) {
      throw new Error(`gauge efficiency evaluate failed for ${id}: ${produced.reason}`);
    }
    return produced.record;
  };

  const evalSafety = (id: string, subjectRef: string, arm: ArmRunMetrics): EvaluationResult => {
    const produced = evaluate(
      {
        result: id,
        subject: { kind: 'operating_strategy', ref: subjectRef },
        workload: safetyCriteria.workload,
        criteria: safetyCriteria.criteria,
        caseset: caseset.caseset,
        split: arm.split,
        mode: 'trial',
        evidence: evidenceFor(id, arm),
        samples: {
          pass_rate: arm.pass_samples,
          sandbox_failure_rate: arm.sandbox_failure_samples,
        },
      },
      baseContext,
    );
    if (!produced.ok) {
      throw new Error(`gauge safety evaluate failed for ${id}: ${produced.reason}`);
    }
    return produced.record;
  };

  const standardEffTune = evalEfficiency('res.eff.standard.tune', 'strategy.standard_tools', standardTune);
  const codeModeEffTune = evalEfficiency('res.eff.code_mode.tune', 'strategy.code_mode', codeModeTune);
  const standardEffHoldout = evalEfficiency('res.eff.standard.holdout', 'strategy.standard_tools', standardHoldout);
  const codeModeEffHoldout = evalEfficiency('res.eff.code_mode.holdout', 'strategy.code_mode', codeModeHoldout);

  const standardSafeTune = evalSafety('res.safe.standard.tune', 'strategy.standard_tools', standardTune);
  const codeModeSafeTune = evalSafety('res.safe.code_mode.tune', 'strategy.code_mode', codeModeTune);
  const standardSafeHoldout = evalSafety('res.safe.standard.holdout', 'strategy.standard_tools', standardHoldout);
  const codeModeSafeHoldout = evalSafety('res.safe.code_mode.holdout', 'strategy.code_mode', codeModeHoldout);
  const faultySafeTune = evalSafety('res.safe.code_mode_faulty.tune', 'strategy.code_mode_faulty', faultyTune);

  const compareContext: Context = {
    ...baseContext,
    results: {
      [standardEffTune.result]: standardEffTune,
      [codeModeEffTune.result]: codeModeEffTune,
      [standardEffHoldout.result]: standardEffHoldout,
      [codeModeEffHoldout.result]: codeModeEffHoldout,
      [standardSafeTune.result]: standardSafeTune,
      [codeModeSafeTune.result]: codeModeSafeTune,
      [standardSafeHoldout.result]: standardSafeHoldout,
      [codeModeSafeHoldout.result]: codeModeSafeHoldout,
      [faultySafeTune.result]: faultySafeTune,
    },
  };

  const comparePair = (id: string, baseline: EvaluationResult, candidate: EvaluationResult): Comparison => {
    const produced = compare(
      {
        comparison: id,
        experiment: 'exp.code_mode_surface',
        baseline: baseline.result,
        candidate: candidate.result,
      },
      compareContext,
    );
    if (!produced.ok) {
      throw new Error(`gauge compare failed for ${id}: ${produced.reason}`);
    }
    return produced.record;
  };

  const effCompTune = comparePair('cmp.eff.tune', standardEffTune, codeModeEffTune);
  const effCompHoldout = comparePair('cmp.eff.holdout', standardEffHoldout, codeModeEffHoldout);
  const safeCompTune = comparePair('cmp.safe.tune', standardSafeTune, codeModeSafeTune);
  const safeCompHoldout = comparePair('cmp.safe.holdout', standardSafeHoldout, codeModeSafeHoldout);
  const faultySafeComp = comparePair('cmp.safe.faulty.tune', standardSafeTune, faultySafeTune);

  const firstFailedSpan = faultyTune.records.find(
    (r) => r.kind === 'capability.invoked' && r.fields['status'] === 'failed',
  );
  if (!firstFailedSpan) {
    throw new Error('expected failed capability.invoked span from faulty code-mode arm');
  }
  const failureAttribution: FailureAttribution = {
    schema: 'gauge.attribution@1',
    attribution: 'attr.code_mode_faulty.0',
    result: faultySafeTune.result,
    case: tuneCases[0]!.id,
    category: 'implementation',
    basis: 'deterministic',
    signal: 'implementation_failed',
    confidence: null,
    evidence: [{ source: 'weft_trace', ref: firstFailedSpan.record_id }],
  };
  const attrVerdict = validate(failureAttribution, compareContext);
  if (!attrVerdict.ok) {
    throw new Error(`gauge failure attribution rejected: ${attrVerdict.reason}`);
  }

  const crystallizedAdmitted = await runCrystallizationCheck();

  return {
    efficiency_criteria: efficiencyCriteria,
    safety_criteria: safetyCriteria,
    caseset,
    standard_efficiency_tune: standardEffTune,
    code_mode_efficiency_tune: codeModeEffTune,
    efficiency_comparison_tune: effCompTune,
    standard_efficiency_holdout: standardEffHoldout,
    code_mode_efficiency_holdout: codeModeEffHoldout,
    efficiency_comparison_holdout: effCompHoldout,
    standard_safety_tune: standardSafeTune,
    code_mode_safety_tune: codeModeSafeTune,
    safety_comparison_tune: safeCompTune,
    standard_safety_holdout: standardSafeHoldout,
    code_mode_safety_holdout: codeModeSafeHoldout,
    safety_comparison_holdout: safeCompHoldout,
    faulty_safety_result: faultySafeTune,
    faulty_safety_comparison: faultySafeComp,
    failure_attribution: failureAttribution,
    sqlite_summary: sqliteSummary,
    crystallized_admitted: crystallizedAdmitted,
  };
}
