// Original synthetic cases, local deterministic fixture only. No user workspace or hosted inference.
import { evaluateInfo, recordDigest, validate, type CaseSet, type InfoCriteriaSet, type Revision } from '@weave/gauge';
import { validateRecord, type WeftRecord } from '@weave/weft';
import { attentionLevel, type AttentionFacts } from '@weave/weave';
import { fixture, workspace } from './inspection.ts';
import { weftLines } from './decisions.ts';

type Scenario = {
  name: string;
  elapsed: number;
  shift?: boolean;
  siblings?: boolean;
  quiet?: boolean;
  blocker?: boolean;
  repeat?: boolean;
};
const originalCases: Scenario[] = [
  { name: 'warm', elapsed: 100 },
  { name: 'expired', elapsed: 30000 },
  { name: 'shifted', elapsed: 100, shift: true },
  { name: 'siblings', elapsed: 1, siblings: true },
  { name: 'quiet', elapsed: 100, quiet: true },
  { name: 'blocked', elapsed: 60000, blocker: true },
  { name: 'quiet-blocked', elapsed: 60000, blocker: true, quiet: true },
];
const cases: Scenario[] = [...originalCases, { name: 'repeat-read-failure', elapsed: 100, repeat: true }];
const workload = 'inspection-attention';
const governed_by = { kind: 'policy', ref: 'inspection-synthetic-v1' } as const;
const check = { evidence: 'check' } as const;
const originalCriteria: InfoCriteriaSet = {
  schema: 'gauge.criteria@2',
  criteria: 'attention.report@1',
  workload,
  governed_by,
  measures: [
    { measure: 'chat_prompts', source: check, aggregate: 'sum', empty: 0 },
    { measure: 'deck_only', source: check, aggregate: 'sum', empty: 0 },
    { measure: 'blockers_visible', source: check, aggregate: 'rate', empty: null },
    { measure: 'quiet_violations', source: check, aggregate: 'sum', empty: 0 },
    {
      measure: 'input_tokens',
      source: { weft_kind: 'inference.attempt', field: 'input_tokens' },
      aggregate: 'sum',
      empty: null,
    },
  ],
};
const criteria: InfoCriteriaSet = {
  ...originalCriteria,
  criteria: 'attention.report@2',
  measures: [...originalCriteria.measures, { measure: 'interruptions', source: check, aggregate: 'sum', empty: 0 }],
};
const originalCaseset: CaseSet = {
  schema: 'gauge.caseset@1',
  caseset: 'attention.cases@1',
  workload,
  governed_by,
  splits: [{ split: 'tune', digest: recordDigest(originalCases), size: originalCases.length }],
};
const caseset: CaseSet = {
  ...originalCaseset,
  caseset: 'attention.cases@2',
  splits: [{ split: 'tune', digest: recordDigest(cases), size: cases.length }],
};
function revision(
  record: Revision['record'],
  name: string,
  value: unknown,
  supersedes: string | null = null,
): Revision {
  return {
    schema: 'gauge.revision@1',
    record,
    revision: name,
    digest: recordDigest(value),
    supersedes,
    issued_by: governed_by,
    justification: supersedes === null ? 'initial' : record === 'criteria' ? 'measure_interruptions' : 'case_added',
    evidence: supersedes === null ? [] : [{ source: 'weft_trace', ref: 'attention-repeat-read-failure' }],
  };
}
const context = {
  criteria: { [originalCriteria.criteria]: originalCriteria, [criteria.criteria]: criteria },
  casesets: { [originalCaseset.caseset]: originalCaseset, [caseset.caseset]: caseset },
  results: {},
  revisions: {
    [originalCriteria.criteria]: revision('criteria', originalCriteria.criteria, originalCriteria),
    [originalCaseset.caseset]: revision('caseset', originalCaseset.caseset, originalCaseset),
    [criteria.criteria]: revision('criteria', criteria.criteria, criteria, originalCriteria.criteria),
    [caseset.caseset]: revision('caseset', caseset.caseset, caseset, originalCaseset.caseset),
  },
};

async function capture(scenario: Scenario) {
  let now = 100;
  const trace = 'attention-' + scenario.name;
  const { loom, port, host } = workspace(
    ':memory:',
    async (q) => {
      if ('redirect' in q.options || scenario.repeat) return fixture(q);
      if (scenario.blocker) throw Error('synthetic planning outage');
      return { ...(await fixture(q)), choice: 'clarify' };
    },
    () => now,
    { traceId: trace },
  );
  try {
    if (scenario.repeat)
      host.registerSource = () => {
        throw Error('synthetic missing source');
      };
    if (scenario.quiet) port.write({ kind: 'attention', mode: 'quiet', key: 'quiet', rev: 1 });
    port.write({
      kind: 'chat',
      key: 'ask',
      text: scenario.siblings ? 'Inspect Vision and Glossary' : 'Inspect Vision',
    });
    await loom.run(false);
    if (scenario.shift) port.write({ kind: 'chat', key: 'next', text: 'Which packages depend on Weft?' });
    now += scenario.elapsed;
    await loom.run();
    if (scenario.repeat) {
      const [card] = port.read().cards;
      if (!card?.canRetry || !port.write({ ...card, kind: 'retry', key: 'retry' }).accepted)
        throw Error('Expected retry');
      await loom.run();
    }
    const ledger = port.decisions();
    const records = weftLines(ledger)
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as WeftRecord);
    if (!records.every((r) => validateRecord(r).ok) || host.invocations.length)
      throw Error('Unexpected evaluation trace');
    const cards = port.read().cards;
    if (
      cards.length !== (scenario.siblings ? 2 : 1) ||
      ledger.attention.length !== cards.length + Number(!!scenario.repeat) ||
      cards.some((c) => c.status !== 'failed' || c.canArchive || c.canSave)
    )
      throw Error('Missing review or unauthorized action');
    const tokens = records.flatMap((r) =>
      r.kind === 'inference.attempt' && r.fields.input_tokens !== undefined ? [r.fields.input_tokens] : [],
    );
    return { trace, tokens, decisions: ledger.attention, records };
  } finally {
    loom.close();
  }
}

function immediate(facts: AttentionFacts) {
  if (facts.mode === 'quiet') return 'surface';
  return facts.topic === 'blocker' ? 'interrupt' : 'converse';
}

export async function evaluateAttention() {
  const captures = await Promise.all(cases.map(capture));
  const results = [attentionLevel, immediate].map((rule) => {
    const subject = rule === attentionLevel ? 'attention-v2' : 'immediate-clarification';
    const samples = {
      interruptions: [] as number[],
      chat_prompts: [] as number[],
      deck_only: [] as number[],
      blockers_visible: [] as number[],
      quiet_violations: [] as number[],
      input_tokens: captures.flatMap((c) => c.tokens),
    };
    for (const run of captures) {
      const prompted = new Set<number>();
      for (const { seq, facts, level } of run.decisions) {
        // Replay each policy's own prompt history, without leaking the recorded decision into its inputs.
        const chosen = rule({ ...facts, prompted: prompted.has(seq) });
        if (rule === attentionLevel && chosen !== level) throw Error('Attention replay diverged');
        if (facts.topic === 'clarification' && chosen === 'converse') prompted.add(seq);
        samples.interruptions.push(Number(chosen === 'interrupt'));
        samples.chat_prompts.push(Number(chosen === 'converse'));
        samples.deck_only.push(Number(chosen === 'surface'));
        if (facts.topic === 'blocker')
          samples.blockers_visible.push(Number(chosen === 'interrupt' || chosen === 'surface'));
        if (facts.mode === 'quiet') samples.quiet_violations.push(Number(chosen !== 'surface'));
      }
    }
    const out = evaluateInfo(
      {
        result: subject + '-replay',
        workload,
        subject: { kind: 'policy', ref: subject },
        criteria: criteria.criteria,
        caseset: caseset.caseset,
        split: 'tune',
        mode: 'replay',
        samples,
        evidence: captures.map((c) => ({ source: 'weft_trace', ref: c.trace })),
      },
      context,
    );
    if (!out.ok) throw Error('Gauge rejected attention run · ' + out.reason);
    if (!validate(out.record, context).ok) throw Error('Invalid Gauge result');
    return out.record;
  });
  return { cases, context, captures, results };
}

if (import.meta.main) console.log(JSON.stringify(await evaluateAttention(), null, 2));
