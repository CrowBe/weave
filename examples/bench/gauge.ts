import {
  compare,
  evaluate,
  evaluateInfo,
  recordDigest,
  validate,
  type CaseSet,
  type Context,
  type CriteriaSet,
  type InfoCriteriaSet,
  type Pair,
  type Revision,
  type Run,
} from '@weave/gauge';
import { deterministicPrng, sha256Hex, type BenchmarkCase } from './harness.ts';

const WORKLOAD = 'weave-bench-eval';
const GOVERNED_BY = { kind: 'policy', ref: 'bench-policy-1' } as const;

function makeRevision(record: Revision['record'], name: string, value: unknown): Revision {
  return {
    schema: 'gauge.revision@1',
    record,
    revision: name,
    digest: recordDigest(value),
    supersedes: null,
    issued_by: GOVERNED_BY,
    justification: 'benchmark-fixture',
    evidence: [],
  };
}

function createBootstrapBench(): BenchmarkCase {
  const sampleCount = 200;
  const evalRuns = 10;
  const criteria: CriteriaSet = {
    schema: 'gauge.criteria@1',
    criteria: 'bench.bootstrap@1',
    workload: WORKLOAD,
    governed_by: GOVERNED_BY,
    method: { interval: 'bootstrap@1', level: 0.95, seed: 42, min_samples: 30 },
    measures: [
      {
        measure: 'accuracy',
        source: { weft_kind: 'judgment', field: 'accepted' },
        aggregate: 'rate',
        better: 'higher',
        min_effect: 0.02,
      },
      {
        measure: 'cost',
        source: { weft_kind: 'inference.attempt', field: 'spent_micros' },
        aggregate: 'mean',
        better: 'lower',
        min_effect: 5,
      },
      {
        measure: 'latency_p95',
        source: { weft_kind: 'inference.attempt', field: 'latency_ms' },
        aggregate: 'p95',
        better: 'lower',
        min_effect: 2,
      },
    ],
    constraints: [
      { constraint: 'accuracy_bar', measure: 'accuracy', op: 'ge', bound: 0.75, role: 'quality_bar' },
      { constraint: 'cost_cap', measure: 'cost', op: 'le', bound: 250, role: 'protected' },
    ],
  };
  const caseset: CaseSet = {
    schema: 'gauge.caseset@1',
    caseset: 'bench.cases@1',
    workload: WORKLOAD,
    governed_by: GOVERNED_BY,
    splits: [{ split: 'tune', digest: recordDigest({ cases: sampleCount }), size: sampleCount }],
  };
  const context: Context = {
    criteria: { [criteria.criteria]: criteria },
    casesets: { [caseset.caseset]: caseset },
    results: {},
    revisions: {
      [criteria.criteria]: makeRevision('criteria', criteria.criteria, criteria),
      [caseset.caseset]: makeRevision('caseset', caseset.caseset, caseset),
    },
  };
  let runs: readonly Run[] = [];
  return {
    id: 'gauge.evaluate.bootstrap',
    suite: 'gauge',
    description:
      '10 bootstrap@1 evaluations (2,000 Mulberry32 resamples x 3 measures [rate, mean, p95 sort] over 200 samples) + validate()',
    workUnits: evalRuns,
    unitLabel: 'evals',
    defaultWarmup: 2,
    defaultIterations: 10,
    setup() {
      const next = deterministicPrng(1337);
      runs = Array.from({ length: evalRuns }, (_, idx) => {
        const accuracy: number[] = [];
        const cost: number[] = [];
        const latency: number[] = [];
        for (let i = 0; i < sampleCount; i += 1) {
          accuracy.push(next() < 0.88 ? 1 : 0);
          cost.push(Math.round((80 + next() * 140) * 100) / 100);
          latency.push(Math.round((5 + next() * 95) * 100) / 100);
        }
        return {
          result: `bench-boot-${idx}`,
          subject: { kind: 'implementation', ref: `impl-${idx}` },
          workload: WORKLOAD,
          criteria: criteria.criteria,
          caseset: caseset.caseset,
          split: 'tune',
          mode: 'trial',
          evidence: [{ source: 'weft_trace', ref: `trace-${idx}` }],
          samples: { accuracy, cost, latency_p95: latency },
        };
      });
    },
    run() {
      const digests: string[] = [];
      for (const run of runs) {
        const produced = evaluate(run, context);
        if (!produced.ok) throw new Error(`Bootstrap evaluate failed: ${produced.reason}`);
        const verdict = validate(produced.record, context);
        if (!verdict.ok) throw new Error(`Bootstrap validate failed: ${verdict.reason}`);
        digests.push(recordDigest(produced.record));
      }
      return sha256Hex(digests.join('|'));
    },
  };
}

function createWilsonCompareAndInfoBench(): BenchmarkCase {
  const sampleCount = 400;
  const pairsCount = 20;
  const wilsonCriteria: CriteriaSet = {
    schema: 'gauge.criteria@1',
    criteria: 'bench.wilson@1',
    workload: WORKLOAD,
    governed_by: GOVERNED_BY,
    method: { interval: 'wilson@1', level: 0.95, seed: 7, min_samples: 30 },
    measures: [
      {
        measure: 'accuracy',
        source: { weft_kind: 'judgment', field: 'accepted' },
        aggregate: 'rate',
        better: 'higher',
        min_effect: 0.02,
      },
      {
        measure: 'completion',
        source: { weft_kind: 'outcome', field: 'status' },
        aggregate: 'rate',
        better: 'higher',
        min_effect: 0.02,
      },
    ],
    constraints: [{ constraint: 'acc_bar', measure: 'accuracy', op: 'ge', bound: 0.7, role: 'quality_bar' }],
  };
  const infoCriteria: InfoCriteriaSet = {
    schema: 'gauge.criteria@2',
    criteria: 'bench.info@1',
    workload: WORKLOAD,
    governed_by: GOVERNED_BY,
    measures: [
      { measure: 'ece', source: { evidence: 'check' }, aggregate: 'ece10', empty: null },
      { measure: 'auc', source: { evidence: 'check' }, aggregate: 'auc', empty: null },
      { measure: 'p50', source: { evidence: 'check' }, aggregate: 'p50_floor', empty: null },
      { measure: 'p90', source: { evidence: 'check' }, aggregate: 'p90_floor', empty: null },
    ],
  };
  const caseset: CaseSet = {
    schema: 'gauge.caseset@1',
    caseset: 'bench.wilson.cases@1',
    workload: WORKLOAD,
    governed_by: GOVERNED_BY,
    splits: [{ split: 'tune', digest: recordDigest({ wilsonCases: sampleCount }), size: sampleCount }],
  };
  const baseContext: Context = {
    criteria: {
      [wilsonCriteria.criteria]: wilsonCriteria,
      [infoCriteria.criteria]: infoCriteria,
    },
    casesets: { [caseset.caseset]: caseset },
    results: {},
    revisions: {
      [wilsonCriteria.criteria]: makeRevision('criteria', wilsonCriteria.criteria, wilsonCriteria),
      [infoCriteria.criteria]: makeRevision('criteria', infoCriteria.criteria, infoCriteria),
      [caseset.caseset]: makeRevision('caseset', caseset.caseset, caseset),
    },
  };
  let baselineRuns: readonly Run[] = [];
  let candidateRuns: readonly Run[] = [];
  let infoRuns: readonly Run[] = [];
  return {
    id: 'gauge.evaluate.wilson_compare_info',
    suite: 'gauge',
    description:
      '20 Wilson evaluate + MOVER compare pairs + 20 evaluateInfo runs (ece10, O(n^2) auc, p50/p90 floor over 400 samples)',
    workUnits: pairsCount,
    unitLabel: 'batches',
    defaultWarmup: 2,
    defaultIterations: 12,
    setup() {
      const next = deterministicPrng(9001);
      const bRuns: Run[] = [];
      const cRuns: Run[] = [];
      const iRuns: Run[] = [];
      for (let idx = 0; idx < pairsCount; idx += 1) {
        const bAcc: number[] = [];
        const bComp: number[] = [];
        const cAcc: number[] = [];
        const cComp: number[] = [];
        const pairs: Pair[] = [];
        const lat: number[] = [];
        for (let i = 0; i < sampleCount; i += 1) {
          bAcc.push(next() < 0.8 ? 1 : 0);
          bComp.push(next() < 0.82 ? 1 : 0);
          cAcc.push(next() < 0.89 ? 1 : 0);
          cComp.push(next() < 0.91 ? 1 : 0);
          const p = Math.round(next() * 1000) / 1000;
          pairs.push([p, next() < p ? 1 : 0]);
          lat.push(Math.round(next() * 5000) / 10);
        }
        bRuns.push({
          result: `base-${idx}`,
          subject: { kind: 'implementation', ref: `base-impl-${idx}` },
          workload: WORKLOAD,
          criteria: wilsonCriteria.criteria,
          caseset: caseset.caseset,
          split: 'tune',
          mode: 'trial',
          evidence: [{ source: 'weft_trace', ref: `b-${idx}` }],
          samples: { accuracy: bAcc, completion: bComp },
        });
        cRuns.push({
          result: `cand-${idx}`,
          subject: { kind: 'implementation', ref: `cand-impl-${idx}` },
          workload: WORKLOAD,
          criteria: wilsonCriteria.criteria,
          caseset: caseset.caseset,
          split: 'tune',
          mode: 'trial',
          evidence: [{ source: 'weft_trace', ref: `c-${idx}` }],
          samples: { accuracy: cAcc, completion: cComp },
        });
        iRuns.push({
          result: `info-${idx}`,
          subject: { kind: 'implementation', ref: `cand-impl-${idx}` },
          workload: WORKLOAD,
          criteria: infoCriteria.criteria,
          caseset: caseset.caseset,
          split: 'tune',
          mode: 'trial',
          evidence: [{ source: 'check', ref: `chk-${idx}` }],
          samples: { ece: pairs, auc: pairs, p50: lat, p90: lat },
        });
      }
      baselineRuns = bRuns;
      candidateRuns = cRuns;
      infoRuns = iRuns;
    },
    run() {
      const digests: string[] = [];
      for (let i = 0; i < pairsCount; i += 1) {
        const bRes = evaluate(baselineRuns[i]!, baseContext);
        const cRes = evaluate(candidateRuns[i]!, baseContext);
        if (!bRes.ok || !cRes.ok) throw new Error('Wilson evaluation failed');
        const cmpContext: Context = {
          ...baseContext,
          results: {
            [bRes.record.result]: bRes.record,
            [cRes.record.result]: cRes.record,
          },
        };
        const cmp = compare(
          {
            comparison: `cmp-${i}`,
            experiment: 'bench-exp',
            baseline: bRes.record.result,
            candidate: cRes.record.result,
          },
          cmpContext,
        );
        if (!cmp.ok) throw new Error(`Compare failed: ${cmp.reason}`);
        const info = evaluateInfo(infoRuns[i]!, baseContext);
        if (!info.ok) throw new Error(`Info evaluate failed: ${info.reason}`);
        digests.push(`${cmp.record.verdict}:${recordDigest(cmp.record)}:${recordDigest(info.record)}`);
      }
      return sha256Hex(digests.join('|'));
    },
  };
}

export function gaugeBenchmarks(): readonly BenchmarkCase[] {
  return [createBootstrapBench(), createWilsonCompareAndInfoBench()];
}
